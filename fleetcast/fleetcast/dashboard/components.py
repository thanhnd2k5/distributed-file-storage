"""The "Thành phần" page (``GET /api/components``, ``GET /api/components/{id}``).

Every component of the fleet in one place: the three origin nodes, the machines of each room,
the gateways, the validator and the language model the assistant uses. For each one: its
health (ổn / chậm / mất liên lạc / bị cô lập, from when the dashboard last heard it and the
isolation flags), the version it runs and what it holds.

The backend gathers a *raw* snapshot (``Backend.components_raw``: the frame plus what only the
backend can see, such as which chunks each origin holds); the functions here turn it into the
page's list and the detail of one component, the same way in sim and live mode.

Where the data comes from:

* origin inventory: sim reads each origin's chunk store; live asks ``Origin/HasChunks`` for the
  chunks of the versions Raft retains (the same question the leader's repair loop asks every
  round, so it pins nothing that is not already kept), at most once every two seconds and only
  while the page is open;
* where a machine's chunks came from: the ``chunk_stored`` events (``source``), with the origin
  node resolved from the origin's own ``chunk_served`` event;
* answers of an app host: its ``serve`` events; app state: ``app_load`` / ``app_unload`` /
  ``app_load_failed``;
* the model: sim has none (the mock assistant); live asks the llama.cpp server
  (``LLAMA_URL``, default ``http://llama:8080``) for ``/v1/models`` and ``/props``, and reads the
  GGUF header (``general.name``) when the file is readable from the dashboard.
"""

from __future__ import annotations

import os
import struct
from collections import defaultdict
from pathlib import Path
from typing import Any

from fleetcast.origin_client import origin_order

ORIGIN_SOURCE = "@origin"
PUSH_SOURCE = "@push"
KEEP_RECORDS = 200_000

HEALTH_WORD = {"ok": "Ổn", "slow": "Chậm", "lost": "Mất liên lạc", "cut": "Bị cô lập"}
STATE_WORD = {
    "uploaded": "đã tải lên", "trial": "đang thử", "approved": "đã duyệt", "committing": "đang chốt",
    "current": "hiện hành", "retired": "đã thay", "dead": "đã thu hồi",
}
GGUF_TYPES = {0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K",
              11: "Q3_K_S", 12: "Q3_K_M", 13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S",
              17: "Q5_K_M", 18: "Q6_K", 32: "BF16"}


# ------------------------------------------------------------------ records --
class ComponentRecords:
    """What the event stream says about each component (both modes feed it from ``on_event``)."""

    def __init__(self) -> None:
        self.sources: dict[str, dict[str, str]] = defaultdict(dict)  # machine -> chunk -> source
        self.served: dict[tuple[str, str], str] = {}  # (requester, chunk) -> origin that served it
        self.answers: dict[str, dict[str, Any]] = {}  # app host -> {user, shadow, last}
        self.app: dict[str, dict[str, Any]] = {}  # app host -> its last app event

    def on_event(self, event: dict[str, Any], origin_ids: Any) -> None:
        ev = event.get("ev")
        node = str(event.get("node") or "")
        if ev == "chunk_served":
            if len(self.served) > KEEP_RECORDS:
                self.served.clear()
            if node in origin_ids():
                self.served[(str(event.get("to") or ""), str(event.get("hash") or ""))] = node
        elif ev == "chunk_stored" and event.get("ok", True):
            source = str(event.get("source") or "")
            if source == "publisher" or node in origin_ids():
                return  # an origin storing an upload: the origin table shows those
            digest = str(event.get("hash") or "")
            if source == ORIGIN_SOURCE:
                source = self.served.pop((node, digest), ORIGIN_SOURCE)
            mine = self.sources[node]
            if len(mine) > KEEP_RECORDS // 8:
                mine.clear()
            mine[digest] = source
        elif ev == "serve":
            row = self.answers.setdefault(node, {"user": 0, "shadow": 0, "last": None})
            row["shadow" if event.get("shadow") else "user"] += 1
            row["last"] = event.get("ts")
        elif ev in ("app_load", "app_unload", "app_load_failed"):
            self.app[node] = {"ev": ev, "version": event.get("version"), "ts": event.get("ts"),
                              "error": str(event.get("error") or event.get("reason") or "")}


