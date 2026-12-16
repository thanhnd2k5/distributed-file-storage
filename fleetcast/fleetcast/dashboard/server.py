"""FleetCast control dashboard: FastAPI + WebSocket + one static page.

sim  - a whole SimCluster runs inside this process; scenes and every fault work.
live - a deployed cluster (cluster spec + gRPC): polls Origin/GetState and
       Peer/Status, tails ``logs/*.jsonl``, sends Control/SetFault (slow, corrupt,
       block table, judge). Killing containers is left to ``docker compose stop/start``.

Both modes build the same frame (``GET /api/state``, pushed on ``/ws`` about
five times a second). Invariants I1-I6 are re-checked every ~2 s off the loop.

Everything about versions comes from the Raft state: the lifecycle of each
version, the room leader of each room with the Raft index that assigned it,
quarantined machines, the open readiness barrier and the revocation flags.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from collections import defaultdict, deque
from contextlib import asynccontextmanager, contextmanager, suppress
from pathlib import Path
from typing import Any

from fastapi import Body, FastAPI, HTTPException, Request, WebSocket
from fastapi.responses import FileResponse, Response
from fastapi.staticfiles import StaticFiles

from fleetcast import scenarios
from fleetcast.checker import NAMES, check
from fleetcast.cluster import SimCluster
from fleetcast.config import BUG_NAMES, MIB, Bugs, ClusterSpec, demo_spec
from fleetcast.dashboard.scenes import BUG_LABELS, DEFAULT_BUG, SCENES, stall
from fleetcast.dashboard.story import snapshot_from_frame
from fleetcast.dashboard.trace import SceneTrace
from fleetcast.dashboard.uploads import Uploads
from fleetcast.net.base import NetError, RemoteError, pb
from fleetcast.origin_client import OriginUnavailable
from fleetcast.peer import ORIGIN, PUSH

STATIC = Path(__file__).parent / "static"
FRAME_INTERVAL = 0.2
SAMPLE_INTERVAL = 0.5
CHECK_INTERVAL = 2.0
# Scene pace: factor on the machines' simulated upload rate while a scene runs ("slow": 4x
# slower, so an audience can follow chunks spreading through the rooms). See SimBackend.set_pace.
PACES = {"normal": 1.0, "slow": 0.25}
# Raft commands after which older end-of-run snapshots are stale (current or revocations change).
VERSION_CHANGES = {"tpc_decide", "verdict", "revoke"}
NOISY = {
    "chunk_stored", "chunk_served", "peer_state", "serve", "user_reply", "shadow_reply",
    "have_flush", "heartbeat", "raft_append", "pair_collected", "tpc_vote", "tpc_broadcast",
    "gateway_view", "tpc_done", "raft_committed", "tpc_round", "chunk_repair_copy",
}
SIM_JUDGES = ("rules", "sim")
LIVE_JUDGES = ("rules", "claude")


def sim_judges() -> tuple[str, ...]:
    """Judges a sim fleet can switch to. The paid Claude judge is offered only when the operator
    started the dashboard with a key (ANTHROPIC_API_KEY or ANTHROPIC_API_KEY_FILE): each judged
    version then costs two Claude calls, and nothing calls Claude until someone picks it."""
    if os.environ.get("ANTHROPIC_API_KEY") or os.environ.get("ANTHROPIC_API_KEY_FILE"):
        return (*SIM_JUDGES, "claude")
    return SIM_JUDGES


LIVE_ONLY_HINT = "live mode: use `docker compose stop <service>` / `docker compose start <service>`"
OPERATOR_HINT = ("live mode: operator commands are signed with the operator key on the CLI: "
                 "`fleetcast admin|rollback --operator-key …`")


# ------------------------------------------------------------------ helpers --
def _short(value: Any) -> str:
    if isinstance(value, str):
        if len(value) == 64 and all(c in "0123456789abcdef" for c in value):
            return value[:8]
        return value if len(value) <= 48 else value[:45] + "…"
    if isinstance(value, float):
        return f"{value:g}"
    if isinstance(value, (dict, list)):
        text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        return text if len(text) <= 48 else text[:45] + "…"
    return str(value)


def describe(event: dict[str, Any]) -> str:
    parts = [f"{key}={_short(value)}" for key, value in event.items()
             if key not in ("ts", "node", "seq", "ev", "ri") and value not in (None, "", [], {})]
    text = f"{event.get('node', '?')} {event.get('ev', '?')} " + " ".join(parts)
    return text if len(text) <= 160 else text[:157] + "…"


def run_check(events: list[dict[str, Any]], trial_group: str,
              settle_window: float | None = None) -> dict[str, Any]:
    """Checker over a copy of the events, for a cluster that is still running.

    End-of-run snapshots taken before the latest change of version (commit,
    revocation) are stale, so they are left out until the next snapshot round.
    I4 is judged only on snapshots taken ``settle_window`` seconds after the last fault.
    """
    latest_change = max(
        (e["ts"] for e in events
         if e["ev"] == "raft_commit" and e.get("cmd") in VERSION_CHANGES and not e.get("rejected")),
        default=0,
    )
    fresh = [e for e in events if e["ev"] != "state_snapshot" or e["ts"] >= latest_change]
    snapshots = sum(1 for e in fresh if e["ev"] == "state_snapshot")
    report = check(fresh, trial_group, settle_window).to_dict()
    items = []
    for name, info in report["invariants"].items():
        if not info["ok"]:
            state = "fail"
        elif info["checked"]:
            state = "pass"
        else:
            state = "idle"
        items.append({
            "id": name, "title": info["title"], "state": state, "checked": info["checked"],
            "count": info["violation_count"], "violations": info["violations"][:6],
        })
    return {"items": items, "events": len(events), "snapshots": snapshots,
            "final_current": report["final_current"]}


def idle_invariants() -> dict[str, Any]:
    return {
        "items": [{"id": n, "title": t, "state": "idle", "checked": 0, "count": 0, "violations": []}
                  for n, t in NAMES.items()],
        "events": 0, "snapshots": 0, "final_current": 0, "updated": None,
    }


def _manifest_body(signed: Any) -> dict[str, Any] | None:
    if isinstance(signed, dict) and "body" in signed:
        try:
            return json.loads(signed["body"])
        except (TypeError, ValueError):
            return None
    return signed if isinstance(signed, dict) and "chunks" in signed else None


def _kind_of(signed: Any) -> str:
    """The package kind a (signed) manifest names; ``model`` for manifests without one."""
    body = _manifest_body(signed) if signed is not None else None
    return str((body or {}).get("package_kind") or "model")


def story_topology(spec: ClusterSpec) -> dict[str, Any]:
    """The nodes of a fleet, laid out as the Demo stage shows them (``GET /api/story``)."""
    return {
        "origins": spec.origin_ids(),
        "rooms": [{"id": group, "machines": [{"id": node.id, "app": bool(node.app)} for node in members]}
                  for group, members in spec.groups.items()],
        "gateways": [node.id for node in spec.gateways],
        "validator": spec.validator.id if spec.validator else "",
        "trial": spec.trial_group,
    }


def raft_block(view: dict[str, Any], leader: str | None, term: int) -> dict[str, Any]:
    """The Raft part of a frame, from a state summary (``FleetState.summary()`` shape)."""
    infos = view.get("versions") or {}
    lifecycle = view.get("lifecycle") or {v: info.get("state") for v, info in infos.items()}
    versions = []
    for key, state in lifecycle.items():
        info = infos.get(key) or {}
        versions.append({"version": int(key), "label": info.get("label", f"v{key}"), "state": state,
                         "state_index": info.get("state_index"), "index": info.get("index"),
                         "kind": info.get("kind") or _kind_of(info.get("manifest"))})
    versions.sort(key=lambda v: -v["version"])
    tpc = view.get("tpc") or {}
    txs = [{"txid": txid, "version": tx.get("version"), "state": tx.get("state"),
            "participants": len(tx.get("participants") or []),
            "start_index": tx.get("start_index", 0), "decision_index": tx.get("decision_index", 0),
            "reason": tx.get("reason", "")}
           for txid, tx in tpc.items()]
    txs.sort(key=lambda tx: tx["start_index"])
    open_tx = next((tx for tx in txs if tx["state"] == "started"), None)
    decided = [tx for tx in txs if tx["state"] != "started"]
    deaths = view.get("deaths") or {}
    groups = view.get("groups") or {}
    return {
        "leader": leader or None,
        "term": term,
        "applied": view.get("applied_index", 0),
        "current": view.get("current", 0),
        "current_index": view.get("current_index", 0),
        "trial": view.get("trial", 0),
        "trial_index": view.get("trial_index", 0),
        "versions": versions,
        "deaths": [{"version": int(v), "index": d.get("index"), "reason": d.get("reason", ""),
                    "by": d.get("by", "")} for v, d in sorted(deaths.items(), key=lambda kv: int(kv[0]))],
        "approvals": sorted(int(v) for v in (view.get("approvals") or {})),
        "rooms": [{"room": g, "leader": info.get("leader", ""), "index": info.get("index", 0),
                   "live": len(info.get("live") or [])} for g, info in sorted(groups.items())],
        "quarantined": [{"node": n, "index": i} for n, i in sorted((view.get("quarantined") or {}).items())],
        "strikes": dict(view.get("strikes") or {}),
        "open_tx": open_tx,
        "last_tx": decided[-1] if decided else None,
        "history": list(view.get("history") or []),
    }


def _sim_view(state) -> dict[str, Any]:
    """The summary fields the frame needs, without copying signed manifests five times a second."""
    return {
        "applied_index": state.applied_index, "current": state.current,
        "current_index": state.current_index, "trial": state.trial, "trial_index": state.trial_index,
        "lifecycle": {str(v): info["state"] for v, info in state.versions.items()},
        "versions": {str(v): {"label": info["label"], "index": info["index"],
                              "state": info["state"], "state_index": info["state_index"],
                              "kind": str((state.manifests.get(v) or {}).get("package_kind") or "model")}
                     for v, info in state.versions.items()},
        "deaths": {str(v): d for v, d in state.deaths.items()},
        "approvals": {str(v): a for v, a in state.approvals.items()},
        "groups": state.groups, "quarantined": state.quarantined, "strikes": state.strikes,
        "tpc": state.tpc, "history": state.history,
    }


class DashCluster(SimCluster):
    """A SimCluster whose ``stop()`` can be held, so a finished scenario stays on screen."""

    def __init__(self, *args: Any, hold_stop: bool = False, **kwargs: Any):
        super().__init__(*args, **kwargs)
        self.hold_stop = hold_stop
        self.stopped = False

    async def stop(self) -> None:
        if not self.hold_stop:
            await self.real_stop()

    async def real_stop(self) -> None:
        if self.stopped:
            return
        self.stopped = True
        await SimCluster.stop(self)


# ------------------------------------------------------------------ backend --
class Backend:
    mode = ""

    def __init__(self) -> None:
        self.t0 = time.monotonic()
        self.epoch0 = time.time() * 1000
        self.tasks: list[asyncio.Task] = []
        self.invariants = idle_invariants()
        self.check_lock = asyncio.Lock()
        self.last_checked_count = -1
        self.scene: dict[str, Any] = {"n": None, "title": "", "status": "idle", "say": "",
                                      "head": "", "log": [], "error": "", "result": None}
        self.scene_task: asyncio.Task | None = None
        self.uploads = Uploads(sim=self.mode == "sim")
        self.trace = SceneTrace()  # the running or last scene, for the Demo trace (GET /api/trace)
        self.pace = "normal"
        self._reset_metrics()

    # --------------------------------------------------------- metrics --
    def _reset_metrics(self) -> None:
        self.origin_bytes = 0
        self.p2p_bytes = 0
        self.upload_bytes = 0
        self.origin_by_hash: dict[str, int] = defaultdict(int)
        self.series: deque[list[float]] = deque(maxlen=240)
        self.strip: deque[dict[str, Any]] = deque(maxlen=40)
        self.strip_all: deque[dict[str, Any]] = deque(maxlen=40)
        # Chunk transfers for the map animation. ``seq`` keeps counting across resets, so a
        # client that remembers the last seq it drew never replays or skips a transfer.
        self.flows: deque[dict[str, Any]] = deque(maxlen=400)
        self.flow_seq = getattr(self, "flow_seq", 0)
        self.raft_seen: set[int] = set()
        self.manifests: dict[int, dict[str, Any]] = {}
        self.chunk_version: dict[str, int] = {}  # chunk -> the version that introduced it
        self.last_progress: dict[str, dict[str, Any]] = {}
        self.last_log: dict[str, float] = {}
        self.series_t0 = self.now()
        self.last_checked_count = -1
        self.invariants = idle_invariants()

    def now(self) -> float:
        return round(time.monotonic() - self.t0, 2)

    def cross_room_bytes(self) -> int | None:
        """Chunk bytes between two rooms' sites; None where it cannot be measured."""
        return None

    def on_event(self, event: dict[str, Any]) -> None:
        ev = event.get("ev")
        node = event.get("node", "?")
        self.last_log[node] = event.get("ts", 0)
        self.trace.on_event(event)  # no-op unless a scene is running
        if ev == "chunk_stored" and event.get("ok", True):
            size = int(event.get("bytes", 0))
            source = event.get("source")
            if source == ORIGIN:
                self.origin_bytes += size
                self.origin_by_hash[event.get("hash", "")] += size
            elif source == "publisher":
                self.upload_bytes += size  # the release upload into the origin (W = 2)
            else:
                self.p2p_bytes += size
            kind = {ORIGIN: "origin", "publisher": "upload", PUSH: "push"}.get(source, "peer")
            self.flow_seq += 1
            self.flows.append({"seq": self.flow_seq, "t": self.now(), "src": source, "dst": node,
                               "bytes": size, "kind": kind,
                               "version": self.version_of(event.get("hash", ""))})
        elif ev == "peer_state":
            self.last_progress[node] = event
        line = {"t": round((event.get("ts", self.epoch0) - self.epoch0) / 1000, 2),
                "node": node, "ev": ev, "text": describe(event)}
        self.strip_all.appendleft(line)
        if ev in NOISY:
            return
        if ev == "leader_follow" and not event.get("previous"):
            return  # first assignment after start: the rooms panel shows it
        if ev == "raft_commit":
            index = event.get("index", -1)
            if index in self.raft_seen:
                return  # one line per Raft index, not one per origin node
            self.raft_seen.add(index)
        self.strip.appendleft(line)

    def sample(self) -> None:
        cross = self.cross_room_bytes() or 0
        self.series.append([round(self.now() - self.series_t0, 2), round(self.origin_bytes / MIB, 3),
                            round(self.p2p_bytes / MIB, 3), round(cross / MIB, 3)])

    def version_of(self, digest: str) -> int | None:
        """The version that introduced a chunk (None until its manifest is known)."""
        if digest not in self.chunk_version and self.manifests:
            for version in sorted(self.manifests):
                for chunk in self.manifests[version].get("chunks", []):
                    self.chunk_version.setdefault(chunk, version)
        return self.chunk_version.get(digest)

    def copies(self) -> list[dict[str, Any]]:
        first: dict[str, int] = {}
        out = []
        for version in sorted(self.manifests):
            manifest = self.manifests[version]
            new = [h for h in dict.fromkeys(manifest.get("chunks", [])) if h not in first]
            for digest in new:
                first[digest] = version
            new_bytes = sum(int(manifest.get("sizes", {}).get(h, 0)) for h in new)
            sent = sum(self.origin_by_hash.get(h, 0) for h in new)
            out.append({
                "version": version, "label": manifest.get("label", f"v{version}"),
                "new_chunks": len(new), "new_bytes": new_bytes, "origin_bytes": sent,
                "copies": round(sent / new_bytes, 2) if new_bytes else 0.0,
            })
        return out

    def package_bytes(self) -> int:
        """Size of the newest package: the unit for "how many file-sizes were sent"."""
        if not self.manifests:
            return 0
        return int(self.manifests[max(self.manifests)].get("total_bytes", 0))

    def bandwidth(self) -> dict[str, Any]:
        size = self.package_bytes()
        cross = self.cross_room_bytes()

        def files(n: int | None) -> float | None:
            return round(n / size, 2) if n is not None and size else None

        return {
            "series": list(self.series)[-120:],
            "origin_mb": round(self.origin_bytes / MIB, 2),
            "p2p_mb": round(self.p2p_bytes / MIB, 2),
            "cross_room_mb": round(cross / MIB, 2) if cross is not None else None,
            "upload_mb": round(self.upload_bytes / MIB, 2),
            "package_mb": round(size / MIB, 2),
            "origin_files": files(self.origin_bytes),
            "p2p_files": files(self.p2p_bytes),
            "cross_room_files": files(cross),
            "copies": self.copies(),
        }

    # -------------------------------------------------------- invariants --
    def events_for_check(self) -> list[dict[str, Any]]:
        raise NotImplementedError

    def trial_group(self) -> str:
        raise NotImplementedError

    def settle_window(self) -> float | None:
        return None

    async def run_check_now(self, force: bool = True) -> None:
        async with self.check_lock:
            events = self.events_for_check()
            if not force and len(events) == self.last_checked_count:
                return
            self.last_checked_count = len(events)
            loop = asyncio.get_running_loop()
            result = await loop.run_in_executor(None, run_check, events, self.trial_group(),
                                                self.settle_window())
            result["updated"] = self.now()
            result["settle_window"] = self.settle_window()
            self.invariants = result

    async def _check_loop(self) -> None:
        while True:
            await asyncio.sleep(CHECK_INTERVAL)
            with suppress(Exception):
                await self.run_check_now(force=False)

    async def _sample_loop(self) -> None:
        while True:
            self.sample()
            await asyncio.sleep(SAMPLE_INTERVAL)

    # ------------------------------------------------------------ scenes --
    async def start_scene(self, n: int, options: dict[str, Any]) -> dict[str, Any]:
        raise HTTPException(400, "scenes run in sim mode only")

    # ------------------------------------------------------------- frame --
    def scale_note(self, spec: ClusterSpec) -> dict[str, Any]:
        machines = len(spec.peers())
        size = self.package_bytes()
        return {"machines": machines, "rooms": len(spec.groups), "chunk_kb": spec.chunk_size // 1024,
                "package_mb": round(size / MIB, 2)}

    def common(self) -> dict[str, Any]:
        return {
            "mode": self.mode,
            "t": self.now(),
            "bandwidth": self.bandwidth(),
            "invariants": self.invariants,
            "events": list(self.strip),
            "events_all": list(self.strip_all),
            "flows": list(self.flows)[-200:],
            "scene": self.scene,
            "trace": self.trace.head(),
            "scenes": {str(n): title for n, (title, _) in SCENES.items()},
            "bug_names": list(BUG_NAMES),
            "bug_labels": {name: BUG_LABELS.get(name, name) for name in BUG_NAMES},
            "bug_default": DEFAULT_BUG,
            "upload": self.uploads.frame(),
        }

    async def start(self) -> None:
        self.tasks += [asyncio.create_task(self._sample_loop()),
                       asyncio.create_task(self._check_loop())]

    async def stop(self) -> None:
        if self.scene_task and not self.scene_task.done():
            self.scene_task.cancel()
            with suppress(BaseException):
                await self.scene_task
        for task in self.tasks:
            task.cancel()
        for task in self.tasks:
            with suppress(BaseException):
                await task
        self.tasks.clear()


