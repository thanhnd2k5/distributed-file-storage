"""Version-aware gateway (mechanism 9; DS4 §3.4.4 server-cluster front end).

Design review issue 3 ("one commit point, no mixed versions"):

* The gateway reads the current version only from a *confirmed* Raft leader
  (ReadIndex) and never accepts a Raft index smaller than one it has seen, so a
  restarted gateway cannot flip back to an older version through a lagging node.
* Every request is pinned to (version, Raft index). The machine answers exactly
  that version; older committed versions stay loaded for this reason.
* Clients carry a cookie: the highest Raft index they have seen (``min_index``).
  A gateway behind the cookie refreshes first and refuses if it is still
  behind, so two gateways never show one session an older version.
* "Mixed" is defined per session: the version a session sees goes backwards.
  The checker tests exactly that on the ``user_reply`` events.

While a trial exists, a share of requests is copied to the trial room
("shadow"). Those answers never reach users and are only counted by the
validator: user questions are not sent to the judge (design review, minor).
"""

from __future__ import annotations

import asyncio
import random
import uuid

from fleetcast.config import ClusterSpec
from fleetcast.eventlog import EventLog, LogSink
from fleetcast.net.base import AppError, NetError, Network, RemoteError, control_handlers, pb
from fleetcast.origin_client import OriginClient, OriginUnavailable
from fleetcast.state import parse_summary


