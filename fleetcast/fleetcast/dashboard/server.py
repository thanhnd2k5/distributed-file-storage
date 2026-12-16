"""FleetCast control dashboard: FastAPI + WebSocket + one static page.

sim  - a whole SimCluster runs inside this process; scenes and every fault work.
live - a deployed cluster (cluster spec + gRPC): polls Origin/GetState and
       Peer/Status, tails ``logs/*.jsonl``, sends Control/SetFault (slow, corrupt,
       block table, judge). Killing containers is left to ``docker compose stop/start``.

Both modes are an operator console too: publish (uploaded files or the next demo
release), approve, revoke and roll back, signed with the operator key (sim: the
fleet's own key; live: ``FLEETCAST_OPERATOR_KEY_FILE``, a Docker secret), and the
"isolate" fault, a real network partition made of in-code block tables. Every
operator action records its own trace (``GET /api/story``), so the system screen can
explain whatever just happened, not only the scenes.

Both modes build the same frame (``GET /api/state``, pushed on ``/ws`` about
five times a second). Invariants I1-I8 are re-checked every ~2 s off the loop.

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

from fleetcast import chatbot, scenarios
from fleetcast.checker import NAMES, check
from fleetcast.cluster import CLIENT, SimCluster
from fleetcast.config import BUG_NAMES, MIB, Bugs, ClusterSpec, demo_spec
from fleetcast.dashboard.scenes import BUG_LABELS, DEFAULT_BUG, SCENES, stall
from fleetcast.dashboard.story import snapshot_from_frame
from fleetcast.dashboard.trace import SceneTrace
from fleetcast.dashboard.uploads import Uploads
from fleetcast.net.base import NetError, RemoteError, pb
from fleetcast.origin_client import OriginClient, OriginUnavailable
from fleetcast.package import package_from_bytes
from fleetcast.peer import ORIGIN, PUSH
from fleetcast.publisher import (
    PublishResult,
    approve_version,
    publish,
    read_package_file,
    revoke_version,
)
from fleetcast.publisher import rollback as publish_rollback
from fleetcast.state import IN_FLIGHT, parse_summary
from fleetcast.validator import manifest_of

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
OPERATOR = "_op"  # the operator console's caller id on the network (never blocked by a fault)
KEEP_TRACES = 8  # finished operator traces kept for GET /api/story?release=|id=
RELEASE_TAIL = 6.0  # s an operator trace keeps recording after its release is decided
ACTION_TRACE = 25.0  # s an operator trace of a fault (no release) records
STORY_WINDOW_MS = 15 * 60 * 1000  # GET /api/story?since= looks back at most this far
STORY_WINDOW_EVENTS = 20000
VARIANT_TITLES = {"good": "bản tốt", "price": "đổi giá", "bad": "bản lỗi"}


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


def raft_block(view: dict[str, Any], leader: str | None, term: int,
               manifests: dict[int, dict[str, Any]] | None = None,
               seen: dict[int, float] | None = None) -> dict[str, Any]:
    """The Raft part of a frame, from a state summary (``FleetState.summary()`` shape).

    ``manifests`` (version -> manifest body) adds each version's release ``notes``; ``seen``
    (version -> epoch ms) its ``published_at``: when this dashboard first saw it in Raft.
    """
    infos = view.get("versions") or {}
    lifecycle = view.get("lifecycle") or {v: info.get("state") for v, info in infos.items()}
    manifests = manifests or {}
    seen = seen or {}
    versions = []
    for key, state in lifecycle.items():
        info = infos.get(key) or {}
        body = manifests.get(int(key)) or _manifest_body(info.get("manifest")) or {}
        versions.append({"version": int(key), "label": info.get("label", f"v{key}"), "state": state,
                         "state_index": info.get("state_index"), "index": info.get("index"),
                         "kind": info.get("kind") or _kind_of(info.get("manifest")),
                         "notes": str(body.get("notes") or ""),
                         "published_at": seen.get(int(key))})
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
        "verdicts": {str(v): r for v, r in state.verdicts.items()},
        "groups": state.groups, "quarantined": state.quarantined, "strikes": state.strikes,
        "tpc": state.tpc, "history": state.history,
    }


def in_flight_of(view: dict[str, Any]) -> int:
    """The version being released (uploaded … committing), 0 if none (``FleetState.in_flight``)."""
    lifecycle = view.get("lifecycle") or {}
    return min((int(v) for v, state in lifecycle.items() if state in IN_FLIGHT), default=0)


def latest_of(view: dict[str, Any]) -> int:
    known = view.get("known_versions") or list((view.get("lifecycle") or {}))
    return max((int(v) for v in known), default=0)


def release_list(view: dict[str, Any], validator: dict[str, Any], manifests: dict[int, dict[str, Any]],
                 demo: dict[int, dict[str, Any]], seen: dict[int, float] | None = None,
                 limit: int = 12) -> list[dict[str, Any]]:
    """``frame["releases"]``: newest first, each version's lifecycle and judge result in one place."""
    lifecycle = view.get("lifecycle") or {}
    infos = view.get("versions") or {}
    verdicts = view.get("verdicts") or {}
    deaths = view.get("deaths") or {}
    approvals = view.get("approvals") or {}
    decided = validator.get("decided") or {}
    evals = validator.get("eval") or {}
    errors = validator.get("errors") or {}
    current, trial = int(view.get("current") or 0), int(view.get("trial") or 0)
    out = []
    for key in sorted(lifecycle, key=int, reverse=True)[:limit]:
        version = int(key)
        info = infos.get(key) or {}
        manifest = manifests.get(version) or {}
        record = (verdicts.get(key) or [None])[-1] or {}
        done = decided.get(key) or {}
        progress = evals.get(key) or {}
        death = deaths.get(key)
        stage = progress.get("stage") or ("decided" if record else "waiting")
        out.append({
            "version": version,
            "label": info.get("label") or manifest.get("label") or f"v{version}",
            "state": lifecycle[key],
            "kind": info.get("kind") or str(manifest.get("package_kind") or "model"),
            "notes": str(manifest.get("notes") or ""),
            "bytes": manifest.get("total_bytes"),
            "index": info.get("index"),
            "state_index": info.get("state_index"),
            "current": version == current,
            "trial": version == trial,
            "rollback_of": manifest.get("rollback_of"),
            "published_at": (seen or {}).get(version),
            "judge": {
                "stage": stage,
                "answered": progress.get("answered", 0),
                "total": progress.get("total", 0),
                "verdict": record.get("verdict"),
                "by": record.get("judge"),
                "score": record.get("score"),
                "passed": record.get("passed"),
                "of": record.get("total"),
                "reason": record.get("reason") or done.get("reason") or "",
                "decided_by": done.get("decided_by"),
                "failed": list(done.get("failed") or [])[:10],
                "checks": list(done.get("checks") or progress.get("checks") or [])[:20],
                "error": errors.get(key, ""),
            },
            "approval": approvals.get(key),
            "revoked": ({"reason": death.get("reason", ""), "by": death.get("by", ""),
                         "index": death.get("index")} if death else None),
            "demo": demo.get(version),
        })
    return out


