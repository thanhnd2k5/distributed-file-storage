"""A fleet machine (mechanisms 4-7, 11, 12 and the participant side of 8 and 10).

* Rooms and room leaders (super-peers, DS4 §2.4.3): only the room leader pulls
  chunks from the origin, so the origin sends about one copy per room, and the
  bytes that cross between rooms stay near zero. The room leader is *assigned
  by Raft* from the machines' beats (design review N2): no bully election. A
  machine follows the assignment with the highest Raft index it has seen.
* Chunk swapping inside the room (BitTorrent-like, DS4 §2.4.4): announce each
  new chunk at once, fetch rarest first, at most 8 in parallel, re-hash every
  chunk, cancel a request past its deadline and ask elsewhere; the source is
  picked by ``selection.py``. The room leader pushes each chunk it got from the
  origin to exactly one member, round robin, so the room does not queue on it.
* Failure detection by heartbeat timeout inside the room, with a longer timeout
  for a machine after a false suspicion (DS4 Note 8.7).
* Periodic anti-entropy (DS4 §4.4.3, design review issue 5): every beat tells the
  machine the latest Raft index; a newer one is pulled at once. A "not ready"
  vote in the readiness barrier starts the download.
* Monotonic versions (DS4 §7.3.1, issue N3): the active version changes only
  with an origin attestation of the commit entry, and only to a larger Raft
  index. A rollback is a new version, so there is no exception.
* Two tiers (issue I5): any machine may pre-download and preload a version;
  only a committed version serves users. Older versions stay loaded so a
  request pinned to them by a gateway is still answered exactly.
* Revocation flags: drop the version, never fetch, load or serve it again.
* Optional relay mode (``ClusterSpec.relay``, design K2): each chunk has a home
  room, ``rooms[int(hash[:8], 16) % len(rooms)]``. Only the home room's leader
  fetches it from the origin; every other room leader fetches it from that
  leader once it has announced it (``Peer/Have`` and ``Peer/ListHave`` sent
  between room leaders only). The origin then sends about one copy in total.
  A room leader falls back to the origin when the home room has no leader, the
  home leader cannot be reached, or it announced nothing new for
  ``relay_fallback`` while the chunk is still missing.
"""

from __future__ import annotations

import asyncio
import json
import random
import statistics
from collections import deque
from pathlib import Path
from typing import Any

from fleetcast.app import App
from fleetcast.blobstore import BlobStore, MemoryBlobStore
from fleetcast.config import Bugs, ClusterSpec
from fleetcast.crypto import SignatureError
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
from fleetcast.origin_client import OriginClient, OriginUnavailable, origin_order
from fleetcast.package import read_file
from fleetcast.selection import SourceInfo, make_selector
from fleetcast.state import Keys, effective_manifest, verified_deaths, verify_current
from fleetcast.util import PROBE_PREFIX, sha256_hex_async, wait_event

ORIGIN = "@origin"
PUSH = "@push"
SLOW_FACTOR = 4.0  # a member fetch this many times slower than the median is "slow" (N5)


class PeerDisk:
    """What a machine keeps across restarts (JSON file, or memory in the simulator)."""

    DEFAULT = {
        "active": 0,
        "active_index": 0,
        "dead": [],
        "prepared": {},
        "view_index": 0,
        "assign_index": 0,
        "leader": "",
        "incarnation": 0,
    }

    def __init__(self, path: str | Path | None = None):
        self.path = Path(path) if path else None
        self.data: dict[str, Any] = json.loads(json.dumps(self.DEFAULT))
        if self.path and self.path.exists():
            self.data.update(json.loads(self.path.read_text(encoding="utf-8")))

    def save(self) -> None:
        if self.path:
            temp = self.path.with_suffix(".tmp")
            temp.write_text(json.dumps(self.data), encoding="utf-8")
            temp.replace(self.path)