class Gateway:
    def __init__(self, spec: ClusterSpec, node_id: str, net: Network, sink: LogSink,
                 seed: int | None = None):
        self.spec = spec
        self.id = node_id
        self.net = net
        self.timing = spec.timing_profile()
        self.log = EventLog(node_id, sink)
        self.origin = OriginClient(node_id, net, spec.origin_ids(), self.timing)
        self.rng = random.Random(seed if seed is not None else hash(node_id))
        self.current = 0
        self.current_index = 0
        self.trial = 0
        self.dead: set[int] = set()
        self.live: set[str] = set()
        self.quarantined: set[str] = set()
        self.view_index = 0
        self.log.index_fn = lambda: self.view_index
        self.status: dict[str, pb.PeerStatus] = {}
        self.app_hosts = [node.id for node in spec.app_hosts()]
        self.tasks: list[asyncio.Task] = []
        self.running = False
        self.delivered = 0
        self.mirrored = 0
        self._refreshing: asyncio.Future | None = None

    def handlers(self):
        return {"Gateway/Ask": self.rpc_ask, **control_handlers(self.net, self.id, self.log)}

    async def start(self) -> None:
        self.running = True
        self.log.emit("node_start", role="gateway")
        await self.net.serve(self.id, self.handlers())
        self.tasks = [
            asyncio.ensure_future(self._poll_origin()),
            asyncio.ensure_future(self._poll_peers()),
        ]

    async def stop(self) -> None:
        self.running = False
        for task in self.tasks:
            task.cancel()
        await self.net.unserve(self.id)

    async def refresh(self) -> bool:
        """One confirmed read; concurrent callers share it. True if the view moved on."""
        if self._refreshing is not None and not self._refreshing.done():
            return await asyncio.shield(self._refreshing)
        self._refreshing = asyncio.ensure_future(self._refresh())
        return await asyncio.shield(self._refreshing)

    async def _refresh(self) -> bool:
        try:
            reply = await self.origin.get_state(confirmed=True)
        except (OriginUnavailable, RemoteError, NetError):
            return False
        if reply.applied_index < self.view_index:
            self.log.emit("stale_view_refused", offered=reply.applied_index, known=self.view_index)
            return False  # never go back to an older view of Raft
        moved = reply.applied_index > self.view_index
        self.view_index = reply.applied_index
        view = parse_summary(reply.state_json)
        current, trial = int(view.get("current") or 0), int(view.get("trial") or 0)
        self.dead = {int(v) for v in view.get("deaths", {})}
        self.live = {m for info in view.get("groups", {}).values() for m in info.get("live", [])}
        self.quarantined = set(view.get("quarantined") or {})
        if (current, trial) != (self.current, self.trial):
            self.log.emit("gateway_view", current=current, trial=trial,
                          current_index=int(view.get("current_index") or 0),
                          raft_index=reply.applied_index)
        self.current, self.trial = current, trial
        self.current_index = int(view.get("current_index") or 0)
        return moved

    async def _poll_origin(self) -> None:
        while self.running:
            await self.refresh()
            await asyncio.sleep(self.timing.gateway_poll)

    async def _poll_peers(self) -> None:
        while self.running:
            replies = await asyncio.gather(*(self._status(p) for p in self.app_hosts))
            for peer, reply in zip(self.app_hosts, replies):
                if reply is None:
                    self.status.pop(peer, None)
                else:
                    self.status[peer] = reply
            await asyncio.sleep(self.timing.gateway_poll)

    async def _status(self, peer: str):
        try:
            return await self.net.call(self.id, peer, "Peer/Status", pb.Empty(), self.timing.rpc_timeout)
        except (NetError, RemoteError):
            return None

    def ready_hosts(self, version: int, group: str = "", shadow: bool = False) -> list[str]:
        hosts = [
            peer for peer, status in self.status.items()
            if version in status.loaded
            and version not in status.dead
            and (not group or status.group == group)
            and (shadow or (peer not in self.quarantined and not status.quarantined
                            and status.active_version >= version))
            and (not self.live or peer in self.live)
        ]
        self.rng.shuffle(hosts)
        return hosts

    async def rpc_ask(self, request: pb.AskRequest) -> pb.AskReply:
        request_id = request.request_id or uuid.uuid4().hex[:12]
        if request.min_index > self.view_index:
            # The client has seen a newer state through another gateway: catch up first,
            # but answer quickly either way (the client can try the other gateway).
            try:
                await asyncio.wait_for(self.refresh(), self.timing.rpc_timeout * 2)
            except asyncio.TimeoutError:
                pass
        if request.min_index > self.view_index:
            self.log.emit("behind_session", request_id=request_id, min_index=request.min_index,
                          known=self.view_index)
            raise AppError("BEHIND_SESSION", f"gateway at {self.view_index} < {request.min_index}")
        version, pinned = self.current, self.view_index
        if not version or version in self.dead:
            raise AppError("NO_VERSION", "no current version yet")
        serve = pb.ServeRequest(request_id=request_id, question=request.question,
                                version=version, raft_index=pinned)
        for attempt in range(2):
            for host in self.ready_hosts(version, request.group):
                try:
                    reply = await self.net.call(
                        self.id, host, "Peer/Serve", serve, self.timing.rpc_timeout * 4
                    )
                except (NetError, RemoteError):
                    continue
                if reply.version != version:
                    self.log.emit("mixed_blocked", request_id=request_id, wanted=version,
                                  got=reply.version)
                    continue
                self.delivered += 1
                self.log.emit(
                    "user_reply", request_id=request_id, version=version, served_by=host,
                    group=request.group or "", raft_index=pinned, session=request.session,
                    min_index=request.min_index,
                )
                if self.trial and self.trial not in self.dead and not request.group \
                        and self.rng.random() < self.spec.mirror_fraction:
                    asyncio.ensure_future(
                        self._shadow(request_id, request.question, version, reply.answer)
                    )
                return pb.AskReply(request_id=request_id, version=version, answer=reply.answer,
                                   served_by=host, raft_index=pinned)
            if attempt == 0:
                await asyncio.sleep(self.timing.heartbeat)  # a host may be switching right now
        raise AppError("NO_READY_MACHINE", f"no machine has v{version} active")

    async def _shadow(self, request_id: str, question: str, version: int, answer: str) -> None:
        trial = self.trial
        hosts = [
            h for h in self.ready_hosts(trial, shadow=True)
            if self.status[h].group == self.spec.trial_group
        ]
        for host in hosts:
            try:
                reply = await self.net.call(
                    self.id, host, "Peer/Serve",
                    pb.ServeRequest(request_id=request_id, question=question, version=trial,
                                    shadow=True, raft_index=self.view_index),
                    self.timing.rpc_timeout * 4,
                )
            except (NetError, RemoteError):
                continue
            self.mirrored += 1
            self.log.emit("shadow_reply", request_id=request_id, version=trial, served_by=host)
            if self.spec.validator:
                try:
                    await self.net.call(
                        self.id, self.spec.validator.id, "Validator/SubmitPair",
                        pb.PairMsg(
                            question=question, current_version=version, current_answer=answer,
                            trial_version=trial, trial_answer=reply.answer, request_id=request_id,
                        ),
                        self.timing.rpc_timeout,
                    )
                except (NetError, RemoteError):
                    pass
            return
