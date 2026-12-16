"""Cluster topology, timing profiles and the pre-installed bug switches."""

from __future__ import annotations

import json
import os
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any

MIB = 1024 * 1024


@dataclass(frozen=True)
class Timing:
    """All protocol timers, in seconds. ``FAST`` is used by tests and the simulator."""

    heartbeat: float = 0.5  # peer heartbeat period inside a group
    suspect_periods: float = 2.0  # "quá 2 chu kỳ không thấy thì nghi đã chết" (DS4 §8.2.8)
    raft_heartbeat: float = 0.15
    raft_election_min: float = 1.0  # >= 1 s: a busy laptop must not cause false elections (N8)
    raft_election_max: float = 2.0
    rpc_timeout: float = 1.0
    chunk_timeout: float = 15.0
    sync_interval: float = 1.0  # anti-entropy pull period (DS4 §4.4.3)
    report_interval: float = 1.0  # group leader -> Raft membership report
    # Readiness barrier: a participant that shows no download progress (or no answer)
    # for prepare_window is blamed; machines still making progress are waited for, up
    # to prepare_cap in total (a 60-90 s release must not quarantine healthy machines).
    prepare_window: float = 20.0
    prepare_cap: float = 180.0
    decision_wait: float = 3.0  # prepared participant asks Raft after this long
    gateway_poll: float = 0.25
    # Read lease of a gateway (design review A1). The Raft leader commits a new current
    # version only after every lease it granted on the old view has run out.
    gateway_lease: float = 1.0
    judge_timeout: float = 30.0
    leaderless_fallback: float = 4.0  # members may use the origin if leaderless this long
    # Relay mode (ClusterSpec.relay): a room leader waits this long for the home room's
    # leader to announce a chunk before it fetches the chunk from the origin itself.
    relay_fallback: float = 4.0
    tpc_retry_backoff: float = 2.0
    have_flush: float = 0.05  # batch "I have chunk X" announcements
    chunk_deadline: float = 5.0  # a chunk request older than this is cancelled and asked elsewhere
    assign_grace: float = 3.0  # new Raft leader waits this long for beats before removing anyone
    settle_window: float = 10.0  # I4: live machines reach current within this after the last fault

    @property
    def suspect_after(self) -> float:
        return self.heartbeat * self.suspect_periods + self.heartbeat * 0.5


FAST = Timing(
    heartbeat=0.1,
    raft_heartbeat=0.05,
    raft_election_min=0.25,
    raft_election_max=0.5,
    rpc_timeout=0.5,
    chunk_timeout=8.0,
    sync_interval=0.25,
    report_interval=0.2,
    prepare_window=6.0,
    prepare_cap=40.0,
    decision_wait=0.6,
    gateway_poll=0.05,
    gateway_lease=0.2,
    judge_timeout=2.0,
    leaderless_fallback=1.5,
    relay_fallback=1.0,
    tpc_retry_backoff=0.5,
    have_flush=0.02,
    chunk_deadline=1.0,
    assign_grace=0.6,
    settle_window=5.0,
)

PROFILES = {"normal": Timing(), "fast": FAST}

BUG_NAMES = (
    "no_term_check",  # machines accept a room-leader assignment older than the one they know
    "no_rehash",  # received chunks are stored without re-hashing
    "allow_downgrade",  # a machine may move to an older version without a certificate
    "ignore_death_cert",  # death certificates are dropped
    "skip_approval",  # the leader runs 2PC for the trial without an approval
    "stale_gateway",  # a gateway keeps serving its last view without a lease (degraded mode)
)


