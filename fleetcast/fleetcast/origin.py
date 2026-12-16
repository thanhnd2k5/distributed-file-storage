"""An origin node: Raft member, chunk store and, while leader, the release coordinator.

Mechanisms: 2 (Raft), 3 (chunks written to 2 of 3 nodes; one replica is enough
to read because a chunk never changes and checks itself by its hash), 8 (the
readiness barrier, a 2PC whose coordinator is the Raft leader and whose start,
participants and decision live in the Raft log), 10 (revocation flags).

Design review fixes carried here:

* One commit point (issue 3/4): ``tpc_decide commit`` both decides and sets the
  current version; machines hear about it only after the entry is committed.
  A timed-out barrier aborts and retries; a machine blamed ``quarantine_after``
  times is quarantined (it serves no users until it has caught up).
* Raft owns membership (N2): machines beat to the leader, the leader writes the
  live list and the room leader into the log. No bully election.
* Keys (N4): operator commands and validator verdicts are checked against their
  own public keys before they are written; the origin key only attests entries
  that are already committed, with their Raft index and term.
* Confirmed reads (issue 3, N10): ``GetState(confirmed=True)`` runs ReadIndex,
  so a partitioned old leader cannot hand a gateway a stale current version.
* Chunk safety (N6): uploads pin chunks, garbage waits a grace period, the
  leader re-replicates any retained chunk found on fewer than 2 origin nodes.
"""

from __future__ import annotations

import asyncio
import json
import time
from typing import Any

from fleetcast.blobstore import BlobStore, MemoryBlobStore
from fleetcast.config import Bugs, ClusterSpec
from fleetcast.crypto import SignatureError, Signer
from fleetcast.eventlog import EventLog, LogSink
from fleetcast.net.base import (
    AppError,
    NetError,
    Network,
    RemoteError,
    apply_upload_limit,
    control_handlers,
    pb,
)
from fleetcast.origin_client import origin_order
from fleetcast.raft import CommandRejected, NotLeader, RaftNode, RaftStorage
from fleetcast.state import FleetState, Keys
from fleetcast.util import canonical_json, is_hash, sha256_hex, sha256_hex_async

NOTIFY_ON = {
    "create_version", "set_trial", "verdict", "approve", "revoke", "tpc_start", "tpc_decide",
    "members", "unquarantine", "rollback", "quarantine",
}
REPAIR_BATCH = 16