class SimBackend(Backend):
    mode = "sim"

    def __init__(self, weights: int = 4 * MIB, peer_rate: float = 2 * MIB,
                 origin_rate: float = 1.5 * MIB):
        super().__init__()
        self.weights = weights
        self.peer_rate = peer_rate
        self.origin_rate = origin_rate
        self.judge_kind = "sim"
        self.generation = 0
        self.cluster: DashCluster = self.make_cluster(self.default_spec())
        self.adopt(self.cluster)

    def default_spec(self) -> ClusterSpec:
        return demo_spec(timing="fast", chunk_size=64 * 1024, peer_rate=self.peer_rate,
                         origin_rate=self.origin_rate)

    def make_cluster(self, spec: ClusterSpec | None = None, bugs: Bugs = Bugs(),
                     judge: Any = None, hold_stop: bool = False, **kwargs: Any) -> DashCluster:
        return DashCluster(spec, bugs=bugs, judge=judge, hold_stop=hold_stop, **kwargs)

    def adopt(self, cluster: DashCluster) -> None:
        """Show this cluster from now on (events, bandwidth, invariants start over)."""
        self.generation += 1
        generation = self.generation
        self.cluster = cluster
        self._reset_metrics()
        self.trace.new_fleet(story_topology(cluster.spec))
        if getattr(self, "uploads", None) is not None:
            self.uploads.last = None  # its version number belonged to the previous fleet

        def forward(event: dict[str, Any]) -> None:
            if generation == self.generation:
                self.on_event(event)

        cluster.sink.subscribers.append(forward)

    @contextmanager
    def capture_clusters(self):
        """Clusters that a scenario in ``fleetcast.scenarios`` builds become the shown one."""
        original = scenarios.SimCluster

        def factory(spec: ClusterSpec | None = None, bugs: Bugs = Bugs(), judge: Any = None,
                    **kwargs: Any) -> DashCluster:
            cluster = self.make_cluster(spec, bugs=bugs, judge=judge, hold_stop=True, **kwargs)
            self.adopt(cluster)
            return cluster

        scenarios.SimCluster = factory
        try:
            yield
        finally:
            scenarios.SimCluster = original

    def cross_room_bytes(self) -> int | None:
        return int(getattr(self.cluster.net, "cross_room_data_bytes", 0))

    def settle_window(self) -> float | None:
        return self.cluster.spec.timing_profile().settle_window

    def rates(self, on: bool) -> None:
        # Scenes turn rate limits off to fast-forward their set-up: the story folds that into one beat.
        self.trace.mark("ff_end" if on else "ff_start")
        net = self.cluster.net
        for node in self.cluster.spec.peers():
            net.set_rate(node.id, self.peer_rate if on else 0.0)
        for node in self.cluster.spec.origins:
            net.set_rate(node.id, self.origin_rate if on else 0.0)

    def baseline_rate(self, node_id: str) -> float:
        if node_id in self.cluster.spec.origin_ids():
            return self.origin_rate
        return self.peer_rate if self.cluster.spec.group_of(node_id) else 0.0

    def set_pace(self, pace: str) -> None:
        """Scale the machines' upload rate for a scene (``PACES``) or set it back to normal.

        Only the machines' links slow down. The origin link stays at its rate because it also
        carries the state replies the gateways poll for (> 16 KB, so rate-limited in the
        simulator): 4x slower, those polls alone fill the origin's queue and the gateways never
        see the new version. Fleets a scene builds meanwhile get the same rate (``default_spec``
        and ``rates`` read it); a machine's rate set by hand (a "slow" fault) is left alone.
        """
        base = getattr(self, "pace_base", None) or self.peer_rate
        self.pace_base = base
        old = self.peer_rate
        self.peer_rate = base * PACES[pace]
        self.pace = pace
        spec, net = self.cluster.spec, self.cluster.net
        for node in spec.peers():
            limiter = net.limiters.get(node.id)
            if limiter is not None and limiter.rate == old:
                limiter.rate = self.peer_rate
        if spec.peer_rate == old:  # a restarted machine installs the spec's rate
            spec.peer_rate = self.peer_rate

    def trace_version(self, digest: str) -> int | None:
        """``version_of`` that also reads a manifest Raft has just committed (no frame needed)."""
        version = self.version_of(digest)
        if version is None and self.cluster.origins:
            state = self.cluster.state()
            if any(v not in self.manifests for v in state.manifests):
                for v, manifest in state.manifests.items():
                    self.manifests.setdefault(v, manifest)
                version = self.version_of(digest)
        return version

    def trace_lane(self, node: str) -> str:
        """Trace lane of a node: "origin", "room:<group>", "gateway", "judge" or "fleet"."""
        spec = self.cluster.spec
        if node in spec.origin_ids():
            return "origin"
        group = spec.group_of(node)
        if group:
            return f"room:{group}"
        if any(g.id == node for g in spec.gateways):
            return "gateway"
        return "judge" if spec.validator is not None and node == spec.validator.id else "fleet"

    def _apply_judge(self, cluster: DashCluster) -> None:
        if cluster.validator is not None and self.judge_kind != cluster.judge.kind:
            cluster.validator.use_judge(self.judge_kind)

    async def start(self) -> None:
        await self.cluster.start()
        self.rates(True)
        await super().start()

    async def shutdown(self) -> None:
        await self.cluster.real_stop()

    async def reset(self, bugs: Bugs = Bugs()) -> DashCluster:
        await self.shutdown()
        cluster = self.make_cluster(self.default_spec(), bugs=bugs)
        self.adopt(cluster)
        await cluster.start()
        self.rates(True)
        self._apply_judge(cluster)
        return cluster

    async def stop(self) -> None:
        await super().stop()
        await self.shutdown()

    # -------------------------------------------------------- invariants --
    def events_for_check(self) -> list[dict[str, Any]]:
        return list(self.cluster.sink.events)

    def trial_group(self) -> str:
        return self.cluster.spec.trial_group

    # ------------------------------------------------------------ scenes --
    async def start_scene(self, n: int, options: dict[str, Any]) -> dict[str, Any]:
        if n not in SCENES:
            raise HTTPException(404, f"no scene {n}")
        if self.scene_task and not self.scene_task.done():
            raise HTTPException(409, f"scene {self.scene['n']} is still running")
        title, scene = SCENES[n]
        pace = options.get("pace") or "normal"
        if not isinstance(pace, str) or pace not in PACES:
            raise HTTPException(400, f"unknown pace {pace!r}; use one of {', '.join(PACES)}")
        options = {k: v for k, v in options.items() if k in ("bug",) and v}
        if "bug" in options and options["bug"] not in BUG_NAMES:
            raise HTTPException(400, f"unknown bug {options['bug']!r}")
        self.scene = {"n": n, "title": title, "status": "running", "say": "", "head": "", "log": [],
                      "error": "", "result": None, "started": self.now(), "options": options}
        record = self.scene
        record["pace"] = pace
        self.trace.start(n, title, pace, now=self.now, version_of=self.trace_version,
                         lane_of=self.trace_lane, topology=story_topology(self.cluster.spec),
                         snapshot=snapshot_from_frame(self.frame()))
        self.set_pace(pace)

        def say(text: str, head: str | None = None) -> None:
            """Narrate a step: ``text`` is the detail, ``head`` a short headline (optional)."""
            record["say"] = text
            record["head"] = head or ""
            record["log"].append({"t": self.now(), "text": text, "head": head or ""})
            self.trace.step(record["log"][-1])  # every step (the log keeps the last 14)
            del record["log"][:-14]

        async def run() -> None:
            try:
                record["result"] = await scene(self, say, **options)
                record["status"] = "done"
            except asyncio.CancelledError:
                record["status"] = "cancelled"
                raise
            except Exception as exc:  # noqa: BLE001 - shown in the banner
                record["status"] = "failed"
                record["error"] = f"{type(exc).__name__}: {exc}"
            finally:
                record["ended"] = self.now()
                self.trace.stop(record["status"])
                self.set_pace("normal")  # also after a failure or a cancel
                if record["status"] != "cancelled":
                    with suppress(Exception):
                        await self.run_check_now()

        self.scene_task = asyncio.create_task(run())
        return {"ok": True, "scene": n, "title": title}

    async def cancel_scene(self) -> None:
        if self.scene_task and not self.scene_task.done():
            self.scene_task.cancel()
            with suppress(BaseException):
                await self.scene_task

    # ----------------------------------------------------------- actions --
    def _room_leader(self, room: str) -> str:
        cluster = self.cluster
        state = cluster.state() if cluster.origins else None
        leader = ((state.groups if state is not None else {}).get(room) or {}).get("leader", "")
        if not leader:
            raise HTTPException(409, f"room {room} has no leader in Raft")
        return leader

    async def action(self, name: str, body: dict[str, Any]) -> dict[str, Any]:
        cluster = self.cluster
        spec = cluster.spec
        node = body.get("node") or ""
        detail: dict[str, Any] = {}
        if name == "kill":
            if not cluster.alive(node) or node == (spec.validator and spec.validator.id):
                raise HTTPException(409, f"{node} is not a running machine")
            await cluster.kill(node)
        elif name == "restart":
            if cluster.alive(node):
                raise HTTPException(409, f"{node} is already running")
            known = {n.id for n in spec.origins} | {p.id for p in spec.peers()}
            known |= {g.id for g in spec.gateways}
            if node not in known:
                raise HTTPException(404, f"unknown node {node}")
            await cluster.restart(node)
        elif name == "split":
            room = body.get("room") or spec.trial_group
            members = [m.id for m in spec.groups.get(room, [])]
            if not members:
                raise HTTPException(404, f"no room {room}")
            side = members[: len(members) // 2]
            cluster.split_group(room, side)  # pairs in the in-code block table
            detail = {"room": room, "side": side, "others": members[len(side):]}
        elif name == "heal":
            cluster.heal()
        elif name == "slow":
            if not node:
                raise HTTPException(400, "pick a node")
            on = bool(body.get("on", True))
            if on:
                cluster.net.set_rate(node, float(body.get("rate", 256 * 1024)))
                cluster.net.set_delay(node, float(body.get("delay", 0.05)))
            else:
                cluster.net.set_rate(node, self.baseline_rate(node))
                cluster.net.set_delay(node, 0.0)
            cluster.hlog.emit("slow", target=node, on=on)
        elif name == "stall":
            if node not in cluster.peers:
                raise HTTPException(409, f"{node} is not a running room machine")
            stall(cluster, node, bool(body.get("on", True)))
        elif name == "block_judge":
            blocked = bool(body.get("blocked", True))
            if cluster.validator is not None:
                cluster.validator.block_judge(blocked)
            else:
                cluster.block_judge(blocked)
            detail = {"blocked": blocked}
        elif name == "judge":
            kind = body.get("kind") or ""
            if kind not in sim_judges():
                raise HTTPException(400, f"sim mode switches between {', '.join(sim_judges())}; start the "
                                         "dashboard with ANTHROPIC_API_KEY_FILE to offer the Claude judge")
            if cluster.validator is None:
                raise HTTPException(409, "no validator running")
            self.judge_kind = kind
            detail = {"judge": cluster.validator.use_judge(kind)}
        elif name == "corrupt":
            target = node or self._room_leader(body.get("room") or "A")
            cluster.net.corrupt_next[target] += 1
            cluster.hlog.emit("fault_set", target=target, corrupt_next=True)
            node = target
        elif name == "kill_raft_leader":
            leader = cluster.leader()
            if leader is None:
                raise HTTPException(409, "no Raft leader right now")
            node = leader.id
            await cluster.kill(node)
        elif name in ("rollback", "revoke"):
            detail = await self._operator(name, body)
        elif name == "check":
            await cluster.snapshot_all()
            await self.run_check_now()
        else:
            raise HTTPException(404, f"unknown action {name}")
        return {"ok": True, "action": name, "node": node, **detail}

    async def _operator(self, name: str, body: dict[str, Any]) -> dict[str, Any]:
        """Operator commands, signed with the operator key like the CLI does."""
        cluster = self.cluster
        if cluster.leader() is None:
            raise HTTPException(409, "no Raft leader right now")
        state = cluster.state()
        try:
            if name == "rollback":
                earlier = [v for v in state.history if v != state.current and v not in state.deaths]
                target = int(body.get("to") or (earlier[-1] if earlier else 0))
                if not target:
                    raise HTTPException(409, "no earlier version to roll back to")
                result = await cluster.rollback(target)
                return {"to": target, "version": result.version, "raft_index": result.raft_index}
            version = int(body.get("version") or state.in_flight())
            if not version:
                raise HTTPException(409, "no version in flight to revoke")
            await cluster.revoke(version, str(body.get("reason") or "operator (dashboard)"))
            return {"version": version}
        except (RuntimeError, NetError, RemoteError, OriginUnavailable, ValueError) as exc:
            raise HTTPException(409, str(exc)) from exc

    async def ask(self, question: str) -> list[dict[str, Any]]:
        cluster = self.cluster
        gateway = next(iter(sorted(cluster.gateways)), None)

        async def one(room: str) -> dict[str, Any]:
            if gateway is None:
                return {"room": room, "error": "no gateway running"}
            try:
                reply = await cluster.ask(question, group=room, gateway=gateway, session="dashboard")
            except (NetError, RemoteError) as exc:
                return {"room": room, "gateway": gateway, "error": str(exc)}
            return {"room": room, "gateway": gateway, "version": reply.version,
                    "answer": reply.answer, "served_by": reply.served_by, "raft_index": reply.raft_index}

        return list(await asyncio.gather(*(one(room) for room in cluster.spec.groups)))

    # ------------------------------------------------------------- frame --
    def frame(self) -> dict[str, Any]:
        cluster = self.cluster
        spec = cluster.spec
        net = cluster.net
        leader = cluster.leader()
        frame = self.common()
        frame["bugs"] = [name for name in BUG_NAMES if name in cluster.bugs]
        frame["trial_group"] = spec.trial_group

        origins = []
        for node in spec.origins:
            origin = cluster.origins.get(node.id)
            alive = origin is not None and cluster.alive(node.id)
            storage = cluster.origin_disks[node.id][0]
            origins.append({
                "id": node.id, "alive": alive,
                "role": origin.raft.role if alive else "down",
                "term": origin.raft.term if alive else storage.term,
                "leader": bool(leader is not None and leader.id == node.id),
                "commit": origin.raft.commit_index if alive else 0,
            })
        frame["origins"] = origins

        state = None
        if leader is not None:
            state = leader.state
        else:
            alive_origins = [o for o in cluster.origins.values() if cluster.alive(o.id)]
            if alive_origins:
                state = max(alive_origins, key=lambda o: o.state.applied_index).state
        if state is not None:
            for version, manifest in state.manifests.items():
                self.manifests.setdefault(version, manifest)
            frame["raft"] = raft_block(_sim_view(state), leader.id if leader else None,
                                       leader.raft.term if leader else 0)
        else:
            frame["raft"] = raft_block({}, None, 0)
        quarantined = set(state.quarantined) if state is not None else set()

        blocked_nodes = {n for pair in net.blocked for n in pair}
        peers = []
        for node in spec.peers():
            peer = cluster.peers.get(node.id)
            alive = peer is not None and cluster.alive(node.id)
            limiter = net.limiters.get(node.id)
            item: dict[str, Any] = {
                "id": node.id, "group": node.group, "app": bool(node.app), "alive": alive,
                "cut": bool(net.partition.get(node.id)) or node.id in blocked_nodes,
                "slow": net.delay.get(node.id, 0.0) > 0
                or (limiter is not None and limiter.rate not in (0.0, self.peer_rate)),
                "stalled": alive and "_schedule" in vars(peer),
                "quarantined": node.id in quarantined,
            }
            if alive:
                item.update(
                    active=peer.active, active_index=peer.active_index,
                    assign_index=peer.assign_index, leader=peer.leader,
                    dead=sorted(peer.dead), progress=peer.progress(),
                    loaded=sorted(peer.app.loaded()) if peer.app else [],
                )
            else:
                data = cluster.peer_disks[node.id][1].data
                item.update(active=data.get("active", 0), active_index=data.get("active_index", 0),
                            assign_index=data.get("assign_index", 0), leader=None,
                            dead=sorted(data.get("dead", [])), progress={}, loaded=[])
            peers.append(item)
        frame["peers"] = peers

        gateways = []
        for node in spec.gateways:
            gateway = cluster.gateways.get(node.id)
            alive = gateway is not None and cluster.alive(node.id)
            if alive:
                gateways.append({"id": node.id, "alive": True, "current": gateway.current,
                                 "current_index": gateway.current_index, "trial": gateway.trial,
                                 "ready": len(gateway.ready_hosts(gateway.current)) if gateway.current else 0,
                                 "delivered": gateway.delivered, "mirrored": gateway.mirrored})
            else:
                gateways.append({"id": node.id, "alive": False})
        frame["gateways"] = gateways

        validator = cluster.validator
        if validator is not None and spec.validator is not None:
            status = validator.status()
            status.update(id=spec.validator.id, alive=cluster.alive(spec.validator.id),
                          kinds=list(sim_judges()))
            frame["validator"] = status
        else:
            frame["validator"] = {"id": "validator", "alive": False, "kinds": list(sim_judges())}
        frame["scale"] = self.scale_note(spec)
        return frame


class LiveBackend(Backend):
    mode = "live"

    def __init__(self, spec_path: str, logs: str = "logs"):
        super().__init__()
        self.spec = ClusterSpec.load(spec_path)
        self.logs = Path(logs)
        self.net = None
        self.events: list[dict[str, Any]] = []
        self.offsets: dict[Path, int] = {}
        self.partial: dict[Path, str] = {}
        self.origin_replies: dict[str, Any] = {}
        self.peer_replies: dict[str, Any] = {}
        self.validator_status: dict[str, Any] = {}
        self.view: dict[str, Any] = {}
        self.view_reply: Any = None
        self.cut: set[str] = set()  # machines this dashboard put blocks on
        self.cookie = 0  # the dashboard's own session cookie (highest Raft index seen)

    async def start(self) -> None:
        from fleetcast.net.grpc_net import GrpcNetwork

        self.net = GrpcNetwork(self.spec.addr_map())
        self.tasks += [asyncio.create_task(self._poll_loop()),
                       asyncio.create_task(self._tail_loop())]
        await super().start()

    async def stop(self) -> None:
        await super().stop()
        if self.net is not None:
            with suppress(Exception):
                await self.net.close()

    def settle_window(self) -> float | None:
        return self.spec.timing_profile().settle_window

    async def _call(self, dst: str, method: str, request: Any, timeout: float = 1.0) -> Any:
        try:
            return await self.net.call("_dash", dst, method, request, timeout)
        except (NetError, RemoteError):
            return None
        except Exception:  # noqa: BLE001 - a bad address must not stop the poller
            return None

    async def poll_once(self) -> None:
        origin_ids = self.spec.origin_ids()
        replies = await asyncio.gather(*(
            self._call(o, "Origin/GetState", pb.StateRequest(requester="_dash")) for o in origin_ids))
        self.origin_replies = dict(zip(origin_ids, replies))
        live = [r for r in replies if r is not None]
        if live:
            best = max(live, key=lambda r: (bool(r.leader), r.applied_index))
            self.view_reply = best
            try:
                self.view = json.loads(best.state_json) if best.state_json else {}
            except ValueError:
                self.view = {}
            for version, info in (self.view.get("versions") or {}).items():
                body = _manifest_body(info.get("manifest"))
                if body is not None:
                    self.manifests.setdefault(int(version), body)
                cached = self.manifests.get(int(version)) or body or {}
                info["kind"] = str(cached.get("package_kind") or "model")
        peer_ids = [p.id for p in self.spec.peers()]
        statuses = await asyncio.gather(*(self._call(p, "Peer/Status", pb.Empty()) for p in peer_ids))
        self.peer_replies = dict(zip(peer_ids, statuses))
        if self.spec.validator:
            reply = await self._call(self.spec.validator.id, "Validator/Status", pb.Empty())
            if reply is not None:
                try:
                    self.validator_status = json.loads(reply.status_json)
                    self.validator_status["alive"] = True
                except ValueError:
                    self.validator_status = {"alive": True}
            else:
                self.validator_status = {**self.validator_status, "alive": False}

    async def _poll_loop(self) -> None:
        while True:
            with suppress(Exception):
                await self.poll_once()
            await asyncio.sleep(0.5)

    def tail_once(self) -> int:
        added = 0
        if not self.logs.is_dir():
            return 0
        for path in sorted(self.logs.glob("*.jsonl")):
            start = self.offsets.get(path, 0)
            try:
                size = path.stat().st_size
            except OSError:
                continue
            if size < start:
                start = 0  # truncated or replaced
            if size == start:
                continue
            with path.open("rb") as handle:
                handle.seek(start)
                chunk = handle.read()
            self.offsets[path] = start + len(chunk)
            text = self.partial.pop(path, "") + chunk.decode("utf-8", errors="replace")
            lines = text.split("\n")
            if not text.endswith("\n"):
                self.partial[path] = lines.pop()
            for line in lines:
                line = line.strip()
                if not line:
                    continue
                try:
                    event = json.loads(line)
                except ValueError:
                    continue
                self.events.append(event)
                self.on_event(event)
                added += 1
        return added

    async def _tail_loop(self) -> None:
        while True:
            with suppress(Exception):
                self.tail_once()
            await asyncio.sleep(0.5)

    def events_for_check(self) -> list[dict[str, Any]]:
        return list(self.events)

    def trial_group(self) -> str:
        return self.spec.trial_group

    async def _fault(self, node: str, **fields: Any) -> None:
        fields.setdefault("delay_s", -1)  # -1 keeps the node's delay as it is
        try:
            await self.net.call("_dash", node, "Control/SetFault", pb.FaultRequest(**fields), 3.0)
        except (NetError, RemoteError) as exc:
            raise HTTPException(502, f"{node}: {exc}") from exc

    async def action(self, name: str, body: dict[str, Any]) -> dict[str, Any]:
        node = body.get("node") or ""
        detail: dict[str, Any] = {}
        if name in ("kill", "restart", "kill_raft_leader", "stall"):
            raise HTTPException(400, LIVE_ONLY_HINT)
        if name in ("rollback", "revoke"):
            raise HTTPException(400, OPERATOR_HINT)
        if name == "check":
            await self.run_check_now()
            return {"ok": True, "action": name}
        if name == "slow":
            if not node:
                raise HTTPException(400, "pick a node")
            if body.get("on", True):
                await self._fault(node, delay_s=float(body.get("delay", 0.05)),
                                  rate_bps=float(body.get("rate", 256 * 1024)))
            else:
                await self._fault(node, delay_s=0.0, rate_bps=-1)
        elif name == "corrupt":
            if not node:
                room = body.get("room") or "A"
                node = ((self.view.get("groups") or {}).get(room) or {}).get("leader", "")
                if not node:
                    raise HTTPException(409, f"room {room} has no leader in Raft")
            await self._fault(node, corrupt_next=True)
        elif name in ("block_judge", "judge"):
            if not self.spec.validator:
                raise HTTPException(409, "no validator in the spec")
            node = self.spec.validator.id
            if name == "judge":
                kind = body.get("kind") or ""
                if kind not in LIVE_JUDGES:
                    raise HTTPException(400, f"live mode switches between {', '.join(LIVE_JUDGES)}")
                await self._fault(node, judge=kind)
                detail = {"judge": kind}
            else:
                blocked = bool(body.get("blocked", True))
                await self._fault(node, judge_blocked=1 if blocked else -1)
                detail = {"blocked": blocked}
        elif name == "split":
            room = body.get("room") or self.spec.trial_group
            members = [m.id for m in self.spec.groups.get(room, [])]
            if not members:
                raise HTTPException(404, f"no room {room}")
            side, others = members[: len(members) // 2], members[len(members) // 2:]
            # Both ends drop the link (each node checks its own block table in code).
            for a in side:
                await self._fault(a, block=others)
            for b in others:
                await self._fault(b, block=side)
            self.cut.update(members)
            detail = {"room": room, "side": side, "others": others}
        elif name == "heal":
            targets = sorted(self.cut) or [p.id for p in self.spec.peers()]
            failed = []
            for target in targets:
                try:
                    await self._fault(target, unblock_all=True)
                except HTTPException:
                    failed.append(target)
            self.cut.intersection_update(failed)
            detail = {"healed": len(targets) - len(failed), "unreachable": failed}
        else:
            raise HTTPException(404, f"unknown action {name}")
        return {"ok": True, "action": name, "node": node, **detail}

    async def ask(self, question: str) -> list[dict[str, Any]]:
        gateway = self.spec.gateways[0].id if self.spec.gateways else None

        async def one(room: str) -> dict[str, Any]:
            if gateway is None:
                return {"room": room, "error": "no gateway in the spec"}
            try:
                reply = await self.net.call(
                    "_dash", gateway, "Gateway/Ask",
                    pb.AskRequest(question=question, group=room, session="dashboard",
                                  min_index=self.cookie), 10)
            except (NetError, RemoteError) as exc:
                return {"room": room, "gateway": gateway, "error": str(exc)}
            self.cookie = max(self.cookie, reply.raft_index)
            return {"room": room, "gateway": gateway, "version": reply.version,
                    "answer": reply.answer, "served_by": reply.served_by, "raft_index": reply.raft_index}

        return list(await asyncio.gather(*(one(room) for room in self.spec.groups)))

    async def reset(self, bugs: Bugs = Bugs()) -> None:
        raise HTTPException(400, "reset is a sim-mode action; " + LIVE_ONLY_HINT)

    def frame(self) -> dict[str, Any]:
        frame = self.common()
        frame["bugs"] = []
        frame["trial_group"] = self.spec.trial_group
        view = self.view
        leader_id = self.view_reply.leader if self.view_reply is not None else ""
        origins = []
        for node in self.spec.origins:
            reply = self.origin_replies.get(node.id)
            origins.append({
                "id": node.id, "alive": reply is not None,
                "role": ("leader" if reply.leader == node.id else "follower") if reply else "down",
                "term": reply.term if reply else 0,
                "leader": reply is not None and reply.leader == node.id,
                "commit": reply.applied_index if reply else 0,
            })
        frame["origins"] = origins
        frame["raft"] = raft_block(view, leader_id,
                                   self.view_reply.term if self.view_reply is not None else 0)
        quarantined = set(view.get("quarantined") or {})
        peers = []
        for node in self.spec.peers():
            status = self.peer_replies.get(node.id)
            last = self.last_progress.get(node.id, {})
            item: dict[str, Any] = {"id": node.id, "group": node.group, "app": bool(node.app),
                                    "alive": status is not None, "cut": node.id in self.cut,
                                    "slow": False, "stalled": False,
                                    "quarantined": node.id in quarantined}
            if status is not None:
                item.update(active=status.active_version, active_index=0,
                            assign_index=status.assign_index, leader=status.group_leader or None,
                            dead=list(status.dead), loaded=list(status.loaded),
                            progress=last.get("progress", {}))
            else:
                item.update(active=last.get("active", 0), active_index=0,
                            assign_index=last.get("assign_index", 0), leader=None,
                            dead=[], loaded=[], progress={})
            peers.append(item)
        frame["peers"] = peers
        now_ms = time.time() * 1000
        frame["gateways"] = [
            {"id": g.id, "alive": None,
             "last_log_s": round((now_ms - self.last_log[g.id]) / 1000, 1) if g.id in self.last_log else None}
            for g in self.spec.gateways
        ]
        frame["validator"] = {"id": self.spec.validator.id if self.spec.validator else "validator",
                              **self.validator_status, "kinds": list(LIVE_JUDGES)}
        frame["scale"] = self.scale_note(self.spec)
        return frame


# ---------------------------------------------------------------------- app --
def _json(data: Any) -> str:
    return json.dumps(data, ensure_ascii=False, default=lambda o: sorted(o) if isinstance(o, set) else str(o))


def create_app(mode: str = "sim", spec_path: str | None = None, logs: str = "logs") -> FastAPI:
    if mode not in ("sim", "live"):
        raise ValueError("mode must be 'sim' or 'live'")
    if mode == "live" and not spec_path:
        raise ValueError("live mode needs a cluster spec (--spec)")

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        backend: Backend = SimBackend() if mode == "sim" else LiveBackend(spec_path, logs)
        await backend.start()
        app.state.backend = backend
        try:
            yield
        finally:
            await backend.stop()

    app = FastAPI(title="FleetCast dashboard", lifespan=lifespan)

    def backend_of() -> Any:
        return app.state.backend

    @app.get("/")
    async def index() -> FileResponse:
        return FileResponse(STATIC / "index.html", media_type="text/html; charset=utf-8")

    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.middleware("http")
    async def revalidate_static(request: Request, call_next):
        # Browsers cache ES modules heuristically and then show an old screen after an update;
        # "no-cache" makes them revalidate (ETag, usually a cheap 304) on every load.
        response = await call_next(request)
        if request.url.path == "/" or request.url.path.startswith("/static/"):
            response.headers["Cache-Control"] = "no-cache"
        return response

    @app.get("/api/state")
    async def state() -> Response:
        return Response(_json(backend_of().frame()), media_type="application/json")

    @app.get("/api/trace")
    async def trace(since: int = 0) -> Response:
        """The running or last scene's trace: records with seq > since, plus every span."""
        return Response(_json(backend_of().trace.page(since)), media_type="application/json")

    @app.get("/api/story")
    async def story() -> Response:
        """The running or last scene as numbered beats: messages, card states, a timeline per node."""
        return Response(_json(backend_of().trace.story_page()), media_type="application/json")

    @app.post("/api/scene/{n}")
    async def scene(n: int, body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
        return await backend_of().start_scene(n, body or {})

    @app.post("/api/action/{name}")
    async def action(name: str, body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
        return await backend_of().action(name, body or {})

    @app.post("/api/ask")
    async def ask(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        question = str(body.get("question", "")).strip()
        if not question:
            raise HTTPException(400, "empty question")
        return {"question": question, "replies": await backend_of().ask(question)}

    @app.get("/api/upload")
    async def upload_status() -> dict[str, Any]:
        return backend_of().uploads.status()

    @app.put("/api/upload/files/{name}")
    async def upload_file(name: str, request: Request) -> dict[str, Any]:
        """Stage one file: the raw request body is its content (no multipart)."""
        return await backend_of().uploads.put(name, request)

    @app.delete("/api/upload")
    async def upload_clear() -> dict[str, Any]:
        return backend_of().uploads.clear()

    @app.post("/api/upload/publish")
    async def upload_publish(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
        """Build a package from the staged files and publish it as the next version (sim)."""
        backend = backend_of()
        return await backend.uploads.publish(backend, body or {})

    @app.post("/api/reset")
    async def reset(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
        backend = backend_of()
        if not isinstance(backend, SimBackend):
            raise HTTPException(400, "reset is a sim-mode action; " + LIVE_ONLY_HINT)
        names = [n for n in (body or {}).get("bugs", []) if n in BUG_NAMES]
        await backend.cancel_scene()
        backend.scene = {"n": None, "title": "", "status": "idle", "say": "", "head": "", "log": [],
                         "error": "", "result": None}
        await backend.reset(Bugs.of(*names) if names else Bugs())
        return {"ok": True, "bugs": names}

    @app.websocket("/ws")
    async def ws(socket: WebSocket) -> None:
        await socket.accept()
        try:
            while True:
                await socket.send_text(_json(backend_of().frame()))
                await asyncio.sleep(FRAME_INTERVAL)
        except Exception:  # noqa: BLE001 - client went away
            return

    return app


def serve(mode: str = "sim", host: str = "127.0.0.1", port: int = 8080,
          spec_path: str | None = None, logs: str = "logs") -> None:
    import uvicorn

    if mode == "live" and not spec_path:
        raise SystemExit("dashboard --mode live needs --spec cluster.json")
    print(f"FleetCast dashboard ({mode}) on http://{host}:{port}", flush=True)
    uvicorn.run(create_app(mode, spec_path, logs), host=host, port=port, log_level="warning")