@dataclass(frozen=True)
class Bugs:
    """Deliberate defects (E7). Enabled with FLEETCAST_BUGS=name,name."""

    enabled: frozenset[str] = frozenset()

    def __contains__(self, name: str) -> bool:
        return name in self.enabled

    @staticmethod
    def from_env() -> "Bugs":
        raw = os.environ.get("FLEETCAST_BUGS", "")
        names = {item.strip() for item in raw.split(",") if item.strip()}
        unknown = names - set(BUG_NAMES)
        if unknown:
            raise ValueError(f"unknown FLEETCAST_BUGS: {sorted(unknown)}")
        return Bugs(frozenset(names))

    @staticmethod
    def of(*names: str) -> "Bugs":
        return Bugs(frozenset(names))


@dataclass
class NodeSpec:
    id: str
    addr: str = ""  # host:port for the gRPC transport; unused by the simulator
    group: str = ""  # room (swarm) for fleet machines, "" for other roles
    app: bool = False  # runs the application (llama.cpp / mock assistant)
    site: str = ""  # physical room/LAN for traffic accounting; "" = same as group ("dc" for others)


@dataclass
class ClusterSpec:
    origins: list[NodeSpec]
    groups: dict[str, list[NodeSpec]]
    gateways: list[NodeSpec] = field(default_factory=list)
    validator: NodeSpec | None = None
    trial_group: str = "A"
    chunk_size: int = 8 * MIB
    public_key: str = ""  # origin signing key (shared by the 3 origin nodes: a stated limit)
    validator_public_key: str = ""  # the validator signs its verdicts with its own key
    operator_public_key: str = ""  # publish / approve / revoke / rollback are operator-signed
    # Optional: the Telegram bot's key. It may only roll back to a recent good version or take
    # one machine out of service (state.FleetState._apply_rollback / _apply_quarantine).
    rollback_public_key: str = ""
    max_parallel: int = 8  # chunk downloads in flight per machine
    selector: str = "bandit"  # random | least_loaded | weighted | bandit
    quarantine_after: int = 2  # 2PC aborts blamed on one machine before it is quarantined
    inter_room_rate: float = 0.0  # bytes/s each site may send to other sites (shared), 0 = none
    flat: bool = False  # E1 baseline: one swarm, every machine may use the origin
    direct: bool = False  # E1/E2 baseline: every machine downloads from the origin
    # Optional: the origin sends about one copy for the whole fleet. Each chunk has a home
    # room; only that room's leader fetches it from the origin, other room leaders fetch
    # it from that leader (docs/contract.md section 7). Off = the default behaviour.
    relay: bool = False
    peer_rate: float = 0.0  # bytes/s upload limit per machine (token bucket), 0 = none
    origin_rate: float = 0.0  # bytes/s upload limit per origin node, 0 = none
    timing_overrides: dict[str, float] = field(default_factory=dict)  # e.g. slower heartbeats for big swarms
    timing: str = "normal"
    keep_versions: int = 3
    mirror_fraction: float = 1.0  # share of user requests copied to the trial

    # ------------------------------------------------------------ lookups --
    def peers(self) -> list[NodeSpec]:
        return [node for members in self.groups.values() for node in members]

    def all_nodes(self) -> list[NodeSpec]:
        nodes = list(self.origins) + self.peers() + list(self.gateways)
        if self.validator:
            nodes.append(self.validator)
        return nodes

    def node(self, node_id: str) -> NodeSpec:
        for node in self.all_nodes():
            if node.id == node_id:
                return node
        raise KeyError(node_id)

    def addr_map(self) -> dict[str, str]:
        return {node.id: node.addr for node in self.all_nodes() if node.addr}

    def origin_ids(self) -> list[str]:
        return [node.id for node in self.origins]

    def group_of(self, node_id: str) -> str:
        for name, members in self.groups.items():
            if any(member.id == node_id for member in members):
                return name
        return ""

    def site_of(self, node_id: str) -> str:
        """Physical site: the room for machines unless set; "dc" for origins and services."""
        for members in self.groups.values():
            for member in members:
                if member.id == node_id:
                    return member.site or member.group
        return "dc"

    def rank(self, node_id: str) -> int:
        """Position in the room list, 1-based; Raft prefers the highest live non-app machine
        (the highest live machine when every machine runs the assistant, apps="all")."""
        for members in self.groups.values():
            for position, member in enumerate(members, start=1):
                if member.id == node_id:
                    return position
        raise KeyError(node_id)

    def home_room(self, digest: str) -> str:
        """Relay mode: the room whose leader fetches this chunk from the origin.
        Every node computes the same answer from the spec, so nothing is stored."""
        rooms = sorted(self.groups)
        return rooms[int(digest[:8], 16) % len(rooms)]

    def relay_active(self) -> bool:
        return self.relay and not (self.flat or self.direct) and len(self.groups) > 1

    def app_hosts(self) -> list[NodeSpec]:
        return [node for node in self.peers() if node.app]

    def timing_profile(self) -> Timing:
        base = PROFILES[self.timing]
        return replace(base, **self.timing_overrides) if self.timing_overrides else base

    # -------------------------------------------------------------- serde --
    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    def save(self, path: str | Path) -> None:
        Path(path).write_text(json.dumps(self.to_dict(), indent=2), encoding="utf-8")

    @staticmethod
    def from_dict(data: dict[str, Any]) -> "ClusterSpec":
        data = dict(data)
        data["origins"] = [NodeSpec(**node) for node in data["origins"]]
        data["groups"] = {
            name: [NodeSpec(**node) for node in members]
            for name, members in data["groups"].items()
        }
        data["gateways"] = [NodeSpec(**node) for node in data.get("gateways", [])]
        if data.get("validator"):
            data["validator"] = NodeSpec(**data["validator"])
        return ClusterSpec(**data)

    @staticmethod
    def load(path: str | Path) -> "ClusterSpec":
        return ClusterSpec.from_dict(json.loads(Path(path).read_text(encoding="utf-8")))

    def with_(self, **changes: Any) -> "ClusterSpec":
        return replace(self, **changes)