class OriginNode:
    def __init__(
        self,
        spec: ClusterSpec,
        node_id: str,
        net: Network,
        sink: LogSink,
        signer: Signer,
        bugs: Bugs = Bugs(),
        raft_storage: RaftStorage | None = None,
        blobs: BlobStore | None = None,
        seed: int | None = None,
    ):
        self.spec = spec
        self.id = node_id
        self.net = net
        self.timing = spec.timing_profile()
        self.bugs = bugs
        self.log = EventLog(node_id, sink)
        self.signer = signer
        self.keys = Keys.from_spec(spec, signer.public_hex)
        self.state = FleetState(self.keys, spec.keep_versions, bugs, spec.quarantine_after,
                                fleet={room: [m.id for m in members]
                                       for room, members in spec.groups.items()})
        self.log.index_fn = lambda: self.state.applied_index
        self.storage = raft_storage if raft_storage is not None else RaftStorage()
        self.blobs = blobs if blobs is not None else MemoryBlobStore()
        self.raft = RaftNode(
            node_id, spec.origin_ids(), net, self.storage, self.state.apply, self.timing,
            self.log, seed,
        )
        self.raft.on_leader_ready.append(self._on_leader_ready)
        self.raft.on_applied.append(self._on_applied)
        self._tasks: list[asyncio.Task] = []
        self._leader_task: asyncio.Task | None = None
        self._phase1: asyncio.Task | None = None
        self._notify = asyncio.Event()
        self._backoff_until = 0.0
        # Leader soft state: rebuilt from beats after an election, never in the log.
        self.beats: dict[str, tuple[float, dict[str, Any]]] = {}
        self.leader_since = 0.0
        self.suspect_extra: dict[str, float] = {}  # per machine, grows after a false suspicion
        self.removed: dict[str, int] = {}  # machine -> incarnation when it was dropped
        self.unacked: dict[str, set[str]] = {}  # txid -> participants that have not acked
        self._quorum_logged = ""
        # Read leases (design review A1): the latest expiry this leader may have granted,
        # and whether a change of the current version is waiting for them to run out.
        self.lease_until = 0.0
        self.fencing = False
        self._last_resend = 0.0
        # Chunk safety.
        self.pins: dict[str, float] = {}  # chunk -> loop time of the last upload touch
        self.gc_seen: dict[str, float] = {}  # chunk -> loop time first seen as garbage
        self._proofs: dict[tuple, dict[str, str]] = {}
        self._summary: tuple[int, str] = (-1, "")

    # ------------------------------------------------------------ lifecycle --
    def handlers(self) -> dict[str, Any]:
        return {
            **self.raft.handlers(),
            "Origin/Submit": self.rpc_submit,
            "Origin/GetState": self.rpc_get_state,
            "Origin/GetDecision": self.rpc_get_decision,
            "Origin/Beat": self.rpc_beat,
            "Origin/SubmitVerdict": self.rpc_submit_verdict,
            "Origin/PutChunk": self.rpc_put_chunk,
            "Origin/GetChunk": self.rpc_get_chunk,
            "Origin/HasChunks": self.rpc_has_chunks,
            **control_handlers(self.net, self.id, self.log),
        }

    async def start(self) -> None:
        apply_upload_limit(self.net, self.id, self.spec.origin_rate)
        self.log.emit("node_start", role="origin", chunks=len(self.blobs.hashes()))
        await self.net.serve(self.id, self.handlers())
        await self.raft.start()
        self._tasks.append(asyncio.ensure_future(self._notifier()))
        self._tasks.append(asyncio.ensure_future(self._gc_loop()))

    async def stop(self) -> None:
        extra = [t for t in (self._leader_task, self._phase1) if t is not None]
        for task in self._tasks + extra:
            task.cancel()
        await self.raft.stop()
        await self.net.unserve(self.id)
        for task in self._tasks + extra:
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        self._tasks.clear()

    def is_leader(self) -> bool:
        return self.raft.role == "leader"

    def _now(self) -> float:
        return asyncio.get_running_loop().time()

    def _require_leader(self) -> None:
        if not self.is_leader():
            raise AppError("NOT_LEADER", self.raft.leader_id or "")

    async def _submit(self, command: dict[str, Any]) -> tuple[int, Any]:
        return await self.raft.submit(command, timeout=self.timing.rpc_timeout * 6)

    # -------------------------------------------------------------- proofs --
    def _attest(self, kind: str, version: int, index: int, **extra: Any) -> dict[str, str]:
        """Sign a *committed* entry: its version, Raft index and Raft term."""
        key = (kind, version, index)
        if key not in self._proofs:
            self._proofs[key] = self.signer.sign(
                kind,
                {"version": version, "raft_index": index, "raft_term": self.raft.term_at(index),
                 **extra},
            )
        return self._proofs[key]

    def proofs(self) -> dict[str, Any]:
        state = self.state
        out: dict[str, Any] = {
            "deaths": {str(v): self._attest("death", v, d["index"]) for v, d in state.deaths.items()},
        }
        if state.current:
            out["current"] = self._attest(
                "current", state.current, state.current_index, txid=state.current_txid
            )
        return out

    def view_json(self) -> str:
        """State summary plus attestations, cached per applied index."""
        index = self.state.applied_index
        if self._summary[0] != index:
            view = self.state.summary()
            view["proofs"] = self.proofs()
            self._summary = (index, canonical_json(view))
        return self._summary[1]

    # ----------------------------------------------------------- notifier --
    def _on_applied(self, index: int, command: dict[str, Any], result: Any) -> None:
        if command.get("type") in NOTIFY_ON:
            self._notify.set()

    async def _notifier(self) -> None:
        """Leader pushes fresh state to the room leaders (an optimisation: everyone also pulls)."""
        while True:
            await self._notify.wait()
            await asyncio.sleep(0.005)
            self._notify.clear()
            if not self.is_leader():
                continue
            notice = pb.NoticeMsg(
                sender=self.id, state_json=self.view_json(), applied_index=self.state.applied_index
            )
            targets = {info["leader"] for info in self.state.groups.values() if info["leader"]}
            await asyncio.gather(*(self._quiet_call(t, "Peer/Notify", notice) for t in targets))

    async def _quiet_call(self, dst: str, method: str, request, timeout: float | None = None) -> Any:
        try:
            return await self.net.call(self.id, dst, method, request,
                                       timeout or self.timing.rpc_timeout)
        except (NetError, RemoteError):
            return None

    # ---------------------------------------------------------------- gc --
    async def _gc_loop(self) -> None:
        period = max(self.timing.sync_interval * 4, 0.5)
        pin_for = self.timing.sync_interval * 40
        grace = self.timing.sync_interval * 8
        while True:
            await asyncio.sleep(period)
            if not self.raft.caught_up():
                continue
            now = self._now()
            self.pins = {d: t for d, t in self.pins.items() if now - t < pin_for}
            garbage = (self.state.garbage_chunks() & self.blobs.hashes()) - set(self.pins)
            self.gc_seen = {d: self.gc_seen.get(d, now) for d in garbage}
            ready = sorted(d for d, first in self.gc_seen.items() if now - first >= grace)
            for digest in ready:
                self.blobs.delete(digest)
                self.gc_seen.pop(digest, None)
            if ready:
                self.log.emit("blob_gc", count=len(ready))
            if self.is_leader():
                try:
                    await self._repair()
                except (NetError, RemoteError):
                    pass

    async def _repair(self) -> None:
        """Periodic re-replication: every retained chunk on at least 2 origin nodes.

        The copy goes to a missing home node first (``origin_order``) and is read from this
        node if it holds the chunk, else from the first holder in ``origin_order``.
        """
        wanted = sorted(self.state.retained_chunks())
        if not wanted:
            return
        presence: dict[str, list[bool]] = {self.id: [self.blobs.has(d) for d in wanted]}
        request = pb.HasChunksRequest(hashes=wanted)
        for other in self.spec.origin_ids():
            if other != self.id:
                reply = await self._quiet_call(other, "Origin/HasChunks", request)
                if reply is not None and len(reply.present) == len(wanted):
                    presence[other] = list(reply.present)
        copied, lost = 0, 0
        for i, digest in enumerate(wanted):
            holders = [node for node, have in presence.items() if have[i]]
            if not holders:
                lost += 1
                continue
            if len(holders) >= 2 or len(presence) < 2:
                continue
            order = [node for node in origin_order(digest, self.spec.origin_ids()) if node in presence]
            target = next(node for node in order if node not in holders)  # a home node first
            source = self.id if self.id in holders else next(n for n in order if n in holders)
            data = self.blobs.get(digest) if source == self.id else None
            if data is None:
                reply = await self._quiet_call(
                    source, "Origin/GetChunk", pb.GetChunkRequest(hash=digest, requester=self.id)
                )
                data = reply.data if reply is not None else None
            if data is None or await sha256_hex_async(data) != digest:
                continue
            self.log.emit("chunk_repair_copy", hash=digest, src=source, to=target, bytes=len(data))
            if target == self.id:
                self.blobs.put(digest, data, verify=False)
            elif await self._quiet_call(
                target, "Origin/PutChunk", pb.PutChunkRequest(hash=digest, data=data)
            ) is None:
                continue
            copied += 1
            if copied >= REPAIR_BATCH:
                break
        if copied or lost:
            self.log.emit("chunk_repair", copied=copied, lost=lost)

    # ------------------------------------------------------------- leader --
    def _on_leader_ready(self) -> None:
        if self._leader_task and not self._leader_task.done():
            self._leader_task.cancel()
        self.beats.clear()
        self.leader_since = self._now()
        # The previous leader may have granted leases we do not know about: assume the
        # longest possible one, granted just now.
        self.lease_until = self.leader_since + self._lease_span()
        # The log says which decisions exist; we do not know who heard them: resend all
        # participants of the latest decision until they acknowledge.
        decided = [tx for tx in self.state.tpc.values() if tx["state"] != "started"]
        if decided:
            last = max(decided, key=lambda tx: tx["decision_index"])
            self.unacked = {last["txid"]: set(last["participants"])}
        self._leader_task = asyncio.ensure_future(self._leader_loop(self.raft.term))
        self._notify.set()

    async def _leader_loop(self, term: int) -> None:
        while self.is_leader() and self.raft.term == term:
            try:
                await self._leader_step()
            except (NotLeader, asyncio.TimeoutError):
                pass
            except CommandRejected as exc:
                self.log.emit("leader_step_rejected", error=str(exc))
            await asyncio.sleep(self.timing.heartbeat)

    async def _leader_step(self) -> None:
        await self._membership()
        await self._lift_quarantine()
        await self._resend_decisions()
        state = self.state
        open_tx = state.open_tx()
        if open_tx is not None:
            if self._phase1 is None or self._phase1.done():
                self._phase1 = asyncio.ensure_future(self._run_phase1(open_tx))
            return
        pending = state.pending_versions()
        if pending and not state.trial:
            await self._submit({"type": "set_trial", "version": pending[0]})
            return
        version = state.trial
        ready = state.lifecycle(version) == "approved" or (
            "skip_approval" in self.bugs and state.lifecycle(version) == "trial"
        )
        if version and ready and self._now() >= self._backoff_until:
            participants = state.participants()
            problem = state.quorum_problem(participants)
            if problem and await self._quarantine_amnesty(state):
                return
            if problem:
                if problem != self._quorum_logged:
                    self._quorum_logged = problem
                    self.log.emit("tpc_waiting_quorum", version=version, reason=problem)
            else:
                self._quorum_logged = ""
                txid = f"tx-v{version}-i{state.applied_index + 1}"
                await self._submit({"type": "tpc_start", "txid": txid, "version": version,
                                    "participants": participants})

    # ---------------------------------------------------- membership (N2) --
    async def _membership(self) -> None:
        now = self._now()
        in_grace = now - self.leader_since < self.timing.assign_grace
        for group, members in self.spec.groups.items():
            known = self.state.groups.get(group, {"live": [], "leader": "", "index": 0})
            live = []
            for member in members:
                seen = self.beats.get(member.id)
                limit = self.timing.suspect_after + self.suspect_extra.get(member.id, 0.0)
                if seen is not None and now - seen[0] <= limit:
                    live.append(member.id)
                elif seen is None and in_grace and member.id in known["live"]:
                    live.append(member.id)  # a new Raft leader has not heard everyone yet
            leader = known["leader"]
            if leader not in live or leader in self.state.quarantined:
                leader = self._pick_leader(group, live)
            if sorted(live) != known["live"] or leader != known["leader"]:
                for gone in set(known["live"]) - set(live):
                    seen = self.beats.get(gone)
                    self.removed[gone] = seen[1].get("incarnation", 0) if seen else -1
                await self._submit({"type": "members", "group": group, "live": sorted(live),
                                    "leader": leader})
                self.log.emit("room_assigned", group=group, leader=leader, live=sorted(live))

    def _pick_leader(self, group: str, live: list[str]) -> str:
        """Highest-ranked live machine, preferring one that does not run the assistant."""
        healthy = [m for m in live if m not in self.state.quarantined] or live
        if not healthy:
            return ""
        no_app = [m for m in healthy if not self.spec.node(m).app]
        return max(no_app or healthy, key=self.spec.rank)

    async def rpc_beat(self, request: pb.BeatMsg) -> pb.BeatReply:
        if not self.is_leader():
            return pb.BeatReply(ok=False, leader=self.raft.leader_id or "")
        node = request.sender
        if node in self.removed:
            if self.removed.pop(node) == request.incarnation:
                # Dropped but never restarted: a false suspicion. Wait longer next time
                # (DS4 Note 8.7: adapt the timeout instead of flapping).
                extra = self.suspect_extra.get(node, 0.0)
                self.suspect_extra[node] = min(extra + self.timing.suspect_after,
                                               self.timing.suspect_after * 4)
                self.log.emit("false_suspicion", target=node, extra_s=self.suspect_extra[node])
        self.beats[node] = (self._now(), {
            "group": request.group,
            "incarnation": request.incarnation,
            "active": request.active_version,
            "known": request.known_index,
        })
        info = self.state.groups.get(request.group, {})
        return pb.BeatReply(
            ok=True,
            leader=self.id,
            applied_index=self.state.applied_index,
            group_leader=info.get("leader", ""),
            assign_index=info.get("index", 0),
        )

    async def _lift_quarantine(self) -> None:
        state = self.state
        for node, since in sorted(state.quarantined.items()):
            seen = self.beats.get(node)
            # Caught up = runs a version committed *after* it was quarantined.
            if seen and state.current and state.current_index > since \
                    and seen[1]["active"] == state.current:
                await self._submit({"type": "unquarantine", "node": node})
                self.log.emit("quarantine_lifted", target=node, version=self.state.current)

    async def _quarantine_amnesty(self, state: FleetState) -> bool:
        """Lift quarantine when it alone keeps the barrier below quorum.

        Quarantine is lifted by a commit made after it, and a commit needs 2/3 of the fleet.
        When most machines were quarantined at once (a release far slower than the barrier
        window), nothing can commit any more and the fleet would wait forever. If the live
        machines *with* the quarantined ones are enough, lift it for those that still beat:
        the barrier follows progress, so a machine that is merely slow is not blamed again.
        """
        live = state.live_members()
        if state.quorum_problem(live):
            return False  # too few machines even counting the quarantined ones
        now = self._now()
        recent = 3 * self.timing.heartbeat + 2.0
        lifted = False
        for node in sorted(set(state.quarantined) & set(live)):
            seen = self.beats.get(node)
            if seen and now - seen[0] <= recent:
                await self._submit({"type": "unquarantine", "node": node})
                self.log.emit("quarantine_lifted", target=node, version=state.current,
                              reason="quorum")
                lifted = True
        return lifted

    # ------------------------------------------------- readiness barrier --
    def _link_floor(self) -> float:
        """Seconds one chunk needs on this node's capped upload (0 without a cap)."""
        limiter = self.net.limiter(self.id)
        rate = getattr(limiter, "rate", 0.0) or 0.0
        return self.spec.chunk_size / rate if rate > 0 else 0.0

    async def _run_phase1(self, tx: dict[str, Any]) -> None:
        txid, version = tx["txid"], tx["version"]
        participants: list[str] = tx["participants"]
        loop = asyncio.get_running_loop()
        start = loop.time()
        # A paced fleet (the dashboard's "pace" caps every machine's upload, origins included)
        # moves one chunk per hop in `floor` seconds: a machine queued behind a few chunks shows
        # no progress for several hops. Stretch the stall window and the cap by it (0 unpaced).
        floor = self._link_floor()
        window = self.timing.prepare_window + 8 * floor
        cap = self.timing.prepare_cap + 3 * self.spec.max_parallel * floor
        self.log.emit("tpc_phase1", txid=txid, version=version, participants=participants)
        yes: set[str] = set()
        # Progress-aware barrier: "not ready" is fine while the chunk count grows. Blame
        # only participants silent or stuck for a whole window; prepare_cap bounds it all.
        progress: dict[str, tuple[int, float]] = {p: (-1, start) for p in participants}
        reason, blame = "timeout", []
        request = pb.PrepareRequest(
            txid=txid, version=version, coordinator=self.id, raft_term=self.raft.term
        )
        rounds, round_logged = 0, -1.0
        while self.is_leader():
            if self.state.tpc[txid]["state"] != "started":
                return  # revoked meanwhile: the revocation already aborted it
            pending = [p for p in participants if p not in yes]
            replies = await asyncio.gather(
                *(self._quiet_call(p, "Peer/Prepare", request) for p in pending)
            )
            now = loop.time()
            failed = ""
            for participant, reply in zip(pending, replies):
                if reply is None:
                    if participant not in self.state.live_members():
                        failed = f"{participant} left the live list"
                elif reply.vote == "yes":
                    yes.add(participant)
                elif reply.vote == "no":
                    failed, blame = f"{participant} voted no: {reply.reason}", [participant]
                elif reply.total and reply.have > progress[participant][0]:
                    progress[participant] = (reply.have, now)
            rounds += 1
            fresh = sorted(p for p, r in zip(pending, replies) if r is not None and r.vote == "yes")
            if rounds == 1 or fresh or now - round_logged >= 1.0:
                # Observational only (dashboard story): what this round of "ready?" got back,
                # logged on the first round, when new "yes" votes arrive and about once a second.
                round_logged = now
                self.log.emit(
                    "tpc_round", txid=txid, version=version, round=rounds, yes=fresh, ready=len(yes),
                    waiting={p: [r.have, r.total] for p, r in zip(pending, replies)
                             if r is not None and r.vote == "not_ready"},
                    reasons={p: r.reason for p, r in zip(pending, replies)
                             if r is not None and r.vote in ("not_ready", "no") and not r.total},
                    silent=sorted(p for p, r in zip(pending, replies) if r is None),
                )
            if failed:
                reason = failed
                break
            if len(yes) == len(participants):
                reason = ""
                break
            stalled = sorted(p for p in participants
                             if p not in yes and now - progress[p][1] >= window)
            if stalled:
                reason, blame = "stalled", stalled
                break
            if now - start >= cap:
                reason = "timeout"  # still progressing, but far too slowly
                break
            await asyncio.sleep(self.timing.heartbeat)
        if not self.is_leader() or self.state.tpc[txid]["state"] != "started":
            return
        if reason == "timeout":
            blame = sorted(set(participants) - yes)
        self.log.emit("tpc_votes", txid=txid, yes=sorted(yes), reason=reason, blame=blame,
                      seconds=round(loop.time() - start, 2))
        try:
            if not reason:
                await self._commit_after_leases(txid)
            else:
                _, result = await self._submit({"type": "tpc_decide", "txid": txid,
                                                "decision": "abort", "reason": reason,
                                                "blame": blame})
                self._backoff_until = loop.time() + self.timing.tpc_retry_backoff
                for node in result.get("quarantined", []):
                    self.log.emit("quarantined", target=node, txid=txid)
        except CommandRejected as exc:
            self.log.emit("leader_step_rejected", error=str(exc))
            return
        self.unacked = {txid: set(participants)}
        await self._resend_decisions(force=True)

    def _lease_span(self) -> float:
        # Grant side: the lease plus a margin for clock rate drift and scheduling.
        return self.timing.gateway_lease * 1.1 + 0.02

    async def _commit_after_leases(self, txid: str) -> None:
        """Commit only once no gateway can still use a view from before it (A1).

        While fencing, confirmed reads get no lease, so every gateway reads again for
        each new request; once the commit is in, the next read carries the new version.
        """
        self.fencing = True
        try:
            wait = self.lease_until - self._now()
            if wait > 0:
                self.log.emit("lease_wait", txid=txid, seconds=round(wait, 3))
                await asyncio.sleep(wait)
            if not self.is_leader() or self.state.tpc[txid]["state"] != "started":
                return
            await self._submit({"type": "tpc_decide", "txid": txid, "decision": "commit"})
        finally:
            self.fencing = False

    def _decide_request(self, tx: dict[str, Any]) -> pb.DecideRequest:
        signed = ""
        if tx["state"] == "commit":
            signed = json.dumps(self._attest("current", tx["version"], tx["decision_index"],
                                             txid=tx["txid"]))
        return pb.DecideRequest(txid=tx["txid"], decision=tx["state"], signed_json=signed,
                                raft_index=tx["decision_index"])

    async def _resend_decisions(self, force: bool = False) -> None:
        """Send the decision until every live participant acknowledges it (issue 5)."""
        now = self._now()
        if not force and now - self._last_resend < self.timing.sync_interval:
            return
        self._last_resend = now
        live = set(self.state.live_members())
        for txid, waiting in list(self.unacked.items()):
            tx = self.state.tpc.get(txid)
            waiting &= live
            if tx is None or tx["state"] == "started" or not waiting:
                self.unacked.pop(txid, None)
                continue
            request = self._decide_request(tx)
            targets = sorted(waiting)
            self.log.emit("tpc_broadcast", txid=txid, decision=tx["state"], targets=targets)
            replies = await asyncio.gather(
                *(self._quiet_call(p, "Peer/Decide", request) for p in targets)
            )
            for target, reply in zip(targets, replies):
                if reply is not None and reply.ok:
                    waiting.discard(target)
            if not waiting:
                self.unacked.pop(txid, None)
        self._notify.set()

    # ------------------------------------------------------------ handlers --
    async def rpc_submit(self, request: pb.SubmitRequest) -> pb.SubmitReply:
        if not self.is_leader():
            return pb.SubmitReply(ok=False, leader_hint=self.raft.leader_id or "")
        if not request.signed_json:
            return pb.SubmitReply(ok=False, error="unsigned command refused: sign it with the "
                                                  "operator key (fleetcast publish/admin)")
        try:
            index, result = await self._operator(json.loads(request.signed_json))
        except (CommandRejected, ValueError, SignatureError, KeyError) as exc:
            return pb.SubmitReply(ok=False, error=str(exc))
        except NotLeader as exc:
            return pb.SubmitReply(ok=False, leader_hint=exc.leader_hint)
        return pb.SubmitReply(ok=True, result_json=json.dumps(result), index=index)

    async def _operator(self, signed: dict[str, str]) -> tuple[int, Any]:
        """Operator commands: the leader checks the signature before writing (N4)."""
        kind = json.loads(signed["body"]).get("kind", "")
        if kind in ("rollback", "quarantine"):
            return await self._decision(kind, signed)
        doc = self.keys.operator.verify(signed, kind)
        cmd_id = f"op-{signed['sig'][:32]}"  # a resent command is applied once (N10)
        if kind == "manifest":
            await self._check_replicas(doc["chunks"])
            self.log.emit("publish", version=doc["version"], chunks=len(doc["chunks"]))
            return await self._submit({"type": "create_version", "manifest": signed,
                                       "cmd_id": cmd_id})
        if kind == "approve":
            version = int(doc["version"])
            if self.state.lifecycle(version) == "uploaded":
                await self._submit({"type": "set_trial", "version": version})
            return await self._submit({"type": "approve", "signed": signed, "cmd_id": cmd_id})
        if kind == "revoke":
            return await self._submit({"type": "revoke", "signed": signed, "cmd_id": cmd_id})
        raise ValueError(f"unknown operator command {kind}")

    async def _decision(self, kind: str, signed: dict[str, str]) -> tuple[int, Any]:
        """A person's rollback or one-machine quarantine (Telegram button or console), signed with
        the rollback key or the operator key. The leader checks the signature before writing;
        Raft checks the rest (``FleetState._apply_rollback``). The command id is the request id of
        the alert, so two clicks or two people make one rollback."""
        doc = None
        for verifier in (self.keys.rollback, self.keys.operator):
            if verifier is not None and verifier.ok(signed, kind):
                doc = verifier.verify(signed, kind)
                break
        if doc is None:
            raise SignatureError(f"{kind} is not signed by the rollback or the operator key")
        expires = doc.get("expires")
        if expires and time.time() * 1000 > float(expires):
            # The alert's buttons last 10 minutes. Checked here, before writing (like the
            # signature), because Raft's apply never reads the clock.
            raise CommandRejected(f"{kind} expired: the alert's buttons last 10 minutes")
        request = str(doc.get("request_id") or signed["sig"][:32])[:80]
        prefix = "rb" if kind == "rollback" else "qt"
        self.log.emit("decision_submitted", kind=kind, request_id=request, by=doc.get("by"),
                      alert_id=doc.get("alert_id"), to=doc.get("to"), machine=doc.get("node"))
        return await self._submit({"type": kind, "signed": signed, "cmd_id": f"{prefix}-{request}"})

    async def _check_replicas(self, hashes: list[str]) -> None:
        """W = 2: every chunk must already be on at least 2 of the 3 origin nodes."""
        counts = {digest: int(self.blobs.has(digest)) for digest in hashes}
        self._pin(hashes)
        silent = [node for node in self.spec.origin_ids() if node != self.id]
        # A busy origin can miss one timeout: ask the silent ones again (each node counts once)
        # before refusing a manifest the publisher already placed on W nodes.
        for _ in range(3):
            short = [digest for digest, count in counts.items() if count < 2]
            if not short or not silent:
                break
            request = pb.HasChunksRequest(hashes=short)
            replies = await asyncio.gather(*(
                self._quiet_call(node, "Origin/HasChunks", request, self.timing.rpc_timeout * 2)
                for node in silent
            ))
            for node, reply in zip(list(silent), replies):
                if reply is None:
                    continue
                silent.remove(node)
                for digest, present in zip(short, reply.present):
                    counts[digest] += int(present)
        short = [digest for digest, count in counts.items() if count < 2]
        if short:
            raise ValueError(f"{len(short)} chunks are on fewer than 2 origin nodes")

    def _pin(self, hashes) -> None:
        try:
            now = self._now()
        except RuntimeError:
            return
        for digest in hashes:
            self.pins[digest] = now

    async def rpc_get_state(self, request: pb.StateRequest) -> pb.StateReply:
        if request.confirmed:
            try:
                await self.raft.read_index()
            except NotLeader as exc:
                raise AppError("NOT_LEADER", exc.leader_hint) from exc
        lease_ms = 0
        if request.confirmed and not self.fencing:
            lease_ms = int(self.timing.gateway_lease * 1000)
            self.lease_until = max(self.lease_until, self._now() + self._lease_span())
        return pb.StateReply(
            state_json=self.view_json(),
            leader=self.raft.leader_id or "",
            term=self.raft.term,
            applied_index=self.state.applied_index,
            lease_ms=lease_ms,
        )

    async def rpc_get_decision(self, request: pb.DecisionRequest) -> pb.DecisionReply:
        tx = self.state.tpc.get(request.txid)
        if tx is None:
            return pb.DecisionReply(decision="unknown")
        if tx["state"] == "started":
            return pb.DecisionReply(decision="pending")
        decide = self._decide_request(tx)
        return pb.DecisionReply(decision=tx["state"], signed_json=decide.signed_json,
                                raft_index=tx["decision_index"])

    async def rpc_submit_verdict(self, request: pb.VerdictRequest) -> pb.Ack:
        self._require_leader()
        try:
            signed = json.loads(request.signed_json)
            doc = self.keys.validator.verify(signed, "verdict")
        except (ValueError, SignatureError) as exc:
            self.log.emit("verdict_refused", error=str(exc))
            return pb.Ack(ok=False, detail=f"refused: {exc}")
        version = int(doc["version"])
        lifecycle = self.state.lifecycle(version)
        if lifecycle != "trial":
            return pb.Ack(ok=True, detail=f"v{version} is {lifecycle or 'unknown'}: not needed")
        try:
            await self._submit({"type": "verdict", "signed": signed,
                                "cmd_id": f"verdict-{signed['sig'][:32]}"})
        except CommandRejected as exc:
            return pb.Ack(ok=False, detail=str(exc))
        except NotLeader as exc:
            raise AppError("NOT_LEADER", exc.leader_hint) from exc
        self.log.emit("verdict_recorded", version=version, verdict=doc["verdict"],
                      judge=doc.get("judge"), score=doc.get("score"), baseline=doc.get("baseline"))
        return pb.Ack(ok=True)

    async def rpc_put_chunk(self, request: pb.PutChunkRequest) -> pb.PutChunkReply:
        self._pin([request.hash])
        if await sha256_hex_async(request.data) != request.hash:  # hashed off the loop (N8)
            raise AppError("HASH_MISMATCH" if is_hash(request.hash) else "BAD_NAME", request.hash)
        try:
            created = self.blobs.put(request.hash, request.data, verify=False)
        except ValueError as exc:
            raise AppError("BAD_NAME", str(exc)) from exc
        if created:
            self.log.emit("chunk_stored", hash=request.hash, bytes=len(request.data),
                          source="publisher", ok=True, actual=request.hash)
        return pb.PutChunkReply(hash=request.hash, already_had=not created)

    async def rpc_get_chunk(self, request: pb.GetChunkRequest) -> pb.GetChunkReply:
        data = self.blobs.get(request.hash)
        if data is None:
            raise AppError("NOT_FOUND", request.hash)
        self.log.emit("chunk_served", hash=request.hash, to=request.requester, bytes=len(data))
        return pb.GetChunkReply(hash=request.hash, data=data)

    async def rpc_has_chunks(self, request: pb.HasChunksRequest) -> pb.HasChunksReply:
        # An upload that hears "already there" must not lose the chunk to GC a moment
        # later (N6): asking pins the chunks for a while.
        self._pin(request.hashes)
        return pb.HasChunksReply(present=[self.blobs.has(h) for h in request.hashes])


def verify_chunk(digest: str, data: bytes) -> bool:
    return sha256_hex(data) == digest
