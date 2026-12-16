"""A whole FleetCast cluster in one process on the simulated network.

Used by the tests, the experiments (E1-E9), the scene scripts and the dashboard
in "sim" mode. Each node keeps its "disk" (Raft log, chunk store, peer state)
across kill/restart, exactly like a container whose volume survives.
"""

from __future__ import annotations

import asyncio
import itertools
import json
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fleetcast.app import MockAssistant
from fleetcast.blobstore import MemoryBlobStore
from fleetcast.config import Bugs, ClusterSpec, demo_spec
from fleetcast.crypto import Signer, generate_keypair
from fleetcast.eventlog import EventLog, LogSink
from fleetcast.gateway import Gateway
from fleetcast.judge import BlockableJudge, Judge, make_judge
from fleetcast.net.base import pb
from fleetcast.net.sim import SimNetwork
from fleetcast.origin import OriginNode
from fleetcast.package import Package, package_from_bytes
from fleetcast.peer import Peer, PeerDisk
from fleetcast.publisher import (
    PublishResult,
    approve_version,
    publish,
    revoke_version,
    rollback,
)
from fleetcast.raft import RaftStorage
from fleetcast.validator import ValidatorService

CLIENT = "_client"


class SimCluster:
    def __init__(
        self,
        spec: ClusterSpec | None = None,
        bugs: Bugs = Bugs(),
        log_dir: str | Path | None = None,
        seed: int = 0,
        judge: Judge | None = None,
        latency: float = 0.0005,
        peer_ids: list[str] | None = None,
    ):
        # One key per role (design review N4): origin, operator, validator, and the optional
        # rollback key of the Telegram bot.
        keys = {role: generate_keypair() for role in ("origin", "operator", "validator", "rollback")}
        self.spec = (spec or demo_spec(timing="fast")).with_(
            public_key=keys["origin"][1],
            operator_public_key=keys["operator"][1],
            validator_public_key=keys["validator"][1],
            rollback_public_key=keys["rollback"][1],
        )
        self.signer = Signer(keys["origin"][0])
        self.operator = Signer(keys["operator"][0])
        self.validator_signer = Signer(keys["validator"][0])
        self.rollback_signer = Signer(keys["rollback"][0])
        self.bugs = bugs
        self.seed = seed
        self.net = SimNetwork(latency=latency, seed=seed)
        self.net.configure_sites(
            {n.id: self.spec.site_of(n.id) for n in self.spec.all_nodes()},
            self.spec.inter_room_rate,
        )
        self.cookies: dict[str, int] = {}  # client session -> highest Raft index seen
        self.sink = LogSink(log_dir)
        # "sim": a stand-in for the remote judge, so blocking its network means something.
        self.judge = BlockableJudge(judge or make_judge("sim"))
        self.origin_disks = {o.id: (RaftStorage(), MemoryBlobStore()) for o in self.spec.origins}
        self.peer_disks = {p.id: (MemoryBlobStore(), PeerDisk()) for p in self.spec.peers()}
        self.origins: dict[str, OriginNode] = {}
        self.peers: dict[str, Peer] = {}
        self.gateways: dict[str, Gateway] = {}
        self.validator: ValidatorService | None = None
        self.started_peers = peer_ids  # None = all
        self._ids = itertools.count(1)
        self.hlog = EventLog("harness", self.sink)

    # ---------------------------------------------------------- lifecycle --
    def _make_origin(self, node_id: str) -> OriginNode:
        storage, blobs = self.origin_disks[node_id]
        return OriginNode(self.spec, node_id, self.net, self.sink, self.signer, self.bugs,
                          storage, blobs, seed=hash((self.seed, node_id)))

    def _make_peer(self, node_id: str) -> Peer:
        blobs, disk = self.peer_disks[node_id]
        app = MockAssistant() if self.spec.node(node_id).app else None
        return Peer(self.spec, node_id, self.net, self.sink, self.bugs, blobs, disk, app,
                    seed=hash((self.seed, node_id)))

    async def start(self, with_gateways: bool = True) -> "SimCluster":
        for node in self.spec.origins:
            self.origins[node.id] = self._make_origin(node.id)
        for node in self.spec.peers():
            if self.started_peers is None or node.id in self.started_peers:
                self.peers[node.id] = self._make_peer(node.id)
        await asyncio.gather(*(o.start() for o in self.origins.values()))
        await asyncio.gather(*(p.start() for p in self.peers.values()))
        if with_gateways:
            for node in self.spec.gateways:
                self.gateways[node.id] = Gateway(self.spec, node.id, self.net, self.sink,
                                                 seed=hash((self.seed, node.id)), bugs=self.bugs)
                await self.gateways[node.id].start()
            if self.spec.validator:
                self.validator = ValidatorService(self.spec, self.spec.validator.id, self.net,
                                                  self.sink, self.judge, self.validator_signer)
                await self.validator.start()
        return self

    async def stop(self) -> None:
        for gateway in self.gateways.values():
            await gateway.stop()
        if self.validator:
            await self.validator.stop()
        await asyncio.gather(*(p.stop() for p in self.peers.values()))
        await asyncio.gather(*(o.stop() for o in self.origins.values()))
        self.sink.close()

    async def __aenter__(self) -> "SimCluster":
        return await self.start()

    async def __aexit__(self, *exc: Any) -> None:
        await self.stop()

    # -------------------------------------------------------------- faults --
    def alive(self, node_id: str) -> bool:
        return node_id in self.net.handlers

    async def kill(self, node_id: str) -> None:
        if node_id in self.origins:
            node = self.origins.pop(node_id)
        elif node_id in self.peers:
            node = self.peers.pop(node_id)
        elif node_id in self.gateways:
            node = self.gateways.pop(node_id)
        else:
            raise KeyError(node_id)
        await node.stop()
        self.hlog.emit("node_killed", target=node_id)

    async def restart(self, node_id: str) -> None:
        if node_id in {o.id for o in self.spec.origins}:
            node = self._make_origin(node_id)
            self.origins[node_id] = node
        elif node_id in {p.id for p in self.spec.peers()}:
            node = self._make_peer(node_id)
            self.peers[node_id] = node
        else:
            node = Gateway(self.spec, node_id, self.net, self.sink, bugs=self.bugs)
            self.gateways[node_id] = node
        self.hlog.emit("node_restarted", target=node_id)
        await node.start()

    def split_group(self, group: str, side: list[str]) -> None:
        """Cut a room in two: ``side`` cannot talk to the rest of the room."""
        others = [m.id for m in self.spec.groups[group] if m.id not in side]
        for a in side:
            for b in others:
                self.net.block(a, b)
        self.hlog.emit("partition", group=group, side=side, others=others)

    def cut_rooms(self, a: str, b: str) -> None:
        """Cut the link between two rooms: no machine of ``a`` can talk to one of ``b``
        (each room still reaches the origin and the other rooms)."""
        side = [m.id for m in self.spec.groups[a]]
        others = [m.id for m in self.spec.groups[b]]
        for x in side:
            for y in others:
                self.net.block(x, y)
        self.hlog.emit("partition", group=f"{a}-{b}", rooms=[a, b], side=side, others=others)

    def heal(self) -> None:
        self.net.heal()
        self.hlog.emit("heal")

    def slow(self, node_id: str, rate_bps: float = 0.0, delay: float = 0.0) -> None:
        if rate_bps:
            self.net.set_rate(node_id, rate_bps)
        self.net.set_delay(node_id, delay)
        self.hlog.emit("slow", target=node_id, rate_bps=rate_bps, delay=delay)

    def block_judge(self, blocked: bool = True) -> None:
        self.judge.blocked = blocked
        self.hlog.emit("judge_blocked", blocked=blocked)

    # ------------------------------------------------------------- queries --
    def leader(self) -> OriginNode | None:
        leaders = [o for o in self.origins.values() if o.is_leader() and o.raft.leader_ready]
        return max(leaders, key=lambda o: o.raft.term) if leaders else None

    def state(self):
        node = self.leader() or next(iter(self.origins.values()))
        return node.state

    async def wait_for(self, predicate: Callable[[], bool], timeout: float = 15.0,
                       what: str = "condition") -> None:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout
        while not predicate():
            if loop.time() > deadline:
                raise TimeoutError(f"timed out waiting for {what}")
            await asyncio.sleep(0.02)

    async def wait_leader(self, timeout: float = 10.0) -> OriginNode:
        await self.wait_for(lambda: self.leader() is not None, timeout, "a Raft leader")
        return self.leader()

    async def wait_groups(self, timeout: float = 10.0) -> None:
        """Every room has a leader known to Raft and reports all its live machines."""
        def ready() -> bool:
            leader = self.leader()
            if leader is None:
                return False
            groups = leader.state.groups
            for name, members in self.spec.groups.items():
                live = {m.id for m in members if m.id in self.peers}
                if name not in groups or set(groups[name]["live"]) != live:
                    return False
            return True

        await self.wait_for(ready, timeout, "room membership in Raft")

    async def wait_active(self, version: int, timeout: float = 20.0,
                          nodes: list[str] | None = None) -> None:
        targets = nodes or list(self.peers)
        await self.wait_for(
            lambda: all(self.peers[n].active == version for n in targets if n in self.peers),
            timeout, f"all machines on v{version}",
        )

    # ------------------------------------------------------------ releases --
    def demo_package(self, version: int, weights_size: int = 512 * 1024,
                     kind: str = "model") -> Package:
        from fleetcast.demo_data import demo_files

        return package_from_bytes(version, f"v{version}",
                                  demo_files(version, weights_size, self.spec.chunk_size, kind),
                                  self.spec.chunk_size)

    async def publish(self, package: Package, approve: bool = False, notes: str = "") -> PublishResult:
        await self.wait_leader()
        return await publish(self.net, CLIENT, self.spec.origin_ids(), package,
                             self.spec.timing_profile(), self.operator, approve=approve,
                             notes=notes)

    def _client(self):
        from fleetcast.origin_client import OriginClient

        return OriginClient(CLIENT, self.net, self.spec.origin_ids(), self.spec.timing_profile())

    async def approve(self, version: int, reason: str = "manual") -> dict[str, Any]:
        return await approve_version(self._client(), self.operator, version, reason)

    async def revoke(self, version: int, reason: str = "manual") -> dict[str, Any]:
        return await revoke_version(self._client(), self.operator, version, reason)

    async def rollback(self, to_version: int, approve: bool = True) -> PublishResult:
        return await rollback(self.net, CLIENT, self.spec.origin_ids(), self.spec.timing_profile(),
                              self.operator, to_version, approve=approve)

    async def admin(self, command: dict[str, Any]) -> dict[str, Any]:
        """Operator actions by name: {"type": "approve"|"revoke", "version": n, "reason": ...}
        or {"type": "rollback", "to": n}. All are signed with the operator key."""
        kind = command["type"]
        if kind == "approve":
            return await self.approve(command["version"], command.get("reason", "manual"))
        if kind == "revoke":
            return await self.revoke(command["version"], command.get("reason", "manual"))
        if kind == "rollback":
            result = await self.rollback(command["to"], approve=command.get("approve", True))
            return {"version": result.version, "raft_index": result.raft_index}
        raise ValueError(f"unknown admin command {kind}")

    async def wait_gateways(self, version: int, timeout: float = 10.0) -> None:
        await self.wait_for(
            lambda: all(g.current == version and
                        g.ready_hosts(version) for g in self.gateways.values()),
            timeout, f"gateways on v{version}",
        )

    async def ask(self, question: str, group: str = "", gateway: str | None = None,
                  timeout: float = 3.0, session: str = "s0") -> pb.AskReply:
        """Ask through a gateway, carrying the session cookie (the highest Raft index the
        session has seen) so that no gateway can show this session an older version."""
        target = gateway or next(iter(self.gateways))
        reply = await self.net.call(
            CLIENT, target, "Gateway/Ask",
            pb.AskRequest(question=question, group=group, request_id=f"r{next(self._ids)}",
                          session=session, min_index=self.cookies.get(session, 0)),
            timeout,
        )
        self.cookies[session] = max(self.cookies.get(session, 0), reply.raft_index)
        return reply

    async def snapshot_all(self) -> dict[str, dict[str, Any]]:
        return {node_id: peer.snapshot() for node_id, peer in self.peers.items()}

    def events(self) -> list[dict[str, Any]]:
        return self.sink.events

    def dump_events(self, path: str | Path) -> None:
        with Path(path).open("w", encoding="utf-8") as handle:
            for event in self.sink.events:
                handle.write(json.dumps(event, ensure_ascii=False) + "\n")


async def ask_many(cluster: SimCluster, count: int, interval: float = 0.0,
                   gateways: list[str] | None = None) -> list[pb.AskReply | None]:
    """Send the published questions round-robin; failures become None."""
    from fleetcast.demo_data import QUESTIONS
    from fleetcast.net.base import NetError, RemoteError

    out: list[pb.AskReply | None] = []
    names = gateways or list(cluster.gateways)
    for i in range(count):
        question = QUESTIONS[i % len(QUESTIONS)]["q"]
        try:
            out.append(await cluster.ask(question, gateway=names[i % len(names)],
                                         session=f"s{i % 3}"))
        except (NetError, RemoteError):
            out.append(None)
        if interval:
            await asyncio.sleep(interval)
    return out