# ------------------------------------------------------------------- health --
def health(now: float, heard: float | None, *, period: float, cut: bool = False, slow: bool = False,
           rtt: float | None = None, misses: int = 0, why: str = "") -> dict[str, Any]:
    """ok / slow / lost / cut from the time the dashboard last heard the component (epoch s) and the
    number of its polls in a row that went unanswered (``misses``)."""
    age = None if heard is None else max(0.0, now - heard)
    ok_age, lost_age = max(1.5, 3 * period), max(5.0, 10 * period)
    if cut:
        state = "cut"
        why = why or "bị cắt khỏi mọi node khác"
    elif age is None or age > lost_age or misses >= 2:
        state = "lost"
        why = why or ("chưa nghe thấy lần nào" if age is None else "không trả lời")
    elif age > ok_age or slow or misses == 1 or (rtt is not None and rtt > 0.5):
        state = "slow"
        if not why:
            why = ("vừa lỡ một lần hỏi" if misses == 1 else
                   "trả lời chậm" if (rtt is not None and rtt > 0.5) else
                   "đang bị làm chậm" if slow else "trả lời trễ nhịp")
    else:
        state = "ok"
    return {"state": state, "word": HEALTH_WORD[state], "age_s": None if age is None else round(age, 1),
            "rtt_ms": None if rtt is None else round(rtt * 1000), "why": why if state != "ok" else ""}


# -------------------------------------------------------------------- model --
def _gguf_value(handle: Any, kind: int) -> Any:
    sizes = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i", 6: "<f", 7: "<?", 10: "<Q", 11: "<q",
             12: "<d"}

    def read(n: int) -> bytes:
        data = handle.read(n)
        if len(data) != n:
            raise EOFError
        return data

    if kind == 8:
        (n,) = struct.unpack("<Q", read(8))
        return read(n).decode("utf-8", "replace")
    if kind == 9:
        (inner,) = struct.unpack("<I", read(4))
        (count,) = struct.unpack("<Q", read(8))
        for _ in range(min(count, 1 << 20)):
            _gguf_value(handle, inner)
        return None
    fmt = sizes[kind]
    return struct.unpack(fmt, read(struct.calcsize(fmt)))[0]


def gguf_info(path: str | Path) -> dict[str, Any] | None:
    """``general.*`` facts from a GGUF header (name, size label, quantisation, context), or None."""
    try:
        with open(path, "rb") as handle:
            if handle.read(4) != b"GGUF":
                return None
            (version,) = struct.unpack("<I", handle.read(4))
            if version == 1:
                _, count = struct.unpack("<II", handle.read(8))
            else:
                _, count = struct.unpack("<QQ", handle.read(16))
            facts: dict[str, Any] = {}
            for _ in range(min(count, 256)):
                key = _gguf_value(handle, 8)
                (kind,) = struct.unpack("<I", handle.read(4))
                if key.startswith("tokenizer."):
                    break
                value = _gguf_value(handle, kind)
                if key.startswith("general.") or key.endswith(".context_length"):
                    facts[key] = value
    except (OSError, EOFError, KeyError, struct.error, ValueError):
        return None
    arch = facts.get("general.architecture")
    return {
        "name": facts.get("general.name") or facts.get("general.basename"),
        "arch": arch,
        "size_label": facts.get("general.size_label"),
        "quant": GGUF_TYPES.get(facts.get("general.file_type", -1)),
        "context": facts.get(f"{arch}.context_length") if arch else None,
        "bytes": os.path.getsize(path),
    }


def model_from_llama(models: dict[str, Any] | None, props: dict[str, Any] | None,
                     gguf: dict[str, Any] | None) -> dict[str, Any]:
    """The model card from llama.cpp's ``/v1/models`` and ``/props`` replies (and the GGUF header)."""
    data = ((models or {}).get("data") or [{}])[0] or {}
    meta = data.get("meta") or {}
    props = props or {}
    path = str(props.get("model_path") or data.get("id") or "")
    alias = str(props.get("model_alias") or "")
    name = (gguf or {}).get("name") or (alias if alias and "/" not in alias and not alias.endswith(".gguf")
                                        else "") or (Path(path).name if path else "")
    params = meta.get("n_params")
    return {
        "name": name or "không rõ",
        "file": Path(path).name if path else None,
        "path": path or None,
        "params": params,
        "size_label": (gguf or {}).get("size_label") or (f"{params / 1e9:.1f}B" if params else None),
        "quant": (gguf or {}).get("quant"),
        "bytes": meta.get("size") or (gguf or {}).get("bytes"),
        "context": meta.get("n_ctx_train") or (gguf or {}).get("context"),
        "slots": props.get("total_slots"),
    }


