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
* Read lease (design review A1, DS4 §7.4.3): a confirmed read comes with a lease,
  counted from when the read was sent. Inside it the gateway answers from its view;
  outside it, a request waits for a confirmed read sent after the request arrived.
  The Raft leader commits a new current version only after every lease it granted
  has run out, so a request that reaches the gateway after the commit is answered
  with the new version (checker I7). There is no degraded mode: a gateway that
  cannot reach the Raft majority refuses (``ORIGIN_UNREACHABLE``) instead of
  answering from an old view; FleetCast picks consistency over availability here.

While a trial exists, a share of requests is copied to the trial room
("shadow"). Those answers never reach users and are only counted by the
validator: user questions are not sent to the judge (design review, minor).
"""

from __future__ import annotations

import asyncio
import os
import random
import uuid

from fleetcast.config import Bugs, ClusterSpec
from fleetcast.eventlog import EventLog, LogSink
from fleetcast.net.base import AppError, NetError, Network, RemoteError, control_handlers, pb
from fleetcast.origin_client import OriginClient, OriginUnavailable
from fleetcast.state import parse_summary
from fleetcast.util import PROBE_PREFIX, now_ms

# Refusals that mean "this machine does not run that version for users now": the version is not
# ready there. Any other failure of a host that had the version ready (a timeout, a crash of the
# assistant, an unknown error) means the assistant itself did not answer.
NOT_READY = frozenset({"NO_APP", "REVOKED", "WRONG_VERSION", "QUARANTINED", "NOT_ACTIVE"})
# NetError texts of a call that reached the host and then failed or ran out of time (sim and gRPC);
# "is down", "blocked", UNAVAILABLE: the host was not reachable at all.
ANSWER_FAILED = ("timeout", "DEADLINE_EXCEEDED", "INTERNAL", "UNKNOWN", "died while handling",
                 "died before replying")


def answer_failed(exc: Exception) -> bool:
    """Did this Peer/Serve failure happen while the host was answering?"""
    if isinstance(exc, RemoteError):
        return exc.code not in NOT_READY
    text = str(exc)
    return any(text.startswith(m) or m in text for m in ANSWER_FAILED)


def serve_timeout(rpc_timeout: float) -> float:
    """Seconds one machine may take to answer before the gateway asks the next one.

    ``FLEETCAST_SERVE_TIMEOUT`` (0 or unset: 4 x ``rpc_timeout``). With a model per machine, a
    slow machine is worth skipping after a few seconds. In the demo the 12 machines share ONE
    llama: an answer took 2-30 s, the 4 s limit cancelled it half-way and the same question went
    to the next machine, i.e. to the same llama again. One customer question became up to 24
    cancelled llama requests; under that load Raft missed heartbeats and customers timed out.
    """
    try:
        value = float(os.environ.get("FLEETCAST_SERVE_TIMEOUT") or 0)
    except ValueError:
        value = 0.0
    return value if value > 0 else rpc_timeout * 4


class Gateway:
    def __init__(self, spec: ClusterSpec, node_id: str, net: Network, sink: LogSink,
                 seed: int | None = None, bugs: Bugs = Bugs()):
        self.spec = spec
        self.id = node_id
        self.net = net
        self.timing = spec.timing_profile()
        self.log = EventLog(node_id, sink)
        self.origin = OriginClient(node_id, net, spec.origin_ids(), self.timing)
        self.rng = random.Random(seed if seed is not None else hash(node_id))
        self.serve_timeout = serve_timeout(self.timing.rpc_timeout)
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
        self._refresh_sent = 0.0
        self.bugs = bugs
        self.lease_until = 0.0  # loop time until which the view may be used without a read
        self.fresh_sent = -1.0  # loop time when the newest successful confirmed read was sent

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

    def _now(self) -> float:
        return asyncio.get_running_loop().time()

    async def refresh(self, after: float | None = None) -> bool:
        """One confirmed read; concurrent callers share it. True if the view moved on.

        ``after``: share only a read sent at or after this loop time (a request that
        arrived at ``after`` must not be answered from a read that started before it).
        """
        while True:
            running = self._refreshing is not None and not self._refreshing.done()
            if running and (after is None or self._refresh_sent >= after):
                return await asyncio.shield(self._refreshing)
            if running:
                await asyncio.shield(self._refreshing)  # too old for us: wait, then read again
                continue
            self._refresh_sent = self._now()
            self._refreshing = asyncio.ensure_future(self._refresh(self._refresh_sent))
            return await asyncio.shield(self._refreshing)

    def usable(self, arrived: float) -> bool:
        """May a request that arrived at ``arrived`` be answered from the current view?"""
        if "stale_gateway" in self.bugs:
            return self.view_index > 0  # planted bug: the old degraded mode
        return self._now() < self.lease_until or self.fresh_sent >= arrived

    async def _refresh(self, sent: float) -> bool:
        try:
            reply = await self.origin.get_state(confirmed=True)
        except (OriginUnavailable, RemoteError, NetError):
            return False
        if reply.applied_index < self.view_index:
            self.log.emit("stale_view_refused", offered=reply.applied_index, known=self.view_index)
            return False  # never go back to an older view of Raft
        self.fresh_sent = sent
        self.lease_until = sent + reply.lease_ms / 1000.0 if reply.lease_ms else 0.0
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
        arrived, arrived_ms = self._now(), round(now_ms(), 3)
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
        if not self.usable(arrived):
            # Lease ran out (or a commit is being fenced): read again, sent after arrival.
            try:
                await asyncio.wait_for(self.refresh(after=arrived), self.timing.rpc_timeout * 2)
            except asyncio.TimeoutError:
                pass
            if not self.usable(arrived):
                self.log.emit("origin_unreachable", request_id=request_id)
                raise AppError("ORIGIN_UNREACHABLE",
                               "cannot confirm the current version with a Raft majority")
        version, pinned = self.current, self.view_index
        pinned_ms = round(now_ms(), 3)  # the order of pins, not of answers, is what must not go back
        if not version or version in self.dead:
            raise AppError("NO_VERSION", "no current version yet")
        serve = pb.ServeRequest(request_id=request_id, question=request.question,
                                version=version, raft_index=pinned)
        failed: list[str] = []  # hosts that had the version ready but did not answer
        for attempt in range(2):
            for host in self.ready_hosts(version, request.group):
                try:
                    reply = await self.net.call(self.id, host, "Peer/Serve", serve, self.serve_timeout)
                except (NetError, RemoteError) as exc:
                    if answer_failed(exc):
                        failed.append(host)
                    continue
                if reply.version != version:
                    self.log.emit("mixed_blocked", request_id=request_id, wanted=version,
                                  got=reply.version)
                    continue
                if request_id.startswith(PROBE_PREFIX):
                    # The post-release monitor's probe: not a customer, so not counted, not
                    # mirrored to the trial room, and logged apart from customer replies.
                    self.log.emit("probe_reply", request_id=request_id, version=version,
                                  served_by=host, group=request.group or "", raft_index=pinned)
                    return pb.AskReply(request_id=request_id, version=version, answer=reply.answer,
                                       served_by=host, raft_index=pinned)
                self.delivered += 1
                self.log.emit(
                    "user_reply", request_id=request_id, version=version, served_by=host,
                    group=request.group or "", raft_index=pinned, session=request.session,
                    min_index=request.min_index, arrived=arrived_ms, pinned_at=pinned_ms,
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
        if failed:
            # Some host runs v<version> for users, but none answered in time: that is a slow (or
            # crashed) assistant, not a release in progress.
            self.log.emit("app_timeout", request_id=request_id, version=version,
                          hosts=sorted(set(failed)))
            raise AppError("APP_TIMEOUT", "máy chạy trợ lý trả lời quá chậm")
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
                    self.serve_timeout,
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