APPS_MODES = ("none", "last", "all")  # demo_spec(apps=...): which machines run the assistant


def demo_spec(
    rooms: tuple[str, ...] = ("A", "B", "C"),
    per_room: int = 4,
    gateways: int = 2,
    app_last: bool = True,
    base_port: int = 7000,
    host_style: str = "docker",
    apps: str = "last",
    **extra: Any,
) -> ClusterSpec:
    """3 origin nodes, ``rooms`` x ``per_room`` machines, 2 gateways, 1 validator.

    host_style "docker" uses service names (origin-1:7000); "local" uses
    127.0.0.1 with distinct ports.

    ``apps`` says which machines run the assistant (``app=True``): "last" the last machine
    of each room (A4, B4, C4 with 4 per room), "all" every machine, "none" no machine.
    The older ``app_last=False`` still means "none".
    """
    if apps not in APPS_MODES:
        raise ValueError(f"apps must be one of {', '.join(APPS_MODES)}, not {apps!r}")
    if not app_last:
        apps = "none"
    port = base_port

    def addr(name: str) -> str:
        nonlocal port
        port += 1
        if host_style == "local":
            return f"127.0.0.1:{port}"
        return f"{name.lower()}:7000"

    origins = [NodeSpec(id=f"origin-{i}", addr=addr(f"origin-{i}")) for i in (1, 2, 3)]
    groups = {
        room: [
            NodeSpec(
                id=f"{room}{i}",
                addr=addr(f"{room}{i}"),
                group=room,
                app=apps == "all" or (apps == "last" and i == per_room),
            )
            for i in range(1, per_room + 1)
        ]
        for room in rooms
    }
    gws = [NodeSpec(id=f"gw-{i}", addr=addr(f"gw-{i}")) for i in range(1, gateways + 1)]
    validator = NodeSpec(id="validator", addr=addr("validator"))
    return ClusterSpec(origins=origins, groups=groups, gateways=gws, validator=validator, **extra)