# --------------------------------------------------------------- inventory --
def chunk_index(manifests: dict[int, dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    """chunk -> every (version, file, index) that uses it, oldest version first."""
    out: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for version in sorted(manifests):
        manifest = manifests[version] or {}
        chunks = list(manifest.get("chunks") or [])
        position = {digest: i for i, digest in enumerate(chunks)}
        files: dict[str, str] = {}
        for entry in manifest.get("files") or []:
            for digest in entry.get("chunks") or []:
                files.setdefault(digest, str(entry.get("path") or ""))
        for digest in dict.fromkeys(chunks):
            out[digest].append({"version": version, "index": position[digest], "file": files.get(digest, "")})
    return out


def _sizes(manifests: dict[int, dict[str, Any]]) -> dict[str, int]:
    sizes: dict[str, int] = {}
    for manifest in manifests.values():
        for digest, size in ((manifest or {}).get("sizes") or {}).items():
            sizes[digest] = int(size)
    return sizes


def _lifecycle(raw: dict[str, Any]) -> dict[int, dict[str, Any]]:
    raft = (raw.get("frame") or {}).get("raft") or {}
    return {int(v["version"]): v for v in raft.get("versions") or []}


def _label(raw: dict[str, Any], version: int | None) -> str:
    if not version:
        return "—"
    info = _lifecycle(raw).get(int(version)) or {}
    return str(info.get("label") or f"v{version}")


def _origin_held(raw: dict[str, Any], origin: str) -> set[str] | None:
    store = (raw.get("origin_store") or {}).get(origin)
    return None if store is None else set(store)


def origin_summary(raw: dict[str, Any], origin_id: str) -> dict[str, Any]:
    held = _origin_held(raw, origin_id)
    manifests = raw.get("manifests") or {}
    ids = raw.get("origin_ids") or []
    sizes = _sizes(manifests)
    known = chunk_index(manifests)
    out: dict[str, Any] = {"chunks": None, "bytes": None, "home": None, "away": None, "missing_home": None,
                           "unknown": None}
    if held is None:
        return out
    retained = set(raw.get("retained_chunks") or [])
    home = {d for d in held if origin_id in origin_order(d, ids)[:2]}
    out.update(
        chunks=len(held),
        bytes=sum(sizes.get(d, 0) for d in held),
        home=len(home),
        away=len(held) - len(home),
        missing_home=sum(1 for d in retained if origin_id in origin_order(d, ids)[:2] and d not in held),
        unknown=sum(1 for d in held if d not in known),
    )
    return out


# --------------------------------------------------------------------- list --
def _sections(raw: dict[str, Any]) -> list[dict[str, Any]]:
    spec = raw["spec"]
    rooms = [{"id": f"room:{group}", "title": f"Phòng {group}", "trial": group == spec.trial_group,
              "items": [n.id for n in members]} for group, members in spec.groups.items()]
    checks = ([spec.validator.id] if spec.validator else []) + ["llm"]
    return ([{"id": "origins", "title": "Kho gốc", "items": spec.origin_ids()}] + rooms +
            [{"id": "gateways", "title": "Cổng", "items": [g.id for g in spec.gateways]},
             {"id": "checks", "title": "Kiểm định và trợ lý", "items": checks}])


def _health_of(raw: dict[str, Any], node: str, *, cut: bool = False, slow: bool = False,
               why: str = "") -> dict[str, Any]:
    return health(raw["now"], (raw.get("heard") or {}).get(node), period=raw.get("period", 0.5),
                  cut=cut, slow=slow or node in (raw.get("slow") or ()), rtt=(raw.get("rtt") or {}).get(node),
                  misses=(raw.get("missed") or {}).get(node, 0), why=why)


def _room_leaders(raw: dict[str, Any]) -> dict[str, str]:
    raft = (raw.get("frame") or {}).get("raft") or {}
    return {r["room"]: r.get("leader") or "" for r in raft.get("rooms") or []}


def _peer(raw: dict[str, Any], node: str) -> dict[str, Any]:
    return next((p for p in (raw.get("frame") or {}).get("peers") or [] if p.get("id") == node), {})


def _newest_progress(peer: dict[str, Any]) -> tuple[int, int, int] | None:
    progress = peer.get("progress") or {}
    if not progress:
        return None
    version = max(int(v) for v in progress)
    have, total = progress[str(version)]
    return version, int(have), int(total)


def list_item(raw: dict[str, Any], node: str) -> dict[str, Any]:
    frame = raw.get("frame") or {}
    spec = raw["spec"]
    if node in spec.origin_ids():
        info = next((o for o in frame.get("origins") or [] if o.get("id") == node), {})
        inv = origin_summary(raw, node)
        why = "" if info.get("alive") else "không trả lời"
        badges = ["Leader Raft"] if info.get("leader") else []
        return {"id": node, "kind": "origin", "name": node, "version": None,
                "health": _health_of(raw, node, cut=bool(info.get("cut")), why=why),
                "line": f"Raft #{info.get('commit') or 0}",
                "metric": f"{inv['chunks']} khối" if inv["chunks"] is not None else "chưa đếm khối",
                "badges": badges}
    if spec.validator and node == spec.validator.id:
        validator = frame.get("validator") or {}
        hold = frame.get("hold") or {}
        badges = (["Đang giữ phán quyết"] if hold.get("waiting") else
                  ["Dừng sau giám khảo"] if hold.get("on") else [])
        return {"id": node, "kind": "validator", "name": "Validator", "version": None,
                "health": _health_of(raw, node, cut=bool(validator.get("cut"))),
                "line": f"Giám khảo {validator.get('judge_kind') or validator.get('judge') or '—'}",
                "metric": _last_verdict_text(frame), "badges": badges}
    if node == "llm":
        llm = raw.get("llm") or {}
        model = llm.get("model") or {}
        return {"id": "llm", "kind": "llm", "name": "Mô hình", "version": None,
                "health": llm.get("health") or _health_of(raw, "llm"),
                "line": llm.get("engine_word") or "", "metric": model.get("name") or "—", "badges": []}
    gateway = next((g for g in frame.get("gateways") or [] if g.get("id") == node), None)
    if gateway is not None:
        delivered = gateway.get("delivered")
        return {"id": node, "kind": "gateway", "name": node, "version": gateway.get("current") or None,
                "health": _health_of(raw, node, cut=bool(gateway.get("cut"))),
                "line": f"Raft #{gateway.get('current_index') or 0}",
                "metric": f"{delivered or 0} câu",
                "badges": ["Có bản thử"] if gateway.get("trial") else []}
    peer = _peer(raw, node)
    group = spec.group_of(node)
    leader = _room_leaders(raw).get(group) == node
    badges = (["Trưởng phòng"] if leader else []) + (["Cách ly"] if peer.get("quarantined") else [])
    newest = _newest_progress(peer)
    if newest and newest[1] < newest[2]:
        metric = f"v{newest[0]} {newest[1]}/{newest[2]} khối"
    elif peer.get("alive") is False and not peer.get("active"):
        metric = "đã tắt"
    else:
        metric = "đủ khối"
    return {"id": node, "kind": "app" if peer.get("app") else "machine", "name": node,
            "version": peer.get("active") or None,
            "health": _health_of(raw, node, cut=bool(peer.get("cut")),
                                 slow=bool(peer.get("slow") or peer.get("stalled")),
                                 why="đang đứng (stall)" if peer.get("stalled") else ""),
            "line": "Máy chạy trợ lý" if peer.get("app") else "Máy thường",
            "metric": metric, "badges": badges}


def _last_verdict(frame: dict[str, Any]) -> dict[str, Any] | None:
    for release in frame.get("releases") or []:
        judge = release.get("judge") or {}
        if judge.get("verdict"):
            return {"version": release.get("version"), "label": release.get("label"),
                    "verdict": judge.get("verdict"), "passed": judge.get("passed"), "of": judge.get("of"),
                    "by": judge.get("by"), "reason": judge.get("reason") or ""}
    return None


def _last_verdict_text(frame: dict[str, Any]) -> str:
    verdict = _last_verdict(frame)
    if verdict is None:
        return "chưa chấm bản nào"
    word = "đạt" if verdict["verdict"] == "pass" else "trượt"
    score = f" {verdict['passed']}/{verdict['of']}" if verdict.get("of") else ""
    return f"{verdict['label']} {word}{score}"


def build_list(raw: dict[str, Any]) -> dict[str, Any]:
    sections = _sections(raw)
    items = {node: list_item(raw, node) for section in sections for node in section["items"]}
    counts: dict[str, int] = defaultdict(int)
    for item in items.values():
        counts[item["health"]["state"]] += 1
    frame = raw.get("frame") or {}
    raft = frame.get("raft") or {}
    return {"mode": raw["mode"], "now": round(raw["now"] * 1000), "current": raft.get("current") or 0,
            "trial": raft.get("trial") or 0, "leader": raft.get("leader"), "sections": sections,
            "items": items, "counts": dict(counts), "scope": raw.get("store_scope")}


# ------------------------------------------------------------------- detail --
def _origin_detail(raw: dict[str, Any], node: str, version: int | None) -> dict[str, Any]:
    frame = raw.get("frame") or {}
    info = next((o for o in frame.get("origins") or [] if o.get("id") == node), {})
    manifests = raw.get("manifests") or {}
    ids = raw.get("origin_ids") or []
    known = chunk_index(manifests)
    sizes = _sizes(manifests)
    held = _origin_held(raw, node)
    lifecycle = _lifecycle(raw)
    rows = []
    for digest in sorted(held or (), key=lambda d: (known[d][0]["version"], known[d][0]["index"])
                         if d in known else (1 << 30, 0)):
        if digest not in known:
            continue
        rows.append({"hash": digest, "bytes": sizes.get(digest),
                     "home": node in origin_order(digest, ids)[:2], "uses": known[digest]})
    versions = [{"version": v, "label": _label(raw, v), "state": (lifecycle.get(v) or {}).get("state")}
                for v in sorted(manifests, reverse=True)]
    current = int((frame.get("raft") or {}).get("current") or 0)
    target = version if version in manifests else (current if current in manifests else
                                                     max(manifests, default=0))
    placement = None
    if target:
        manifest = manifests[target]
        files: dict[str, str] = {}
        for entry in manifest.get("files") or []:
            for digest in entry.get("chunks") or []:
                files.setdefault(digest, str(entry.get("path") or ""))
        stores = {o: _origin_held(raw, o) for o in ids}
        chunks = []
        for i, digest in enumerate(manifest.get("chunks") or []):
            chunks.append({"index": i, "hash": digest, "file": files.get(digest, ""),
                           "bytes": sizes.get(digest), "home": origin_order(digest, ids)[:2],
                           "held": [o for o in ids if stores[o] is not None and digest in stores[o]]})
        placement = {"version": target, "label": _label(raw, target),
                     "state": (lifecycle.get(target) or {}).get("state"), "origins": ids,
                     "known": [o for o in ids if stores[o] is not None], "chunks": chunks}
    extra = (raw.get("origin_info") or {}).get(node) or {}
    return {
        "facts": {"role": info.get("role") or "down", "leader": bool(info.get("leader")),
                  "term": info.get("term"), "commit": info.get("commit"), "applied": extra.get("applied"),
                  "alive": bool(info.get("alive")), "cut": bool(info.get("cut"))},
        "inventory": {**origin_summary(raw, node), "scope": raw.get("store_scope"),
                      "as_of": (raw.get("origin_store_at") or {}).get(node)},
        "rows": rows, "versions": versions, "placement": placement,
    }


def _source_kind(source: str, node: str, spec: Any, origin_ids: list[str]) -> str:
    if source in origin_ids or source == ORIGIN_SOURCE:
        return "origin"
    if source == PUSH_SOURCE:
        return "push"
    return "room" if spec.group_of(source) == spec.group_of(node) else "relay"


def _machine_detail(raw: dict[str, Any], node: str, records: ComponentRecords) -> dict[str, Any]:
    spec = raw["spec"]
    peer = _peer(raw, node)
    extra = (raw.get("peer_extra") or {}).get(node) or {}
    manifests = raw.get("manifests") or {}
    lifecycle = _lifecycle(raw)
    origin_ids = raw.get("origin_ids") or []
    progress = peer.get("progress") or {}
    loaded = set(peer.get("loaded") or [])
    dead = set(peer.get("dead") or [])
    complete = set(extra.get("complete") or [])
    sources = records.sources.get(node) or {}
    held = extra.get("held")
    numbers = {int(v) for v in progress} | loaded | dead
    if peer.get("active"):
        numbers.add(int(peer["active"]))
    versions = []
    for v in sorted(numbers, reverse=True):
        have, total = (progress.get(str(v)) or [None, None])
        manifest = manifests.get(v) or {}
        chunks = list(dict.fromkeys(manifest.get("chunks") or []))
        if total is None and chunks:
            total = len(chunks)
        breakdown: dict[str, int] = defaultdict(int)
        by_origin: dict[str, int] = defaultdict(int)
        counted = 0
        for digest in chunks:
            source = sources.get(digest)
            if source is None or (held is not None and digest not in held):
                continue
            kind = _source_kind(source, node, spec, origin_ids)
            breakdown[kind] += 1
            if kind == "origin":
                by_origin[source if source in origin_ids else "?"] += 1
            counted += 1
        if have is not None:
            breakdown["unknown"] = max(0, int(have) - counted)
        versions.append({
            "version": v, "label": _label(raw, v), "state": (lifecycle.get(v) or {}).get("state"),
            "have": have, "total": total,
            "complete": v in complete or (have is not None and bool(total) and have >= total),
            "active": v == peer.get("active"), "loaded": v in loaded, "dead": v in dead,
            "sources": dict(breakdown), "origins": dict(by_origin),
        })
    group = spec.group_of(node)
    out = {
        "facts": {"room": group, "trial_room": group == spec.trial_group,
                  "room_leader": _room_leaders(raw).get(group) == node, "follows": peer.get("leader"),
                  "app": bool(peer.get("app")), "active": peer.get("active") or 0,
                  "loaded": sorted(loaded), "dead": sorted(dead),
                  "quarantined": bool(peer.get("quarantined")),
                  "cut": bool(peer.get("cut")), "alive": bool(peer.get("alive")),
                  "assign_index": peer.get("assign_index"), "view_index": extra.get("view_index")},
        "versions": versions,
    }
    if peer.get("app"):
        answers = records.answers.get(node) or {"user": 0, "shadow": 0, "last": None}
        llm = raw.get("llm") or {}
        out["app"] = {"loaded": sorted(loaded), "answers": answers, "last_event": records.app.get(node),
                      "engine": llm.get("app_engine"), "engine_word": llm.get("app_engine_word"),
                      "model": llm.get("model") if llm.get("app_engine") == "llama.cpp" else None}
    return out


def build_detail(raw: dict[str, Any], node: str, records: ComponentRecords,
                 version: int | None = None) -> dict[str, Any] | None:
    listing = build_list(raw)
    item = listing["items"].get(node)
    if item is None:
        return None
    frame = raw.get("frame") or {}
    out: dict[str, Any] = {"item": item, "mode": raw["mode"], "now": listing["now"],
                           "current": listing["current"], "trial": listing["trial"]}
    kind = item["kind"]
    if kind == "origin":
        out["origin"] = _origin_detail(raw, node, version)
    elif kind in ("machine", "app"):
        out["machine"] = _machine_detail(raw, node, records)
    elif kind == "gateway":
        gateway = next((g for g in frame.get("gateways") or [] if g.get("id") == node), {})
        out["gateway"] = {k: gateway.get(k) for k in ("current", "current_index", "trial", "delivered",
                                                         "mirrored", "ready", "cut")}
    elif kind == "validator":
        validator = frame.get("validator") or {}
        out["validator"] = {
            "judge": validator.get("judge"), "judge_kind": validator.get("judge_kind"),
            "remote": validator.get("remote"), "blocked": validator.get("blocked"),
            "signs": validator.get("signs"), "hold": frame.get("hold") or {},
            "last_verdict": _last_verdict(frame),
            "errors": {k: v for k, v in (validator.get("errors") or {}).items() if v},
            "in_trial": listing["trial"] or None,
        }
    elif kind == "llm":
        out["llm"] = raw.get("llm") or {}
    return out