def all_node_ids(spec: ClusterSpec) -> list[str]:
    """Every node a fault can cut off: origins, machines, gateways, validator."""
    ids = spec.origin_ids() + [p.id for p in spec.peers()] + [g.id for g in spec.gateways]
    return ids + ([spec.validator.id] if spec.validator else [])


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
        self.traces: deque[SceneTrace] = deque(maxlen=KEEP_TRACES)  # finished earlier traces
        self.auto: dict[str, Any] | None = None  # the operator trace being recorded, if any
        self.pace = "normal"
        self.op_lock = asyncio.Lock()  # one operator publish at a time
        self.isolated: set[str] = set()  # nodes cut off from every other node ("isolate")
        self.demo_meta: dict[int, dict[str, Any]] = {}  # version -> {variant, expect} (console)
        self.chatbot_info: dict[str, Any] = chatbot.info()
        self.chatbot_version = -1
        self.seen_at: dict[int, float] = {}  # version -> epoch ms this dashboard first saw it
        self._reset_metrics()

    def note_seen(self, view: dict[str, Any]) -> None:
        for key in view.get("lifecycle") or {}:
            self.seen_at.setdefault(int(key), round(time.time() * 1000))

    # ------------------------------------------------------------ chat --
    def _chat_net(self) -> tuple[Any, list[str], str, float]:
        """(network, gateway ids, caller id, timeout) for the customer chat."""
        raise HTTPException(503, "no fleet running")

    async def chat(self, question: str, session: str, min_index: int = 0,
                   gateway: str = "") -> dict[str, Any]:
        """One customer question, as a real client sends it (``POST /api/chat``).

        The client keeps its own cookie (``min_index``: the highest Raft index it has
        seen) and sends it back; the gateways refuse to show it anything older. Like a
        load balancer, the session's preferred gateway is tried first, then the others.
        """
        net, gateways, caller, timeout = self._chat_net()
        if not gateways:
            raise HTTPException(503, "no gateway running")
        start = sum(map(ord, session)) % len(gateways)
        order = gateways[start:] + gateways[:start]
        if gateway in gateways:
            order = [gateway] + [g for g in order if g != gateway]
        tried: list[dict[str, str]] = []
        began = time.monotonic()
        for gw in order:
            try:
                reply = await net.call(caller, gw, "Gateway/Ask", pb.AskRequest(
                    question=question, session=session, min_index=int(min_index)), timeout)
            except RemoteError as exc:
                tried.append({"gateway": gw, "code": exc.code, "message": exc.message})
                continue
            except NetError as exc:
                tried.append({"gateway": gw, "code": "UNREACHABLE", "message": str(exc)})
                continue
            return {"answer": reply.answer, "version": reply.version, "served_by": reply.served_by,
                    "gateway": gw, "raft_index": reply.raft_index, "tried": tried,
                    "ms": round((time.monotonic() - began) * 1000)}
        return {"error": tried[-1] if tried else {"code": "NO_GATEWAY", "message": ""},
                "tried": tried, "ms": round((time.monotonic() - began) * 1000)}

    # -------------------------------------------------------- operator --
    # The operator's network handle (net, caller id, origin ids, timing) and signing key.
    def op_net(self) -> tuple[Any, str, list[str], Any]:
        raise HTTPException(503, "no fleet running")

    def op_signer(self) -> Any:
        raise HTTPException(503, "no operator key")

    def reachable_origins(self, spec: ClusterSpec) -> list[str]:
        """Origin nodes the console uses. An isolated one is left out: the console sits on the
        majority's side, and a chunk stored only there would not count for W = 2 (the leader
        checks the copies it can reach)."""
        return [o for o in spec.origin_ids() if o not in self.isolated] or spec.origin_ids()

    def current_spec(self) -> ClusterSpec:
        raise NotImplementedError

    async def op_ready(self) -> None:
        """Raise an HTTP error if the fleet cannot take an operator command now."""

    def judge_name(self) -> str:
        return ""

    def active_judge_kind(self) -> str:
        return ""

    def operator_status(self) -> dict[str, Any]:
        return {"ready": True, "error": ""}

    def demo_weights(self) -> int:
        """Bytes of the stand-in adapter in a demo release."""
        return 512 * 1024

    async def op_view(self) -> dict[str, Any]:
        """A confirmed (ReadIndex) Raft summary from the leader."""
        net, me, origins, timing = self.op_net()
        try:
            reply = await OriginClient(me, net, origins, timing).get_state(confirmed=True)
        except (OriginUnavailable, NetError, RemoteError) as exc:
            raise HTTPException(409, f"chưa có leader Raft: {exc}") from exc
        return parse_summary(reply.state_json)

    async def op_publish(self, package: Any, notes: str, approve: bool = False) -> PublishResult:
        net, me, origins, timing = self.op_net()
        signer = self.op_signer()
        try:
            return await publish(net, me, origins, package, timing, signer, approve=approve, notes=notes)
        except (RuntimeError, NetError, RemoteError, OriginUnavailable, ValueError) as exc:
            raise HTTPException(409, f"phát hành không thành: {exc}") from exc

    async def read_file(self, view: dict[str, Any], version: int, path: str) -> bytes | None:
        manifest = manifest_of(view, version) if version else None
        if manifest is None:
            return None
        net, me, origins, timing = self.op_net()
        return await read_package_file(net, me, origins, timing, manifest, path)

    async def operator_action(self, name: str, body: dict[str, Any]) -> dict[str, Any]:
        """approve | revoke | rollback, signed with the operator key, through the Raft leader."""
        await self.op_ready()
        net, me, origins, timing = self.op_net()
        signer = self.op_signer()
        view = await self.op_view()
        client = OriginClient(me, net, origins, timing)
        lifecycle = view.get("lifecycle") or {}
        try:
            if name == "rollback":
                current = int(view.get("current") or 0)
                deaths = {int(v) for v in (view.get("deaths") or {})}
                earlier = [v for v in view.get("history") or [] if v != current and v not in deaths]
                target = int(body.get("to") or (earlier[-1] if earlier else 0))
                if not target:
                    raise HTTPException(409, "no earlier version to roll back to")
                version = latest_of(view) + 1
                self.begin_trace(f"Quay lui: v{version} mang file của v{target}", version, "release",
                                 head=f"Quay lui về v{target}")
                result = await publish_rollback(net, me, origins, timing, signer, target,
                                                approve=body.get("approve", True) is not False)
                return {"to": target, "version": result.version, "raft_index": result.raft_index}
            if name == "approve":
                version = int(body.get("version") or view.get("trial") or 0)
                if not version:
                    raise HTTPException(409, "no version in the trial room to approve")
                if lifecycle.get(str(version)) != "trial":
                    raise HTTPException(409, f"v{version} is {lifecycle.get(str(version)) or 'unknown'}, "
                                             "only a version on trial can be approved")
                self.begin_trace(f"Người vận hành duyệt tay v{version}", version, "release",
                                 head=f"Duyệt tay v{version}")
                result = await approve_version(client, signer, version,
                                               str(body.get("reason") or "operator (dashboard)"))
                return {"version": version, "raft_index": result.get("raft_index", 0)}
            version = int(body.get("version") or in_flight_of(view))
            if not version:
                raise HTTPException(409, "no version in flight to revoke")
            self.begin_trace(f"Người vận hành thu hồi v{version}", version, "release",
                             head=f"Thu hồi v{version}")
            result = await revoke_version(client, signer, version,
                                          str(body.get("reason") or "operator (dashboard)"))
            return {"version": version, "raft_index": result.get("raft_index", 0)}
        except (RuntimeError, NetError, RemoteError, OriginUnavailable, ValueError) as exc:
            self.trace_note(f"Không thành: {exc}", "Lệnh bị từ chối")
            raise HTTPException(409, str(exc)) from exc

    async def demo_release(self, body: dict[str, Any]) -> dict[str, Any]:
        """``POST /api/release/demo``: the next Mây Ngàn release, built on the current version."""
        variant = str(body.get("variant") or "good")
        if variant not in chatbot.VARIANTS:
            raise HTTPException(400, f"variant must be one of {', '.join(chatbot.VARIANTS)}")
        if self.scene_task and not self.scene_task.done():
            raise HTTPException(409, f"cảnh {self.scene.get('n')} đang chạy: chờ cảnh xong rồi phát hành")
        profile = os.environ.get("FLEETCAST_EVAL_PROFILE", "full").strip() or "full"
        if profile not in chatbot.PROFILES:
            raise HTTPException(500, f"FLEETCAST_EVAL_PROFILE={profile!r}: use demo or full")
        if self.op_lock.locked():
            raise HTTPException(409, "đang phát hành một bản khác")
        async with self.op_lock:
            await self.op_ready()
            self.op_signer()  # fail before building anything if there is no key
            view = await self.op_view()
            flying = in_flight_of(view)
            if flying:
                raise HTTPException(409, f"v{flying} đang thử hoặc đang chốt: chờ xong, hoặc thu hồi "
                                         "nó, rồi phát hành")
            current = int(view.get("current") or 0)
            try:
                files = [await self.read_file(view, current, path) for path in
                         ("model/prompt.txt", "data/prices.json", "model/layers.json")]
            except (NetError, RemoteError, OriginUnavailable, ValueError) as exc:
                raise HTTPException(409, f"không đọc được bản hiện hành v{current}: {exc}") from exc
            state = chatbot.state_from_files(*files)
            version = latest_of(view) + 1
            chunk = self.current_spec().chunk_size
            files_out, notes, summary = chatbot.build_release(variant, version, state,
                                                              self.demo_weights(), chunk, profile)
            package = await asyncio.to_thread(package_from_bytes, version, f"v{version}", files_out,
                                              chunk)
            title = f"Phát hành v{version} ({VARIANT_TITLES[variant]}): {notes}"
            self.begin_trace(title, version, "release",
                             head=f"Phát hành v{version} ({VARIANT_TITLES[variant]})")
            self.demo_meta[version] = {"variant": variant, "expect": summary["expect"],
                                       "changes": summary["changes"]}
            try:
                result = await self.op_publish(package, notes, approve=bool(body.get("approve")))
            except HTTPException as exc:
                self.trace_note(str(exc.detail), "Phát hành không thành")
                self.demo_meta.pop(version, None)
                raise
        return {"ok": True, "version": result.version, "notes": notes, **summary,
                "bytes": package.manifest["total_bytes"], "files": sorted(files_out),
                "sent_chunks": result.sent_chunks, "skipped_chunks": result.skipped_chunks,
                "raft_index": result.raft_index, "previous": current, "judge": self.judge_name()}

    # ---------------------------------------------------------- isolate --
    async def _block(self, node: str, others: list[str]) -> list[str]:
        """Put ``node``-``other`` pairs in the block tables; returns the nodes that did not answer."""
        raise NotImplementedError

    async def _unblock(self, nodes: list[str]) -> list[str]:
        raise NotImplementedError

    async def isolate(self, node: str, on: bool) -> dict[str, Any]:
        """Cut ``node`` off from every other node (a real partition: both ends drop the link in
        code), or put it back. The dashboard itself stays able to reach it."""
        spec = self.current_spec()
        everyone = all_node_ids(spec)
        if node not in everyone:
            raise HTTPException(404, f"unknown node {node}")
        if on:
            self.begin_trace(f"Cô lập {node} khỏi mạng", 0, "fault", head=f"Cô lập {node}")
            self._announce_isolate(node, True)
            unreachable = await self._block(node, [n for n in everyone if n != node])
            if node in unreachable:
                raise HTTPException(502, f"{node} không trả lời: không cô lập được")
            self.isolated.add(node)
            return {"isolated": sorted(self.isolated), "unreachable": unreachable}
        self.begin_trace(f"Nối lại mạng cho {node}", 0, "fault", head=f"Nối lại {node}")
        self._announce_isolate(node, False)
        self.isolated.discard(node)
        unreachable = await self._unblock(everyone)
        for other in sorted(self.isolated):  # put the other isolations back
            unreachable += await self._block(other, [n for n in everyone if n != other])
        return {"isolated": sorted(self.isolated), "unreachable": sorted(set(unreachable))}

    def _announce_isolate(self, node: str, on: bool) -> None:
        # live: the nodes log their fault_set; the dashboard tells the trace what it means
        self.trace_event({"ev": "isolate", "target": node, "on": on})

    def raft_leader_id(self) -> str:
        return ""

    # ----------------------------------------------------- operator trace --
    def trace_version(self, digest: str) -> int | None:
        return self.version_of(digest)

    def trace_lane(self, node: str) -> str:
        """Trace lane of a node: "origin", "room:<group>", "gateway", "judge" or "fleet"."""
        spec = self.current_spec()
        if node in spec.origin_ids():
            return "origin"
        group = spec.group_of(node)
        if group:
            return f"room:{group}"
        if any(g.id == node for g in spec.gateways):
            return "gateway"
        return "judge" if spec.validator is not None and node == spec.validator.id else "fleet"

    def _new_trace(self) -> SceneTrace:
        """Keep the current trace (if it ever ran) and continue with a fresh one."""
        if self.trace.id:
            self.trace.stop("done")
            self.traces.appendleft(self.trace)
            fresh = SceneTrace()
            fresh.id = self.trace.id
            self.trace = fresh
        self.auto = None
        return self.trace

    def begin_trace(self, title: str, version: int = 0, kind: str = "release", head: str = "") -> None:
        """Start recording an operator action, so the system screen can tell it as beats.

        While a scene runs, the scene owns the trace. An action during a running release (a
        fault, an approval) becomes one more step of that release's trace.
        """
        head = (head or title)[:45]
        if self.scene_task and not self.scene_task.done():
            return
        if self.trace.active and self.auto is not None and self.auto["kind"] == "release" and \
                (kind != "release" or version == self.auto["version"]):
            self.trace.step({"text": title, "head": head})
            return
        self._new_trace()
        epoch = time.time() * 1000 if self.mode == "live" else None
        self.trace.start(0, title, "normal", now=self.now, version_of=self.trace_version,
                         lane_of=self.trace_lane, topology=story_topology(self.current_spec()),
                         snapshot=snapshot_from_frame(self.frame()), kind=kind, version=version,
                         epoch_ms=epoch)
        self.trace.step({"text": title, "head": head})
        self.auto = {"id": self.trace.id, "kind": kind, "version": version, "started": self.now(),
                     "until": None}

    def trace_note(self, text: str, head: str = "") -> None:
        if self.trace.active and self.auto is not None:
            self.trace.step({"text": text, "head": (head or text)[:45]})

    def trace_event(self, event: dict[str, Any]) -> None:
        """An event the dashboard itself makes (not in any node's log), for the trace only."""
        event = {"ts": round(time.time() * 1000, 3), "node": "dashboard", **event}
        self.trace.on_event(event)

    def lifecycle_of(self, version: int) -> str:
        return ""

    def _auto_tick(self) -> None:
        """Stop the operator trace once its release is decided (plus a tail) or its time is up."""
        auto = self.auto
        if auto is None:
            return
        if not self.trace.active or self.trace.id != auto["id"]:
            self.auto = None
            return
        now = self.now()
        if auto["until"] is None:
            if auto["kind"] == "release" and auto["version"]:
                if self.lifecycle_of(auto["version"]) in ("current", "dead", "retired"):
                    auto["until"] = now + RELEASE_TAIL
            else:
                auto["until"] = auto["started"] + ACTION_TRACE
        if (auto["until"] is not None and now >= auto["until"]) or now - auto["started"] > 900:
            self.trace.stop("done")
            self.auto = None

    def all_traces(self) -> list[SceneTrace]:
        return [t for t in [self.trace, *self.traces] if t.id]

    def trace_list(self) -> list[dict[str, Any]]:
        return [{"id": t.id, "kind": t.kind, "title": t.title, "version": t.version, "status": t.status,
                 "started": t.started, "ended": t.ended} for t in self.all_traces()]

    def find_trace(self, trace_id: int = 0, release: int = 0) -> SceneTrace:
        for trace in self.all_traces():
            if trace_id and trace.id == trace_id:
                return trace
            if release and trace.kind == "release" and trace.version == release:
                return trace
        raise HTTPException(404, "no such trace (only the last few are kept)")

    def events_for_story(self) -> list[dict[str, Any]]:
        return self.events_for_check()

    def story_window(self, since_ms: float) -> dict[str, Any]:
        """``GET /api/story?since=<epoch ms>``: the events logged since then, told as beats.

        Built on demand from the kept events (at most ``STORY_WINDOW_MS`` back). The cards start
        from the fleet as it is now, so a card may already show a later state than its first beat.
        """
        now_ms = time.time() * 1000
        since_ms = max(float(since_ms), now_ms - STORY_WINDOW_MS)
        events = [e for e in self.events_for_story() if float(e.get("ts") or 0) >= since_ms]
        events.sort(key=lambda e: e.get("ts") or 0)
        events = events[-STORY_WINDOW_EVENTS:]
        trace = SceneTrace()
        trace.start(0, "Diễn biến gần đây", "normal", now=lambda: (time.time() * 1000 - since_ms) / 1000,
                    version_of=self.trace_version, lane_of=self.trace_lane,
                    topology=story_topology(self.current_spec()),
                    snapshot=snapshot_from_frame(self.frame()), kind="window", epoch_ms=since_ms)
        trace.started = 0.0
        for event in events:
            trace.on_event(event)
        trace.stop("done")
        page = trace.story_page()
        page.update(id=0, since=since_ms, events=len(events))
        return page

    # ------------------------------------------------------------ chatbot --
    def current_version(self) -> int:
        return 0

    async def refresh_chatbot(self) -> None:
        """The chat page's company card: prices and style of the current version (cached)."""
        current = self.current_version()
        if current == self.chatbot_version:
            return
        if not current:
            self.chatbot_info, self.chatbot_version = chatbot.info(), 0
            return
        view = await self.op_view()
        current = int(view.get("current") or 0)
        prompt = await self.read_file(view, current, "model/prompt.txt")
        prices = await self.read_file(view, current, "data/prices.json")
        table: dict[str, int] = {}
        try:
            table = {str(k): int(v) for k, v in json.loads(prices or b"{}").items()}
        except (ValueError, TypeError, AttributeError):
            pass
        state = chatbot.state_from_files(prompt, prices, None)
        self.chatbot_info = chatbot.info(table, state["style"] if state["company"] else "", current)
        self.chatbot_info["company_release"] = bool(state["company"])
        self.chatbot_version = current

    async def _chatbot_loop(self) -> None:
        while True:
            with suppress(Exception):
                await self.refresh_chatbot()
            await asyncio.sleep(1.5)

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
        # Live mode: what each gateway last said about itself (gateway_view) and how many
        # answers it delivered (user_reply) / copied to the trial room (shadow_reply).
        self.gateway_seen: dict[str, dict[str, Any]] = {}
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
        elif ev in ("gateway_view", "user_reply", "shadow_reply"):
            seen = self.gateway_seen.setdefault(node, {"current": None, "trial": None,
                                                       "current_index": 0, "delivered": 0,
                                                       "mirrored": 0})
            if ev == "gateway_view":
                seen.update(current=event.get("current"), trial=event.get("trial"),
                            current_index=event.get("current_index") or 0)
            elif ev == "user_reply":
                seen["delivered"] += 1
                if event.get("version") and not seen["current"]:
                    seen["current"] = event.get("version")  # answered before its first view line
            else:
                seen["mirrored"] += 1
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
            with suppress(Exception):
                self._auto_tick()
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
            "traces": self.trace_list(),
            "isolated": sorted(self.isolated),
            "chatbot": self.chatbot_info,
            "operator": self.operator_status(),
            "demo": {"variants": list(chatbot.VARIANTS), "busy": self.op_lock.locked(),
                     "eval_profile": os.environ.get("FLEETCAST_EVAL_PROFILE", "full") or "full"},
        }

    async def start(self) -> None:
        self.tasks += [asyncio.create_task(self._sample_loop()),
                       asyncio.create_task(self._check_loop()),
                       asyncio.create_task(self._chatbot_loop())]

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
        self.isolated.clear()
        self.seen_at.clear()  # a new fleet numbers its versions from 1 again
        self.demo_meta.clear()
        self.chatbot_version = -1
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

    # -------------------------------------------------------- operator --
    def current_spec(self) -> ClusterSpec:
        return self.cluster.spec

    def op_net(self) -> tuple[Any, str, list[str], Any]:
        spec = self.cluster.spec
        return self.cluster.net, CLIENT, self.reachable_origins(spec), spec.timing_profile()

    def op_signer(self) -> Any:
        return self.cluster.operator

    async def op_ready(self) -> None:
        cluster = self.cluster
        if getattr(cluster, "stopped", False) or not cluster.origins:
            raise HTTPException(409, "đội máy đã dừng (sau cảnh cài lỗi): bấm Đặt lại để có đội máy mới")
        try:
            await cluster.wait_leader(timeout=10)
            await cluster.wait_groups(timeout=10)
        except TimeoutError as exc:
            raise HTTPException(409, "chưa có leader Raft hay trưởng phòng: thử lại sau giây lát") from exc

    def judge_name(self) -> str:
        validator = self.cluster.validator
        return validator.judge.name if validator is not None else ""

    def active_judge_kind(self) -> str:
        validator = self.cluster.validator
        return validator.judge.kind if validator is not None else ""

    def raft_leader_id(self) -> str:
        leader = self.cluster.leader()
        return leader.id if leader is not None else ""

    def lifecycle_of(self, version: int) -> str:
        return self.cluster.state().lifecycle(version) if self.cluster.origins else ""

    def current_version(self) -> int:
        return self.cluster.state().current if self.cluster.origins else 0

    async def _block(self, node: str, others: list[str]) -> list[str]:
        for other in others:
            self.cluster.net.block(node, other)
        return []

    async def _unblock(self, nodes: list[str]) -> list[str]:
        for node in nodes:
            self.cluster.net.unblock_node(node)
        return []

    def _announce_isolate(self, node: str, on: bool) -> None:
        self.cluster.hlog.emit("isolate", target=node, on=on)  # also a fault for the checker's I4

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
        self._new_trace()  # keep the operator trace that may be on screen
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
            self.begin_trace("Nối lại toàn bộ mạng", 0, "fault", head="Nối lại mạng")
            cluster.heal()
            self.isolated.clear()
        elif name == "isolate":
            detail = await self.isolate(node, bool(body.get("on", True)))
        elif name == "isolate_raft_leader":
            node = self.raft_leader_id()
            if not node:
                raise HTTPException(409, "no Raft leader right now")
            detail = await self.isolate(node, True)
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
        elif name in ("rollback", "revoke", "approve"):
            detail = await self.operator_action(name, body)
        elif name == "check":
            await cluster.snapshot_all()
            await self.run_check_now()
        else:
            raise HTTPException(404, f"unknown action {name}")
        return {"ok": True, "action": name, "node": node, **detail}

    def _chat_net(self) -> tuple[Any, list[str], str, float]:
        cluster = self.cluster
        return cluster.net, sorted(cluster.gateways), CLIENT, 3.0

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
                "cut": node.id in self.isolated,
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
            view = _sim_view(state)
            self.note_seen(view)
            frame["raft"] = raft_block(view, leader.id if leader else None,
                                       leader.raft.term if leader else 0, self.manifests, self.seen_at)
        else:
            frame["raft"] = raft_block({}, None, 0)
        quarantined = set(state.quarantined) if state is not None else set()

        # Pairs of an isolation are shown on the isolated node only, not on everyone it is cut from.
        blocked_nodes = {n for pair in net.blocked if not pair & self.isolated for n in pair}
        peers = []
        for node in spec.peers():
            peer = cluster.peers.get(node.id)
            alive = peer is not None and cluster.alive(node.id)
            limiter = net.limiters.get(node.id)
            item: dict[str, Any] = {
                "id": node.id, "group": node.group, "app": bool(node.app), "alive": alive,
                "cut": bool(net.partition.get(node.id)) or node.id in blocked_nodes
                or node.id in self.isolated,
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
                                 "delivered": gateway.delivered, "mirrored": gateway.mirrored,
                                 "cut": node.id in self.isolated})
            else:
                gateways.append({"id": node.id, "alive": False, "cut": node.id in self.isolated})
        frame["gateways"] = gateways

        validator = cluster.validator
        if validator is not None and spec.validator is not None:
            status = validator.status()
            status.update(id=spec.validator.id, alive=cluster.alive(spec.validator.id),
                          kinds=list(sim_judges()), cut=spec.validator.id in self.isolated)
            frame["validator"] = status
        else:
            frame["validator"] = {"id": "validator", "alive": False, "kinds": list(sim_judges())}
        frame["scale"] = self.scale_note(spec)
        view = _sim_view(state) if state is not None else {}
        frame["releases"] = release_list(view, frame["validator"], self.manifests, self.demo_meta,
                                         self.seen_at)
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
        self._signer: Any = None
        self._signer_error = ""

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

    # -------------------------------------------------------- operator --
    def current_spec(self) -> ClusterSpec:
        return self.spec

    def op_net(self) -> tuple[Any, str, list[str], Any]:
        if self.net is None:
            raise HTTPException(503, "not connected yet")
        return self.net, OPERATOR, self.reachable_origins(self.spec), self.spec.timing_profile()

    def op_signer(self) -> Any:
        """The operator key, read once from FLEETCAST_OPERATOR_KEY_FILE (a Docker secret) or
        FLEETCAST_OPERATOR_KEY. Never logged, never sent anywhere: it only signs commands."""
        if self._signer is None:
            from fleetcast.runtime import load_signer

            try:
                signer = load_signer(None, "operator")
            except SystemExit:
                self._signer_error = ("không có khóa người vận hành: đặt FLEETCAST_OPERATOR_KEY_FILE "
                                      "(secret operator_key của Docker)")
                raise HTTPException(503, self._signer_error) from None
            if self.spec.operator_public_key and signer.public_hex != self.spec.operator_public_key:
                self._signer_error = "khóa người vận hành không khớp operator_public_key của spec"
                raise HTTPException(503, self._signer_error)
            self._signer, self._signer_error = signer, ""
        return self._signer

    def operator_status(self) -> dict[str, Any]:
        if self._signer is None and not self._signer_error:
            with suppress(HTTPException):
                self.op_signer()
        return {"ready": self._signer is not None, "error": self._signer_error}

    def demo_weights(self) -> int:
        try:
            mib = float(os.environ.get("FLEETCAST_DEMO_WEIGHTS_MB") or 64)
        except ValueError:
            mib = 64
        return max(1, int(mib * MIB))

    def judge_name(self) -> str:
        return str(self.validator_status.get("judge") or "")

    def active_judge_kind(self) -> str:
        return str(self.validator_status.get("judge_kind") or "")

    def raft_leader_id(self) -> str:
        """The origin node that says it leads, with the highest term (not one we cut off)."""
        leaders = [(reply.term, node) for node, reply in self.origin_replies.items()
                   if reply is not None and reply.leader == node and node not in self.isolated]
        return max(leaders)[1] if leaders else ""

    def lifecycle_of(self, version: int) -> str:
        return str((self.view.get("lifecycle") or {}).get(str(version)) or "")

    def current_version(self) -> int:
        return int(self.view.get("current") or 0)

    async def _block(self, node: str, others: list[str]) -> list[str]:
        """Both ends drop the link: ``node`` blocks everyone, everyone blocks ``node``."""
        async def one(target: str, block: list[str]) -> str:
            try:
                await self._fault(target, block=block)
            except HTTPException:
                return target
            return ""

        results = await asyncio.gather(one(node, others), *(one(o, [node]) for o in others))
        return sorted(r for r in results if r)

    async def _unblock(self, nodes: list[str]) -> list[str]:
        async def one(target: str) -> str:
            try:
                await self._fault(target, unblock_all=True)
            except HTTPException:
                return target
            return ""

        return sorted(r for r in await asyncio.gather(*(one(n) for n in nodes)) if r)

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
        live = [(o, r) for o, r in zip(origin_ids, replies) if r is not None]
        trusted = [(o, r) for o, r in live if o not in self.isolated] or live
        if trusted:
            # The node that leads itself with the highest term (a cut-off old leader may still
            # believe it leads), else the most advanced one.
            best = max(trusted, key=lambda item: (item[1].leader == item[0], item[1].term,
                                                  item[1].applied_index))[1]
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
        """Read what every node appended since last time, and feed it in time order."""
        fresh: list[dict[str, Any]] = []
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
                fresh.append(event)
        fresh.sort(key=lambda e: e.get("ts") or 0)  # files are read one node after the other
        for event in fresh:
            self.events.append(event)
            self.on_event(event)
        return len(fresh)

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
        if name in ("rollback", "revoke", "approve"):
            return {"ok": True, "action": name, **await self.operator_action(name, body)}
        if name == "isolate":
            return {"ok": True, "action": name, "node": node,
                    **await self.isolate(node, bool(body.get("on", True)))}
        if name == "isolate_raft_leader":
            node = self.raft_leader_id()
            if not node:
                raise HTTPException(409, "no Raft leader right now")
            return {"ok": True, "action": name, "node": node, **await self.isolate(node, True)}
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
            self.begin_trace("Nối lại toàn bộ mạng", 0, "fault", head="Nối lại mạng")
            self.trace_event({"ev": "heal"})
            targets = all_node_ids(self.spec)
            failed = await self._unblock(targets)
            self.cut.intersection_update(failed)
            self.isolated.clear()
            detail = {"healed": len(targets) - len(failed), "unreachable": failed}
        else:
            raise HTTPException(404, f"unknown action {name}")
        return {"ok": True, "action": name, "node": node, **detail}

    def _chat_net(self) -> tuple[Any, list[str], str, float]:
        if self.net is None:
            raise HTTPException(503, "not connected yet")
        # A real model on CPU answers in seconds, not milliseconds.
        return self.net, [g.id for g in self.spec.gateways], "_chat", 60.0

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
        for item in origins:
            item["cut"] = item["id"] in self.isolated
        frame["origins"] = origins
        self.note_seen(view)
        frame["raft"] = raft_block(view, leader_id,
                                   self.view_reply.term if self.view_reply is not None else 0,
                                   self.manifests, self.seen_at)
        quarantined = set(view.get("quarantined") or {})
        peers = []
        for node in self.spec.peers():
            status = self.peer_replies.get(node.id)
            last = self.last_progress.get(node.id, {})
            item: dict[str, Any] = {"id": node.id, "group": node.group, "app": bool(node.app),
                                    "alive": status is not None,
                                    "cut": node.id in self.cut or node.id in self.isolated,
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
            {"id": g.id, "alive": None, "cut": g.id in self.isolated,
             "last_log_s": round((now_ms - self.last_log[g.id]) / 1000, 1) if g.id in self.last_log else None,
             **self.gateway_seen.get(g.id, {})}
            for g in self.spec.gateways
        ]
        validator_id = self.spec.validator.id if self.spec.validator else "validator"
        frame["validator"] = {"id": validator_id, **self.validator_status, "kinds": list(LIVE_JUDGES),
                              "cut": validator_id in self.isolated}
        frame["scale"] = self.scale_note(self.spec)
        frame["releases"] = release_list(view, self.validator_status, self.manifests, self.demo_meta,
                                         self.seen_at)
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

    @app.get("/chat")
    async def chat_page() -> FileResponse:
        # The customer-facing chat (a separate page: customers never see the operator console).
        return FileResponse(STATIC / "chat.html", media_type="text/html; charset=utf-8")

    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.middleware("http")
    async def revalidate_static(request: Request, call_next):
        # Browsers cache ES modules heuristically and then show an old screen after an update;
        # "no-cache" makes them revalidate (ETag, usually a cheap 304) on every load.
        response = await call_next(request)
        if request.url.path in ("/", "/chat") or request.url.path.startswith("/static/"):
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
    async def story(since: float = 0, release: int = 0, id: int = 0) -> Response:  # noqa: A002
        """The running or last scene or operator action as numbered beats: messages, card states,
        a timeline per node. ``?release=<v>``: the last trace of that release; ``?id=<trace id>``;
        ``?since=<epoch ms>``: every event logged since then (at most 15 minutes back)."""
        backend = backend_of()
        if since:
            page = backend.story_window(since)  # on the loop: it reads the live fleet's state
        elif release or id:
            page = backend.find_trace(id, release).story_page()
        else:
            page = backend.trace.story_page()
        return Response(_json(page), media_type="application/json")

    @app.get("/api/traces")
    async def traces() -> dict[str, Any]:
        """The current and the last few traces (scenes and operator actions), newest first."""
        return {"traces": backend_of().trace_list()}

    @app.post("/api/release/demo")
    async def release_demo(body: dict[str, Any] | None = Body(default=None)) -> dict[str, Any]:
        """``{variant: good|price|bad, approve?}``: publish the next Mây Ngàn release (no files needed)."""
        return await backend_of().demo_release(body or {})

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

    @app.post("/api/chat")
    async def chat(body: dict[str, Any] = Body(...)) -> dict[str, Any]:
        question = str(body.get("question", "")).strip()
        session = str(body.get("session", "")).strip()[:64]
        if not question or not session:
            raise HTTPException(400, "question and session are required")
        if len(question) > 500:
            raise HTTPException(400, "question too long")
        return await backend_of().chat(question, session, int(body.get("min_index") or 0),
                                       str(body.get("gateway") or ""))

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
        """Build a package from the staged files and publish it as the next version (sim and live)."""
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