class Peer:
    def __init__(
        self,
        spec: ClusterSpec,
        node_id: str,
        net: Network,
        sink: LogSink,
        bugs: Bugs = Bugs(),
        blobs: BlobStore | None = None,
        disk: PeerDisk | None = None,
        app: App | None = None,
        seed: int | None = None,
    ):
        self.spec = spec
        self.id = node_id
        self.net = net
        self.bugs = bugs
        self.timing = spec.timing_profile()
        self.group = spec.group_of(node_id)
        self.rank = spec.rank(node_id)
        self.members = [node.id for node in spec.groups[self.group]]
        self.others = [member for member in self.members if member != node_id]
        self.log = EventLog(node_id, sink)
        self.keys = Keys.from_spec(spec)
        self.origin = OriginClient(node_id, net, spec.origin_ids(), self.timing)
        self.blobs = blobs if blobs is not None else MemoryBlobStore()
        self.disk = disk if disk is not None else PeerDisk()
        self.app = app
        self.rng = random.Random(seed if seed is not None else hash(node_id))
        self.selector = make_selector(spec.selector, self.rng)

        # persistent mirrors
        data = self.disk.data
        self.active: int = data["active"]
        self.active_index: int = data.get("active_index", 0)
        self.dead: set[int] = set(data["dead"])
        self.prepared: dict[str, dict[str, Any]] = dict(data["prepared"])
        self.view_index: int = data["view_index"]
        self.assign_index: int = data.get("assign_index", 0)
        self.leader: str | None = data.get("leader") or None
        self.log.index_fn = lambda: self.view_index

        # runtime
        self.incarnation = 0
        self.leaderless_since = 0.0
        self.last_seen: dict[str, float] = {}
        self.alive_state: dict[str, bool] = {}
        self.suspect_extra: dict[str, float] = {}
        self.peer_load: dict[str, int] = {}
        self.peer_incarnation: dict[str, int] = {}
        self.have: dict[str, set[str]] = {member: set() for member in self.others}
        self.view: dict[str, Any] = {}
        self.view_json = ""
        self.latest_index = 0  # newest Raft index we heard of (beats, requests)
        self.quarantined = False
        self.manifests: dict[int, dict[str, Any]] = {}
        self.inflight: dict[str, tuple[str, asyncio.Task]] = {}
        self.inflight_to: dict[str, int] = {}
        self.inflight_since: dict[str, float] = {}
        self.failed_until: dict[tuple[str, str], float] = {}
        self.recent_fetch: deque[float] = deque(maxlen=64)  # seconds per member fetch
        self.last_have_refresh = 0.0
        self.pending_have: list[str] = []
        self.uploads = 0
        self.push_cursor = 0
        self.missing: dict[int, set[str]] = {}
        self.dead_manifests: dict[int, dict[str, Any]] = {}
        self.trial_loaded: set[int] = set()
        self.kick = asyncio.Event()
        self.tasks: list[asyncio.Task] = []
        self.running = False
        self.syncing = False
        self.last_sync = 0.0
        self.last_state_ts = 0.0
        self.last_state_event: tuple | None = None
        self.stale_logged: set[tuple[str, int]] = set()
        # relay mode (room leaders only): what the other rooms' leaders announced
        self.relay = spec.relay_active()
        self.relay_have: dict[str, set[str]] = {}
        self.relay_heard: dict[str, float] = {}  # leader -> last time it announced a new chunk
        self.relay_down: dict[str, str] = {}  # leader -> why it counts as unreachable
        self.relay_wait: dict[str, float] = {}  # chunk -> when we started waiting for it
        self.relay_probing: set[str] = set()
        self.relay_probed: dict[str, float] = {}
        # relay mode (members): chunk -> since when only the room leader holds it (push grace)
        self.leader_only: dict[str, float] = {}

    # ================================================================ basics ==
    def _now(self) -> float:
        return asyncio.get_running_loop().time()

    def _persist(self) -> None:
        self.disk.data.update(
            active=self.active,
            active_index=self.active_index,
            dead=sorted(self.dead),
            prepared=self.prepared,
            view_index=self.view_index,
            assign_index=self.assign_index,
            leader=self.leader or "",
            incarnation=self.incarnation,
        )
        self.disk.save()

    async def _call(self, dst: str, method: str, request, timeout: float | None = None):
        return await self.net.call(self.id, dst, method, request, timeout or self.timing.rpc_timeout)

    async def _quiet(self, dst: str, method: str, request, timeout: float | None = None):
        try:
            return await self._call(dst, method, request, timeout)
        except (NetError, RemoteError):
            return None

    def handlers(self) -> dict[str, Any]:
        return {
            "Peer/Heartbeat": self.rpc_heartbeat,
            "Peer/Push": self.rpc_push,
            "Peer/Have": self.rpc_have,
            "Peer/ListHave": self.rpc_list_have,
            "Peer/GetChunk": self.rpc_get_chunk,
            "Peer/Notify": self.rpc_notify,
            "Peer/GetGroupState": self.rpc_get_group_state,
            "Peer/Prepare": self.rpc_prepare,
            "Peer/Decide": self.rpc_decide,
            "Peer/Status": self.rpc_status,
            "Peer/Serve": self.rpc_serve,
            **self._control_handlers(),
        }

    def _control_handlers(self) -> dict[str, Any]:
        """``Control/SetFault`` plus the app-only ``corrupt_prompt`` (one-machine fault)."""
        handlers = control_handlers(self.net, self.id, self.log)
        generic = handlers["Control/SetFault"]

        async def set_fault(request):
            reply = await generic(request)
            if request.corrupt_prompt and self.app is not None:
                versions = self.app.damage_prompt(request.corrupt_prompt > 0)
                self.log.emit("prompt_fault", on=request.corrupt_prompt > 0, versions=versions)
            return reply

        handlers["Control/SetFault"] = set_fault
        return handlers

    # ============================================================= lifecycle ==
    async def start(self) -> None:
        apply_upload_limit(self.net, self.id, self.spec.peer_rate)
        self.incarnation = self.disk.data.get("incarnation", 0) + 1
        self._persist()
        self.running = True
        self.leaderless_since = self._now()
        self.log.emit(
            "node_start",
            role="peer",
            group=self.group,
            incarnation=self.incarnation,
            active=self.active,
            chunks=len(self.blobs.hashes()),
            app=self.app is not None,
        )
        await self.net.serve(self.id, self.handlers())
        loops = [
            self._heartbeat_loop,
            self._beat_loop,
            self._monitor_loop,
            self._sync_loop,
            self._download_loop,
            self._have_loop,
            self._decision_loop,
        ]
        self.tasks = [asyncio.ensure_future(loop()) for loop in loops]

    async def stop(self) -> None:
        self.running = False
        for task in self.tasks:
            task.cancel()
        for _, task in list(self.inflight.values()):
            task.cancel()
        await self.net.unserve(self.id)
        for task in self.tasks:
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        self.tasks.clear()

    # ====================================================== room heartbeats ==
    def _heartbeat_msg(self) -> pb.HeartbeatMsg:
        return pb.HeartbeatMsg(
            sender=self.id,
            group=self.group,
            assign_index=self.assign_index,
            leader=self.leader or "",
            incarnation=self.incarnation,
            uploads=self.uploads,
            active_version=self.active,
        )

    async def _heartbeat_loop(self) -> None:
        while self.running:
            message = self._heartbeat_msg()
            replies = await asyncio.gather(
                *(self._quiet(m, "Peer/Heartbeat", message) for m in self.others)
            )
            for reply in replies:
                if reply is not None:
                    self._saw(reply)
            await asyncio.sleep(self.timing.heartbeat)

    def _saw(self, message: pb.HeartbeatMsg) -> None:
        sender = message.sender
        if sender not in self.have:
            return
        if (
            self.alive_state.get(sender) is False
            and self.peer_incarnation.get(sender) == message.incarnation
        ):
            # Suspected but never restarted: a false suspicion. Wait longer for it.
            extra = self.suspect_extra.get(sender, 0.0) + self.timing.suspect_after
            self.suspect_extra[sender] = min(extra, self.timing.suspect_after * 4)
            self.log.emit("false_suspicion", target=sender, extra_s=self.suspect_extra[sender])
        self.last_seen[sender] = self._now()
        self.peer_load[sender] = message.uploads
        if self.peer_incarnation.get(sender) != message.incarnation:
            self.peer_incarnation[sender] = message.incarnation
            self.have[sender] = set()
            asyncio.ensure_future(self._refresh_have(sender))
        if message.leader and message.assign_index:
            self._adopt_leader(message.leader, message.assign_index, via="heartbeat")

    async def _refresh_have(self, member: str) -> None:
        reply = await self._quiet(member, "Peer/ListHave", pb.Empty())
        if reply is not None:
            self.have[member] = set(reply.hashes)
            self.kick.set()

    def alive(self, member: str) -> bool:
        if member == self.id:
            return True
        seen = self.last_seen.get(member)
        limit = self.timing.suspect_after + self.suspect_extra.get(member, 0.0)
        return seen is not None and self._now() - seen <= limit

    def alive_members(self) -> list[str]:
        return [m for m in self.members if self.alive(m)]

    async def rpc_heartbeat(self, request: pb.HeartbeatMsg) -> pb.HeartbeatMsg:
        self._saw(request)
        return self._heartbeat_msg()

    async def _monitor_loop(self) -> None:
        while self.running:
            await asyncio.sleep(self.timing.heartbeat / 2)
            for member in self.others:
                now_alive = self.alive(member)
                before = self.alive_state.get(member)
                if before is None and not now_alive:
                    continue
                if before != now_alive:
                    self.alive_state[member] = now_alive
                    if now_alive:
                        self.log.emit("peer_up", peer=member)
                        # Have announcements sent while we could not hear each other are lost.
                        asyncio.ensure_future(self._refresh_have(member))
                    else:
                        self.log.emit("heartbeat_lost", peer=member)
                        # Fail fast: a request to a suspected machine would otherwise hang
                        # until its deadline; cancel it so the chunk is asked elsewhere.
                        for source, task in list(self.inflight.values()):
                            if source == member:
                                task.cancel()
                        self.kick.set()
            leaderless = self.leader is None or (
                self.leader != self.id and not self.alive(self.leader)
            )
            if leaderless and not self.leaderless_since:
                self.leaderless_since = self._now()
                if self.leader:
                    self.log.emit("leader_unreachable", leader=self.leader,
                                  assign_index=self.assign_index)
            elif not leaderless:
                self.leaderless_since = 0.0

    # ============================================ beats and room leaders (N2) ==
    def _adopt_leader(self, leader: str, index: int, via: str) -> bool:
        """Follow the room-leader assignment with the highest Raft index seen."""
        if index < self.assign_index and "no_term_check" not in self.bugs:
            if (leader, index) not in self.stale_logged:
                self.stale_logged.add((leader, index))
                self.log.emit("stale_leader_ignored", leader=leader, assign_index=index,
                              my_index=self.assign_index, via=via)
            return False
        if leader == self.leader and index == self.assign_index:
            return True
        if index == self.assign_index and "no_term_check" not in self.bugs:
            return False  # one Raft index names one leader; a different name is not newer
        previous = self.leader
        self.leader = leader
        self.assign_index = index
        self.leaderless_since = 0.0
        self._persist()
        self.log.emit("leader_follow", leader=leader, assign_index=index, via=via,
                      previous=previous)
        if previous == self.id and leader != self.id:
            self.log.emit("leader_stepped_down", successor=leader, assign_index=index)
        self.kick.set()
        return True

    async def _beat_loop(self) -> None:
        """Tell the Raft leader we are alive; learn the room leader and the newest index."""
        while self.running:
            reply = await self.origin.beat(pb.BeatMsg(
                sender=self.id,
                group=self.group,
                incarnation=self.incarnation,
                active_version=self.active,
                known_index=self.view_index,
            ))
            if reply is not None:
                if reply.group_leader and reply.assign_index:
                    self._adopt_leader(reply.group_leader, reply.assign_index, via="raft")
                if reply.applied_index > self.latest_index:
                    self.latest_index = reply.applied_index
                if self.latest_index > self.view_index:
                    asyncio.ensure_future(self._sync_once())
            await asyncio.sleep(self.timing.heartbeat)

    # ======================================================== state & views ==
    async def _sync_loop(self) -> None:
        """Safety net for anti-entropy: pull even if no beat said anything new."""
        while self.running:
            await asyncio.sleep(self.timing.sync_interval)
            if self._now() - self.last_sync >= self.timing.sync_interval * 4 or \
                    self.latest_index > self.view_index:
                try:
                    await self._sync_once()
                except Exception as exc:  # noqa: BLE001 - anti-entropy must keep running
                    self.log.emit("sync_error", error=repr(exc)[:200])

    async def _sync_once(self) -> None:
        """Pull the newest state: from the room leader if it is ahead, else the origin."""
        if self.syncing or not self.running:
            return
        self.syncing = True
        try:
            self.last_sync = self._now()
            reply = None
            leader = self.leader
            if leader and leader != self.id and self.alive(leader):
                reply = await self._quiet(leader, "Peer/GetGroupState",
                                          pb.StateRequest(requester=self.id))
                if reply is not None and reply.applied_index < max(self.latest_index, 1):
                    reply = None  # the room leader is behind too: go to the origin
            if reply is None:
                try:
                    reply = await self.origin.get_state()
                except OriginUnavailable:
                    reply = None
            if reply is not None and reply.state_json:
                await self._reconcile(reply.state_json, reply.applied_index)
            self._emit_state()
        finally:
            self.syncing = False

    async def rpc_get_group_state(self, request: pb.StateRequest) -> pb.StateReply:
        if not self.view_json:
            raise AppError("NO_STATE", self.id)
        return pb.StateReply(state_json=self.view_json, leader=self.leader or "",
                             applied_index=self.view_index)

    async def rpc_notify(self, request: pb.NoticeMsg) -> pb.Ack:
        from_origin = request.sender in self.spec.origin_ids()
        if not from_origin and request.assign_index and request.assign_index < self.assign_index \
                and "no_term_check" not in self.bugs:
            self.log.emit("stale_notice_ignored", sender=request.sender,
                          assign_index=request.assign_index)
            return pb.Ack(ok=False, detail="stale room leader")
        await self._reconcile(request.state_json, request.applied_index)
        if self.leader == self.id and from_origin:
            forward = pb.NoticeMsg(
                sender=self.id,
                assign_index=self.assign_index,
                state_json=request.state_json,
                applied_index=request.applied_index,
            )
            for member in self.others:
                if self.alive(member):
                    asyncio.ensure_future(self._quiet(member, "Peer/Notify", forward))
        return pb.Ack(ok=True)

    async def _reconcile(self, state_json: str, applied_index: int) -> None:
        if applied_index < self.view_index and "allow_downgrade" not in self.bugs:
            return  # monotonic reads: never accept an older view of the Raft state
        view = json.loads(state_json)
        self.view = view
        self.view_json = state_json
        self.latest_index = max(self.latest_index, applied_index)
        if applied_index != self.view_index:
            self.view_index = applied_index
            self._persist()

        recorded = view.get("groups", {}).get(self.group)
        if recorded and recorded.get("leader"):
            self._adopt_leader(recorded["leader"], int(recorded["index"]), via="raft")
        quarantined = self.id in (view.get("quarantined") or {})
        if quarantined != self.quarantined:
            self.quarantined = quarantined
            self.log.emit("quarantine", on=quarantined)

        if "ignore_death_cert" not in self.bugs:
            for version, index in sorted(verified_deaths(view, self.keys.origin).items()):
                if version not in self.dead:
                    await self._handle_death(version, index)

        for version_text, info in view.get("versions", {}).items():
            version = int(version_text)
            if version in self.manifests or version in self.dead:
                continue
            try:
                body = self.keys.operator.verify(info["manifest"], "manifest")
                self._add_manifest(version, effective_manifest(version, info, body))
            except SignatureError:
                self.log.emit("bad_signature", what="manifest", version=version)

        await self._apply_current(view)
        await self._maybe_load_trial(view)
        self._resolve_prepared_from_view(view)
        self._gc()
        self.kick.set()

    def complete(self, version: int) -> bool:
        return version in self.manifests and not self.missing.get(version)

    def _add_manifest(self, version: int, manifest: dict[str, Any]) -> None:
        self.manifests[version] = manifest
        self.missing[version] = {h for h in manifest["chunks"] if not self.blobs.has(h)}

    def _recompute_missing(self) -> None:
        for version, manifest in self.manifests.items():
            self.missing[version] = {h for h in manifest["chunks"] if not self.blobs.has(h)}

    def _reader(self, version: int):
        manifest = self.manifests[version]
        return lambda rel: read_file(manifest, rel, self.blobs)

    async def _load_app(self, version: int, role: str) -> bool:
        if self.app is None:
            return True
        if version in self.app.loaded():
            return True
        if not self.complete(version) or version in self.dead:
            return False
        try:
            await self.app.load(version, self._reader(version))
        except Exception as exc:  # noqa: BLE001 - a broken package must not kill the machine
            self.log.emit("app_load_failed", version=version, role=role, error=str(exc)[:200])
            return False
        self.log.emit("app_load", version=version, role=role)
        return True

    async def _unload_app(self, version: int, reason: str) -> None:
        if self.app is not None and version in self.app.loaded():
            await self.app.unload(version)
            self.log.emit("app_unload", version=version, reason=reason)

    async def _activate(self, target: int, raft_index: int, reason: str) -> bool:
        """Switch the active version: only forward in Raft index order (I1, N3)."""
        if raft_index <= self.active_index and "allow_downgrade" not in self.bugs:
            if target != self.active:
                self.log.emit("downgrade_refused", active=self.active, offered=target,
                              offered_index=raft_index, active_index=self.active_index)
            return target == self.active
        if target < self.active and "allow_downgrade" not in self.bugs:
            self.log.emit("downgrade_refused", active=self.active, offered=target,
                          offered_index=raft_index, active_index=self.active_index)
            return False
        if target in self.dead or not self.complete(target):
            return False  # fetch first; the download loop wants it
        if not await self._load_app(target, "active"):
            return False
        if raft_index <= self.active_index and "allow_downgrade" not in self.bugs:
            # Another path (Decide and the state poll) activated it while the app was loading.
            return target == self.active
        previous = self.active
        self.active, self.active_index = target, raft_index
        self._persist()
        self.log.emit("version_switch", **{"from": previous}, to=target, reason=reason,
                      raft_index=raft_index)
        self.kick.set()
        return True

    async def _apply_current(self, view: dict[str, Any]) -> None:
        target = int(view.get("current") or 0)
        index = int(view.get("current_index") or 0)
        if not target:
            return
        if target == self.active and index == self.active_index:
            if self.app is not None and self.active not in self.app.loaded():
                # Restarted with the current version on disk: the switch is already done, but
                # the app process is new and empty. Without this an app host answers nothing
                # (gateways: NO_READY_MACHINE) until the next release (found on Docker).
                await self._load_app(self.active, "restart")
            return
        if not verify_current(view, self.keys.origin):
            self.log.emit("bad_signature", what="current", version=target)
            return
        await self._activate(target, index, "catchup")

    async def _maybe_load_trial(self, view: dict[str, Any]) -> None:
        trial = int(view.get("trial") or 0)
        if (
            self.app is not None
            and trial
            and self.group == self.spec.trial_group
            and trial not in self.dead
            and trial not in self.app.loaded()
            and self.complete(trial)
        ):
            await self._load_app(trial, "trial")
            self.trial_loaded.add(trial)

    async def _handle_death(self, version: int, index: int) -> None:
        self.dead.add(version)
        for txid in [t for t, p in self.prepared.items() if p["version"] == version]:
            self.prepared.pop(txid)
        self._persist()
        self.log.emit("revocation_received", version=version, raft_index=index)
        await self._unload_app(version, "revoked")
        for digest, (_, task) in list(self.inflight.items()):
            if self._only_in(digest, version):
                task.cancel()
        self._gc()

    def _only_in(self, digest: str, version: int) -> bool:
        return all(
            digest not in manifest["chunks"]
            for v, manifest in self.manifests.items()
            if v != version and v not in self.dead
        )

    # =========================================================== retention ==
    def retained(self) -> set[int]:
        view = self.view
        history = [v for v in view.get("history", []) if v not in self.dead]
        keep = set(history[-self.spec.keep_versions :])
        for key in ("current", "trial"):
            if view.get(key):
                keep.add(int(view[key]))
        keep.add(self.active)
        keep.update(int(p["version"]) for p in self.prepared.values())
        current = int(view.get("current") or 0)
        keep.update(v for v in self.manifests if v > current)
        return {v for v in keep if v and v not in self.dead}

    def _gc(self) -> None:
        keep = self.retained()
        kept: set[str] = set()
        dropped: set[str] = set()
        for version, manifest in self.manifests.items():
            (kept if version in keep else dropped).update(manifest["chunks"])
        garbage = (dropped - kept) & self.blobs.hashes()
        for digest in garbage:
            self.blobs.delete(digest)
        for version in [v for v in list(self.manifests) if v in self.dead]:
            self.dead_manifests[version] = self.manifests.pop(version)
            self.missing.pop(version, None)
        if garbage:
            self.log.emit("blob_gc", count=len(garbage))
            self._recompute_missing()
        self._gc_orphans()
        if self.app is not None:
            for version in self.app.loaded() - keep:
                asyncio.ensure_future(self._unload_app(version, "retention"))

    def _gc_orphans(self) -> None:
        """Delete chunks that no known version uses.

        This happens when a machine was off while a version it had prefetched was
        revoked: after the restart it learns the revocation but never sees that
        manifest again, so the normal GC cannot tell which chunks were v3's.
        Safe only once every version the Raft view still lists is known here.
        """
        listed = {int(v) for v in (self.view.get("versions") or {})} - self.dead
        if not listed or not listed <= set(self.manifests):
            return
        referenced = set(self.inflight)
        for manifest in self.manifests.values():
            referenced.update(manifest["chunks"])
        orphans = set(self.blobs.hashes()) - referenced
        for digest in orphans:
            self.blobs.delete(digest)
        if orphans:
            self.log.emit("blob_gc", count=len(orphans), orphans=True)

    # ============================================================ downloads ==
    def wanted_versions(self) -> list[int]:
        """Current first, then the version in flight (pre-download is allowed)."""
        view = self.view
        current = int(view.get("current") or 0)
        trial = int(view.get("trial") or 0)
        order: list[int] = []
        for version in [current, trial, *sorted(self.manifests)]:
            if (
                version
                and version in self.manifests
                and version not in self.dead
                and version >= max(current, 1)
                and version not in order
            ):
                order.append(version)
        if self.active in self.manifests and self.active not in order and self.active not in self.dead:
            order.insert(0, self.active)
        return order

    def wanted_chunks(self) -> list[str]:
        seen: set[str] = set()
        out: list[str] = []
        for version in self.wanted_versions():
            for digest in self.manifests[version]["chunks"]:
                if digest not in seen and not self.blobs.has(digest):
                    seen.add(digest)
                    out.append(digest)
        return out

    def is_room_leader(self) -> bool:
        return self.leader == self.id

    def _may_use_origin(self) -> bool:
        if self.spec.direct or self.spec.flat:
            return True
        if self.is_room_leader():
            return True
        # No reachable room leader for a while (none assigned yet, or it stopped
        # answering and Raft has not reassigned): fetch from the origin, not stall.
        return bool(self.leaderless_since) and \
            self._now() - self.leaderless_since > self.timing.leaderless_fallback

    async def _download_loop(self) -> None:
        while self.running:
            await wait_event(self.kick, self.timing.heartbeat)
            self.kick.clear()
            self._expire_slow()
            self._schedule()

    def _link_floor(self) -> float:
        """Seconds one chunk needs on a capped link (0 without a cap).

        The dashboard's "pace" caps every machine's upload alike (``rate_bps``), so this
        machine's own cap is the room's link speed: at 1 MiB/s an 8 MiB chunk takes 8 s, longer
        than ``chunk_deadline`` and, queued behind two others, than ``chunk_timeout``. Deadlines
        and timeouts of member fetches are stretched by it, so a deliberately slow fleet is not
        mistaken for a broken one.
        """
        limiter = self.net.limiter(self.id)
        rate = getattr(limiter, "rate", 0.0) or 0.0
        return self.spec.chunk_size / rate if rate > 0 else 0.0

    def _member_timeout(self) -> float:
        return max(self.timing.chunk_timeout, self.spec.max_parallel * self._link_floor())

    def _relay_timeout(self) -> float:
        """Deadline of a GetChunk to another room's leader. Its upload queues its pushes, its
        room's requests and the requests of every other leader (up to max_parallel each) on one
        paced link; whether it is still alive is asked separately (ListHave, _expire_slow)."""
        return max(self.timing.chunk_timeout,
                   len(self.spec.groups) * self.spec.max_parallel * self._link_floor())

    def _origin_timeout(self) -> float:
        """Deadline of one origin node's GetChunk: when the fleet is paced the origins are too
        (the dashboard caps every machine alike), and each queues the room leaders' requests."""
        return max(self.timing.chunk_timeout,
                   len(self.spec.groups) * self.spec.max_parallel * self._link_floor())

    def _relay_patience(self) -> float:
        """How long a room leader waits for the home leader's next announcement. A paced home
        leader is announcing slowly because its own link is busy, not because it is gone."""
        return max(self.timing.relay_fallback, 2 * self._link_floor())

    def _push_grace(self) -> float:
        """Relay mode, member: how long a chunk only the room leader holds is left to the leader's
        push (then fetched from whoever got it) before asking the leader itself. 0 when unpaced."""
        return SLOW_FACTOR * self._link_floor()

    def _expire_slow(self) -> None:
        """Per-chunk deadline (N5): a request far slower than usual is asked elsewhere.

        The limit adapts: max(chunk_deadline, SLOW_FACTOR x the median of recent member
        fetches). When the whole room is busy every source is slow alike, and cancelling
        would only waste uploads already queued (a fixed 1 s limit collapsed E2 to 4x
        slower); one machine that suddenly slows down still stands out (E8). A request is
        dropped only if another holder exists.

        The origin queues every room's requests, so a machine still entitled to it
        (room leader, direct/flat baselines) waits for chunk_timeout. A machine that has
        lost that right (a room leader Raft replaced) drops its origin requests and asks
        its room: a cut link loses requests instead of failing them.
        """
        now = self._now()
        origin_ok = self._may_use_origin()
        typical = statistics.median(self.recent_fetch) if len(self.recent_fetch) >= 8 else 0.0
        limit = max(self.timing.chunk_deadline, SLOW_FACTOR * typical, SLOW_FACTOR * self._link_floor())
        for digest, (source, task) in list(self.inflight.items()):
            if source == ORIGIN and origin_ok:
                continue
            if now - self.inflight_since.get(digest, now) <= limit:
                continue
            if self.relay and self._other_room(source):
                # Like the origin, a home room's leader queues requests from its whole room
                # and from the other leaders: a slow answer is normal, so wait for
                # chunk_timeout. Only ask (ListHave, a small message) whether it is still
                # reachable; if not, every request to it is cancelled (_relay_mark_down).
                if now - self.relay_probed.get(source, 0.0) > self.timing.sync_interval:
                    self._relay_probe(source)
                continue
            if not self._other_holder(digest, source, origin_ok):
                continue
            self.selector.penalize(source)
            self.failed_until[(digest, source)] = now + limit
            self.log.emit("chunk_deadline", hash=digest, source=source,
                          limit_s=round(limit, 3))
            task.cancel()

    def _other_holder(self, digest: str, source: str, origin_ok: bool) -> bool:
        if source != ORIGIN and origin_ok:
            return True
        return any(m != source and digest in self.have.get(m, ()) and self.alive(m)
                   for m in self.others)

    def _schedule(self) -> None:
        free = self.spec.max_parallel - len(self.inflight)
        if free <= 0:
            return
        now = self._now()
        alive = [m for m in self.others if self.alive(m)] if not self.spec.direct else []
        origin_ok = self._may_use_origin()
        candidates = []
        stranded = False  # a wanted chunk that no member we know of holds
        relaying = self.relay and self.is_room_leader()
        # Relay mode, member: the room leader's paced link is the room's only way in and also
        # feeds the other rooms' leaders, so a member takes a chunk from another member when
        # one has it, and leaves a chunk only the leader has to the leader's push for a while.
        sparing = self.relay and not self.is_room_leader() and bool(self.leader) \
            and not self.spec.direct
        grace = self._push_grace() if sparing else 0.0
        fallbacks: dict[str, tuple[str, str, str]] = {}  # chunk -> (home room, leader, reason)
        waiting_on: set[str] = set()  # home leaders we wait for or count as unreachable
        for digest in self.wanted_chunks():
            if digest in self.inflight:
                continue
            holders = [
                m for m in alive
                if digest in self.have.get(m, ())
                and self.failed_until.get((digest, m), 0) <= now
            ]
            if self.spec.flat and self.failed_until.get((digest, ORIGIN), 0) <= now:
                holders.append(ORIGIN)
            if sparing and self.leader in holders:
                if len(holders) > 1:
                    holders.remove(self.leader)
                    self.leader_only.pop(digest, None)
                elif now - self.leader_only.setdefault(digest, now) < grace:
                    continue  # its push is on the way to one of us
            if not holders:
                if relaying and self.spec.home_room(digest) != self.group:
                    source, home, leader, reason = self._relay_choice(digest, now)
                    if leader:
                        waiting_on.add(leader)
                    if source is None:
                        continue  # the home room's leader is still fetching it: wait
                    if source != ORIGIN:
                        candidates.append((0, self.rng.random(), digest, [source]))
                        continue
                    if self.failed_until.get((digest, ORIGIN), 0) <= now:
                        fallbacks[digest] = (home, leader, reason)
                        candidates.append((0, self.rng.random(), digest, [ORIGIN]))
                    continue
                if origin_ok and self.failed_until.get((digest, ORIGIN), 0) <= now:
                    # Relay mode: the room's own home chunks first. The other leaders wait for
                    # them, and a slot held by a long relay fetch must not delay them.
                    rank = -1 if relaying else 0
                    candidates.append((rank, self.rng.random(), digest, [ORIGIN]))
                elif not origin_ok:
                    stranded = True
                continue
            candidates.append((len(holders), self.rng.random(), digest, holders))
        for leader in waiting_on:
            # Anti-entropy between room leaders: lost announcements, and whether a leader
            # we count as unreachable answers again.
            if now - self.relay_probed.get(leader, 0.0) > self.timing.sync_interval:
                self._relay_probe(leader)
        if stranded and now - self.last_have_refresh > self.timing.sync_interval:
            # Missing chunks with no known holder: our view of who has what may be stale
            # (lost announcements). Pull the lists again (anti-entropy, DS4 §4.4.3).
            self.last_have_refresh = now
            for member in alive:
                asyncio.ensure_future(self._refresh_have(member))
        candidates.sort()
        oldest: dict[str, float] = {}
        for digest, (source, _) in self.inflight.items():
            age = now - self.inflight_since.get(digest, now)
            oldest[source] = max(oldest.get(source, 0.0), age)
        for _, _, digest, holders in candidates[:free]:
            info = {
                h: SourceInfo(
                    load=self.peer_load.get(h, 0),
                    same_room=h != ORIGIN and not self._other_room(h),
                    inflight=self.inflight_to.get(h, 0),
                    waiting_bps=self.spec.chunk_size / oldest[h] if oldest.get(h, 0) > 0 else 0.0,
                )
                for h in holders
            }
            source = holders[0] if len(holders) == 1 else self.selector.choose(holders, info)
            if source == ORIGIN and digest in fallbacks:
                home, leader, reason = fallbacks[digest]
                self.log.emit("relay_fallback", hash=digest, from_room=home, leader=leader,
                              reason=reason)
            self.inflight_to[source] = self.inflight_to.get(source, 0) + 1
            task = asyncio.ensure_future(self._fetch(digest, source))
            self.inflight[digest] = (source, task)
            self.inflight_since[digest] = now
            task.add_done_callback(lambda t, d=digest, src=source: self._fetch_done(d, src, t))

    # ------------------------------------------------------ relay (K2) --
    def _other_room(self, node_id: str) -> bool:
        group = self.spec.group_of(node_id)
        return bool(group) and group != self.group

    def _room_leader(self, room: str) -> str:
        """A room's leader as Raft recorded it in the state summary (``groups[*].leader``)."""
        return (self.view.get("groups", {}).get(room) or {}).get("leader") or ""

    def _relay_choice(self, digest: str, now: float) -> tuple[str | None, str, str, str]:
        """Room leader, chunk homed in another room: (source, home room, its leader, reason).
        source is the home leader, ORIGIN (fallback, with the reason) or None (wait)."""
        home = self.spec.home_room(digest)
        leader = self._room_leader(home)
        if not leader or leader == self.id:
            return ORIGIN, home, leader, "no_leader"
        if leader in self.relay_down:
            return ORIGIN, home, leader, "unreachable"
        if digest in self.relay_have.get(leader, ()):
            if self.failed_until.get((digest, leader), 0) <= now:
                return leader, home, leader, ""
            return ORIGIN, home, leader, "failed"  # timed out or bad hash from that leader
        since = self.relay_wait.setdefault(digest, now)
        # The window restarts whenever the home leader announces a new chunk: a leader
        # still making progress is still fetching (it may just have many chunks to get).
        if now - max(since, self.relay_heard.get(leader, 0.0)) > self._relay_patience():
            return ORIGIN, home, leader, "timeout"
        return None, home, leader, ""

    def _relay_learn(self, leader: str, hashes) -> None:
        known = self.relay_have.setdefault(leader, set())
        new = set(hashes) - known
        known.update(new)
        if new:
            self.relay_heard[leader] = self._now()
        if self.relay_down.pop(leader, None) is not None:
            self.log.emit("relay_reachable", leader=leader, room=self.spec.group_of(leader))
        self.kick.set()

    def _relay_mark_down(self, leader: str, why: str) -> None:
        if leader not in self.relay_down:
            self.relay_down[leader] = why
            self.log.emit("relay_unreachable", leader=leader, room=self.spec.group_of(leader),
                          error=why)
            # Fail fast, as for a member that lost its heartbeat: requests to it would hang
            # until chunk_timeout; cancel them so the chunks go to the origin now.
            for digest, (source, task) in list(self.inflight.items()):
                if source == leader:
                    self.failed_until[(digest, leader)] = self._now() + self.timing.rpc_timeout * 4
                    task.cancel()
            self.kick.set()

    def _relay_probe(self, leader: str) -> None:
        if leader in self.relay_probing or not self.running:
            return
        self.relay_probing.add(leader)
        self.relay_probed[leader] = self._now()
        asyncio.ensure_future(self._relay_list(leader))

    async def _relay_list(self, leader: str) -> None:
        try:
            reply = await self._call(leader, "Peer/ListHave", pb.Empty())
        except (NetError, RemoteError) as exc:
            self._relay_mark_down(leader, f"list_have: {str(exc)[:80]}")
            return
        finally:
            self.relay_probing.discard(leader)
        self._relay_learn(leader, reply.hashes)

    def _relay_announce(self, batch: list[str]) -> None:
        """Room leader: tell the other room leaders (only them) which of the chunks homed
        in this room it just got. Not awaited: a cut room link must not delay the
        announcements inside the room."""
        mine = [d for d in batch if self.spec.home_room(d) == self.group]
        if not mine:
            return
        message = pb.HaveMsg(sender=self.id, hashes=mine)
        for room in self.spec.groups:
            leader = self._room_leader(room)
            if room != self.group and leader and leader != self.id:
                asyncio.ensure_future(self._quiet(leader, "Peer/Have", message))

    async def _fetch_from_origin(self, digest: str) -> bytes:
        last: Exception | None = None
        for node in origin_order(digest, self.spec.origin_ids()):  # home nodes first
            try:
                reply = await self._call(
                    node, "Origin/GetChunk",
                    pb.GetChunkRequest(hash=digest, requester=self.id),
                    self._origin_timeout(),
                )
                return reply.data
            except (NetError, RemoteError) as exc:
                last = exc
        raise NetError(f"no origin node has {digest[:12]}: {last}")

    def _wanted(self, digest: str) -> bool:
        return any(digest in self.manifests[v]["chunks"] for v in self.wanted_versions())

    def _store(self, digest: str, data: bytes, source: str, elapsed: float | None,
               actual: str) -> bool:
        """Keep a verified chunk; announce it; finish versions. False if it was rejected.
        ``actual`` is the chunk's SHA-256, computed off the event loop by the caller."""
        if actual != digest and "no_rehash" not in self.bugs:
            self.log.emit("chunk_rejected", hash=digest, source=source, actual=actual)
            return False
        if self.blobs.has(digest) or not self._wanted(digest):
            return True  # duplicate, or revoked while in flight
        self.blobs.put(digest, data, verify=False)
        self.relay_wait.pop(digest, None)
        self.leader_only.pop(digest, None)
        finished = []
        for version, missing in self.missing.items():
            if digest in missing:
                missing.discard(digest)
                if not missing:
                    finished.append(version)
        fields = {"ms": round(elapsed * 1000, 1)} if elapsed is not None else {}
        self.log.emit("chunk_stored", hash=digest, source=source, bytes=len(data),
                      ok=actual == digest, actual=actual, **fields)
        self.pending_have.append(digest)
        if finished:
            self.log.emit("version_complete", versions=finished)
            asyncio.ensure_future(self._after_progress())
        else:
            self._emit_state()
        return True

    def _chunk_bytes(self, digest: str) -> int:
        for manifest in self.manifests.values():
            size = (manifest.get("sizes") or {}).get(digest)
            if size is not None:
                return int(size)
        return self.spec.chunk_size

    async def _fetch(self, digest: str, source: str) -> None:
        started = self._now()
        relayed = self.relay and self._other_room(source)
        # Observational (dashboard animation): the request leaves now; chunk_stored or
        # chunk_fetch_dropped ends it.
        self.log.emit("chunk_fetch", hash=digest, source=source, bytes=self._chunk_bytes(digest))
        try:
            if source == ORIGIN:
                data = await self._fetch_from_origin(digest)
            else:
                reply = await self._call(
                    source, "Peer/GetChunk",
                    pb.GetChunkRequest(hash=digest, requester=self.id),
                    self._relay_timeout() if relayed else self._member_timeout(),
                )
                data = reply.data
            elapsed = max(self._now() - started, 1e-6)
            if not self._store(digest, data, source, elapsed, await sha256_hex_async(data)):
                self.selector.penalize(source)
                self.failed_until[(digest, source)] = self._now() + self.timing.rpc_timeout * 10
                return
            self.selector.update(source, len(data) / elapsed)
            if source != ORIGIN and not relayed:
                self.recent_fetch.append(elapsed)
            if relayed:
                self.log.emit("relay_fetch", hash=digest, from_room=self.spec.group_of(source),
                              source=source, reason="home_room", bytes=len(data),
                              ms=round(elapsed * 1000, 1))
            if (source == ORIGIN or relayed) and self.is_room_leader() and \
                    not (self.spec.flat or self.spec.direct):
                self._push_one(digest, data)
        except RemoteError as exc:
            if exc.code == "NOT_FOUND" and source in self.have:
                self.have[source].discard(digest)
            if exc.code == "NOT_FOUND" and source in self.relay_have:
                # An announcement we kept from before its GC (ListHave lists what a leader
                # holds, not what it will fetch): wait for its next Have, not the origin.
                self.relay_have[source].discard(digest)
                return
            self.failed_until[(digest, source)] = self._now() + self.timing.rpc_timeout
        except NetError as exc:
            self.selector.penalize(source)
            self.failed_until[(digest, source)] = self._now() + self.timing.rpc_timeout * 4
            if self.relay and self._other_room(source):
                self.log.emit("relay_fetch_failed", hash=digest, source=source,
                              from_room=self.spec.group_of(source), error=str(exc)[:120])
                self._relay_probe(source)  # dead or cut off, or only this request lost?

    def _push_one(self, digest: str, data: bytes) -> None:
        """Room leader: hand a chunk from the origin to one member, round robin."""
        targets = [m for m in self.others if self.alive(m)]
        if not targets:
            return
        target = targets[self.push_cursor % len(targets)]
        self.push_cursor += 1
        # Relay mode on a paced link: let the other leaders' requests for a chunk of this room
        # (they follow our Have within a few have_flush) take the link first. The other rooms
        # wait for the whole relay chain; this room gets the chunk a few hops later anyway.
        delay = 0.0
        if self.relay and self._link_floor() > 0 and self.spec.home_room(digest) == self.group:
            delay = 6 * self.timing.have_flush + self.timing.rpc_timeout / 2
        asyncio.ensure_future(self._push_to(target, digest, data, delay))

    async def _push_to(self, target: str, digest: str, data: bytes, delay: float = 0.0) -> None:
        if delay:
            await asyncio.sleep(delay)
        self.log.emit("chunk_push", hash=digest, to=target, bytes=len(data))
        ack = await self._quiet(target, "Peer/Push", pb.PutChunkRequest(hash=digest, data=data),
                                self._member_timeout())
        if ack is None or not ack.ok or ack.detail:
            # Observational: the push did not store the chunk there (lost, refused, or the
            # target had it already).
            self.log.emit("chunk_push_dropped", hash=digest, to=target,
                          why="lost" if ack is None else (ack.detail or "refused"))

    async def rpc_push(self, request: pb.PutChunkRequest) -> pb.Ack:
        if self.blobs.has(request.hash):
            return pb.Ack(ok=True, detail="already had")
        ok = self._store(request.hash, request.data, PUSH, None,
                         await sha256_hex_async(request.data))
        flight = self.inflight.get(request.hash)
        if ok and flight is not None and self.blobs.has(request.hash):
            # The bytes are here already: drop our own request for it, which would only use
            # another machine's link a second time.
            flight[1].cancel()
        return pb.Ack(ok=ok)

    def _fetch_done(self, digest: str, source: str, task: asyncio.Task) -> None:
        """Bookkeeping for a finished fetch. A done-callback, not a ``finally``: a task
        cancelled before its first step never runs its body, and a ``finally`` there
        would leak the slot (the machine then waits forever with fewer parallel slots)."""
        if self.inflight.get(digest, (None, None))[1] is task:
            self.inflight.pop(digest, None)
            self.inflight_since.pop(digest, None)
        if not self.blobs.has(digest):
            self.log.emit("chunk_fetch_dropped", hash=digest, source=source)
        self.inflight_to[source] = max(0, self.inflight_to.get(source, 1) - 1)
        self.kick.set()

    async def _after_progress(self) -> None:
        if self.view:
            await self._apply_current(self.view)
            await self._maybe_load_trial(self.view)
        self._emit_state()

    async def _have_loop(self) -> None:
        while self.running:
            await asyncio.sleep(self.timing.have_flush)
            if not self.pending_have:
                continue
            batch, self.pending_have = self.pending_have, []
            message = pb.HaveMsg(sender=self.id, hashes=batch)
            if self.relay and self.is_room_leader():
                self._relay_announce(batch)
            targets = [m for m in self.others if self.alive(m)]
            await asyncio.gather(*(self._quiet(m, "Peer/Have", message) for m in targets))

    async def rpc_have(self, request: pb.HaveMsg) -> pb.Ack:
        if request.sender in self.have:
            self.have[request.sender].update(request.hashes)
            self.kick.set()
        elif self.relay and self._other_room(request.sender):
            self._relay_learn(request.sender, request.hashes)
        return pb.Ack(ok=True)

    async def rpc_list_have(self, request: pb.Empty) -> pb.HaveMsg:
        return pb.HaveMsg(sender=self.id, hashes=sorted(self.blobs.hashes()))

    async def rpc_get_chunk(self, request: pb.GetChunkRequest) -> pb.GetChunkReply:
        if self.relay and self._other_room(request.requester) and \
                self._room_leader(self.spec.group_of(request.requester)) != request.requester:
            # Across rooms, chunks go from room leader to room leader only.
            raise AppError("NOT_LEADER", f"{request.requester} is not a room leader")
        data = self.blobs.get(request.hash)
        if data is None:
            raise AppError("NOT_FOUND", request.hash)
        self.uploads += 1
        try:
            return pb.GetChunkReply(hash=request.hash, data=data)
        finally:
            self.uploads -= 1

    # ================================================== readiness barrier ==
    async def rpc_prepare(self, request: pb.PrepareRequest) -> pb.PrepareReply:
        version = request.version
        if version in self.dead:
            return pb.PrepareReply(vote="no", reason="revoked")
        if version < self.active:
            return pb.PrepareReply(vote="no", reason=f"already at v{self.active}")
        if version not in self.manifests:
            asyncio.ensure_future(self._sync_once())  # our view is behind: pull it now
            return pb.PrepareReply(vote="not_ready", reason="unknown version, syncing")
        if not self.complete(version):
            self.kick.set()  # "not ready" starts the download (design review issue 5)
            total = len(self.manifests[version]["chunks"])
            done = total - len(self.missing.get(version, ()))
            return pb.PrepareReply(vote="not_ready", reason=f"downloading {done}/{total}",
                                   have=done, total=total)
        if not await self._load_app(version, "prepare"):
            return pb.PrepareReply(vote="not_ready", reason="loading")
        if request.txid not in self.prepared:
            self.prepared[request.txid] = {"version": version, "since": self._now()}
            self._persist()
            self.log.emit("tpc_vote", txid=request.txid, version=version, vote="yes")
        return pb.PrepareReply(vote="yes")

    async def rpc_decide(self, request: pb.DecideRequest) -> pb.Ack:
        done = await self._apply_decision(
            request.txid, request.decision, request.signed_json, request.raft_index
        )
        return pb.Ack(ok=done)

    async def _apply_decision(
        self, txid: str, decision: str, signed_json: str, raft_index: int
    ) -> bool:
        """True when the decision is fully applied here (the leader stops resending)."""
        done = True
        if decision == "commit":
            try:
                signed = json.loads(signed_json) if signed_json else None
                doc = self.keys.origin.verify(signed, "current")
            except (SignatureError, json.JSONDecodeError):
                self.log.emit("bad_signature", what="current", txid=txid)
                return False
            version, index = int(doc["version"]), int(doc["raft_index"])
            self.latest_index = max(self.latest_index, index)
            if index > self.active_index or "allow_downgrade" in self.bugs:
                await self._activate(version, index, "commit")
            done = self.active_index >= index
            if not done:
                asyncio.ensure_future(self._sync_once())
        if txid in self.prepared and done:
            self.prepared.pop(txid, None)
            self._persist()
            self.log.emit("tpc_done", txid=txid, decision=decision)
        return done

    def _resolve_prepared_from_view(self, view: dict[str, Any]) -> None:
        """A decided transaction in the view ends our prepared record (the switch itself
        comes from the attested current version in the same view)."""
        for txid in list(self.prepared):
            tx = view.get("tpc", {}).get(txid)
            if tx and tx["state"] != "started" and \
                    (tx["state"] == "abort" or self.active_index >= tx["decision_index"]):
                self.prepared.pop(txid, None)
                self._persist()
                self.log.emit("tpc_done", txid=txid, decision=tx["state"])

    async def _decision_loop(self) -> None:
        """A prepared participant that hears nothing asks the Raft cluster (no blocking 2PC)."""
        while self.running:
            await asyncio.sleep(self.timing.decision_wait / 2)
            now = self._now()
            for txid, info in list(self.prepared.items()):
                if now - info.get("since", now) < self.timing.decision_wait:
                    continue
                try:
                    reply = await self.origin.call_any(
                        "Origin/GetDecision", pb.DecisionRequest(txid=txid)
                    )
                except OriginUnavailable:
                    continue
                if reply.decision in ("commit", "abort"):
                    self.log.emit("tpc_asked_raft", txid=txid, decision=reply.decision)
                    await self._apply_decision(txid, reply.decision, reply.signed_json,
                                               reply.raft_index)
                else:
                    info["since"] = now

    # ================================================================ serving ==
    async def rpc_status(self, request: pb.Empty) -> pb.PeerStatus:
        return pb.PeerStatus(
            id=self.id,
            group=self.group,
            active_version=self.active,
            loaded=sorted(self.app.loaded()) if self.app else [],
            complete=sorted(v for v in self.manifests if self.complete(v)),
            app_host=self.app is not None,
            assign_index=self.assign_index,
            group_leader=self.leader or "",
            dead=sorted(self.dead),
            view_index=self.view_index,
            quarantined=self.quarantined,
        )

    async def rpc_serve(self, request: pb.ServeRequest) -> pb.ServeReply:
        version = request.version
        if self.app is None:
            raise AppError("NO_APP", self.id)
        if request.raft_index > self.latest_index:
            self.latest_index = request.raft_index
            asyncio.ensure_future(self._sync_once())  # the gateway knows a newer state
        if version in self.dead:
            raise AppError("REVOKED", f"v{version}")
        if version not in self.app.loaded():
            raise AppError("WRONG_VERSION", f"v{version} not loaded")
        if not request.shadow:
            # Activation tier: users only get a committed version. Older committed
            # versions stay loaded so a request pinned to them is answered exactly.
            if self.quarantined:
                raise AppError("QUARANTINED", self.id)
            if version > self.active:
                raise AppError("NOT_ACTIVE", f"v{version} is not active here yet")
        answer = await self.app.handle(request.question, version)
        probe = {"probe": True} if request.request_id.startswith(PROBE_PREFIX) else {}
        self.log.emit(
            "serve", request_id=request.request_id, version=version, shadow=request.shadow,
            request_index=request.raft_index, **probe,
        )
        return pb.ServeReply(
            request_id=request.request_id, version=version, answer=answer, served_by=self.id
        )

    # ============================================================ reporting ==
    def progress(self) -> dict[str, list[int]]:
        out = {}
        for version, manifest in self.manifests.items():
            total = len(manifest["chunks"])
            out[str(version)] = [total - len(self.missing.get(version, ())), total]
        return out

    def _emit_state(self, force: bool = False) -> None:
        loaded = sorted(self.app.loaded()) if self.app else []
        progress = self.progress()
        key = (self.active, tuple(loaded), json.dumps(progress, sort_keys=True), self.leader,
               self.assign_index, self.quarantined)
        if key == self.last_state_event and not force:
            return
        now = self._now()
        previous = self.last_state_event or (None, None)
        if not force and now - self.last_state_ts < 0.2 and key[:2] == previous[:2]:
            return  # progress-only changes are throttled; version changes are not
        self.last_state_ts = now
        self.last_state_event = key
        self.log.emit(
            "peer_state",
            active=self.active,
            loaded=loaded,
            progress=progress,
            leader=self.leader,
            assign_index=self.assign_index,
            dead=sorted(self.dead),
            group=self.group,
            quarantined=self.quarantined,
        )

    def snapshot(self) -> dict[str, Any]:
        """End-of-run state for the checker (I2, I3, I4).

        ``exclusive_held[v]`` counts chunks held that belong to v and to no other
        known, non-revoked version: after a revocation it must be 0.
        """
        known = {**self.dead_manifests, **self.manifests}
        held = self.blobs.hashes()
        exclusive = {}
        for version, manifest in known.items():
            others: set[str] = set()
            for other, other_manifest in known.items():
                if other != version and other not in self.dead:
                    others.update(other_manifest["chunks"])
            exclusive[str(version)] = len((set(manifest["chunks"]) - others) & held)
        accounted: set[str] = set()
        for manifest in known.values():
            accounted.update(manifest["chunks"])
        data = {
            "active": self.active,
            "active_index": self.active_index,
            "loaded": sorted(self.app.loaded()) if self.app else [],
            "dead": sorted(self.dead),
            "chunks": len(held),
            "complete": sorted(v for v in self.manifests if self.complete(v)),
            "bad_chunks": self.blobs.corrupted(),
            "exclusive_held": exclusive,
            "orphans": len(set(held) - accounted),  # chunks of no version this machine knows
            "leader": self.leader,
            "assign_index": self.assign_index,
            "quarantined": self.quarantined,
        }
        self.log.emit("state_snapshot", **data)
        return data
