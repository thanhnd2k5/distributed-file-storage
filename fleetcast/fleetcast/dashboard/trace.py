"""What happened during one demo scene, for the Demo screen's trace and log.

A scene run starts a fresh ``SceneTrace``; the sim backend then feeds it every event
(``on_event``), every narration step (``step``) and every fleet rebuild (``new_fleet``).
The last trace is kept after its scene ends. It holds

* ``records``: ordered, numbered by ``seq`` and capped at ``MAX_RECORDS``, so a client
  pages with ``GET /api/trace?since=<seq>``: narration steps, each Raft log entry once
  (with the lifecycle state it gives the version), barrier votes and decisions, the
  judge's steps, version switches, revocations, faults, gateway views and blocked replies;
* ``spans``: aggregates that grow while the scene runs, so no single chunk is stored:
  chunks a machine received per version (first and last time, count, bytes, sources, the
  time it had them all), chunks the origin served per version, uploads into each origin
  node, user and shadow replies per gateway and version.

Times in records and spans are seconds since the scene started; ``started`` and
``ended`` are on the backend clock of ``frame["t"]``.

Besides scenes (``kind="scene"``), the dashboard records operator actions the same way
(``kind`` ``release``: a publish, approval, revocation or rollback, with its ``version``;
``fault``: an isolation or heal; ``window``: ``GET /api/story?since=``). In live mode the
events come from tailed log files, late and in batches: with ``epoch_ms`` a trace times
every event by its own ``ts`` and drops events logged before it started.

It also feeds a ``Story`` (``fleetcast.dashboard.story``): the same events as numbered beats of
messages and card states, for the Demo screen's "Giải thích" mode (``GET /api/story``).
"""

from __future__ import annotations

from collections import deque
from collections.abc import Callable
from itertools import islice
from typing import Any

from fleetcast.dashboard.story import CMD_WORDS, Story, _reason
from fleetcast.peer import ORIGIN, PUSH

MAX_RECORDS = 3000
SOURCE_KIND = {ORIGIN: "origin", PUSH: "push", "publisher": "upload"}
SOURCE_WORDS = {ORIGIN: "kho gốc", PUSH: "trưởng phòng", "publisher": "người phát hành"}
SIGNED_WORDS = {"current": "thông báo bản hiện hành", "manifest": "manifest"}


def _vs(version: Any) -> str:
    return f"v{version}" if version else "?"


def _at(index: Any) -> str:
    return f" (Raft chốt ở mục #{index})" if index else ""


def _raft_state(cmd: str, result: dict[str, Any]) -> str | None:
    """The lifecycle state a Raft command gives its version (None: not a version step)."""
    if cmd == "create_version":
        return "uploaded"
    if cmd == "set_trial":
        return "trial"
    if cmd in ("verdict", "approve"):
        return "approved" if result.get("verdict") == "pass" else "dead"
    if cmd == "revoke":
        return "dead"
    if cmd == "tpc_start":
        return "committing"
    if cmd == "tpc_decide":
        return "current" if result.get("decision") == "commit" else "abort"
    return None


class SceneTrace:
    """Records of the running (or last) scene; see the module docstring."""

    def __init__(self) -> None:
        self.id = 0
        self.n: int | None = None
        self.kind = "scene"
        self.version = 0
        self.epoch_ms: float | None = None
        self._event_t: float | None = None
        self.title = ""
        self.pace = "normal"
        self.status = "idle"
        self.active = False
        self.started: float | None = None
        self.ended: float | None = None
        self.seq = 0
        self.steps = 0
        self.records: deque[dict[str, Any]] = deque(maxlen=MAX_RECORDS)
        self.spans: dict[str, dict[str, Any]] = {}
        self.raft_seen: set[int] = set()
        self.once: set[tuple[Any, ...]] = set()
        self._now: Callable[[], float] = lambda: 0.0
        self._version_of: Callable[[str], int | None] = lambda digest: None
        self._manifest_of: Callable[[int], dict[str, Any] | None] = lambda version: None
        self._chunk_numbers: dict[int, tuple[dict[str, int], int]] = {}
        self._lane_of: Callable[[str], str] = lambda node: "fleet"
        self.story = Story({})

    # ------------------------------------------------------------ control --
    def start(self, n: int, title: str, pace: str, now: Callable[[], float],
              version_of: Callable[[str], int | None], lane_of: Callable[[str], str],
              topology: dict[str, Any] | None = None,
              snapshot: dict[str, dict[str, Any]] | None = None, kind: str = "scene",
              version: int = 0, epoch_ms: float | None = None,
              manifest_of: Callable[[int], dict[str, Any] | None] | None = None) -> None:
        self.id += 1
        self.n, self.title, self.pace = n, title, pace
        self.kind, self.version, self.epoch_ms = kind, int(version or 0), epoch_ms
        self.status, self.active = "running", True
        self._now, self._version_of, self._lane_of = now, version_of, lane_of
        self._manifest_of = manifest_of or (lambda version: None)
        self._chunk_numbers = {}
        self.started, self.ended = now(), None
        self.seq = self.steps = 0
        self.records.clear()
        self.spans.clear()
        self.raft_seen.clear()
        self.once.clear()
        self.story = Story(topology or {}, snapshot, version_of=self._story_version, pace=pace,
                           place_of=self._story_place)

    def _story_version(self, digest: str) -> int | None:
        try:
            return self._version_of(digest)
        except Exception:  # noqa: BLE001 - a trace must never break event delivery
            return None

    def _story_place(self, digest: str) -> tuple[int, int] | None:
        """A chunk's number (from 1) in the manifest of the version that introduced it, and that
        manifest's chunk count: the timeline's "khối 4/9". None while the manifest is unknown."""
        version = self._story_version(digest)
        if not version:
            return None
        known = self._chunk_numbers.get(version)
        if known is None or digest not in known[0]:
            try:
                manifest = self._manifest_of(version)
            except Exception:  # noqa: BLE001
                manifest = None
            chunks = list((manifest or {}).get("chunks") or [])
            if not chunks:
                return None
            known = ({d: i + 1 for i, d in enumerate(chunks)}, len(chunks))
            self._chunk_numbers[version] = known
        number = known[0].get(digest)
        return (number, known[1]) if number else None

    def stop(self, status: str) -> None:
        if not self.active:
            return
        self.active = False
        self.status = status
        self.ended = self._now()

    def new_fleet(self, topology: dict[str, Any] | None = None) -> None:
        """A scene rebuilt the fleet: Raft indexes start again from 1."""
        self.raft_seen.clear()
        if self.active:
            self._add("raft", "fleet_reset", "", "Dựng đội máy mới: log Raft đánh số lại từ mục #1")
            self.story.reset_fleet(self._t(), topology)

    def mark(self, what: str) -> None:
        """``ff_start`` / ``ff_end``: a scene fast-forwards its set-up (rate limits off meanwhile)."""
        if self.active:
            self.story.mark(self._t(), what)

    # -------------------------------------------------------------- views --
    def head(self) -> dict[str, Any]:
        """The small part every frame carries: enough to know when to page."""
        return {"id": self.id, "n": self.n, "status": self.status, "seq": self.seq,
                "started": self.started, "ended": self.ended, "pace": self.pace,
                "kind": self.kind, "version": self.version, "title": self.title}

    def page(self, since: int = 0) -> dict[str, Any]:
        """Records with ``seq > since`` (all kept ones for 0) plus every span."""
        first = self.records[0]["seq"] if self.records else self.seq + 1
        skip = min(max(0, since - first + 1), len(self.records))
        return {
            "id": self.id, "n": self.n, "title": self.title, "status": self.status, "pace": self.pace,
            "kind": self.kind, "version": self.version,
            "started": self.started, "ended": self.ended, "seq": self.seq, "first": first,
            "records": list(islice(self.records, skip, None)),
            "spans": [dict(span, src=dict(span["src"])) for span in self.spans.values()],
        }

    def story_page(self) -> dict[str, Any]:
        """The scene as beats (see ``fleetcast.dashboard.story``), plus the trace head."""
        now = self._t() if self.active else (round((self.ended or 0) - (self.started or 0), 3)
                                              if self.started is not None else 0.0)
        return {"id": self.id, "n": self.n, "title": self.title, "status": self.status, "pace": self.pace,
                "kind": self.kind, "version": self.version,
                "started": self.started, "ended": self.ended, "now": now, "rev": self.story.rev,
                **self.story.build()}

    # ------------------------------------------------------------- inputs --
    def step(self, entry: dict[str, Any]) -> None:
        """A narration line (``scene.log`` entry: text and an optional short ``head``)."""
        if not self.active:
            return
        self.steps += 1
        extra: dict[str, Any] = {"k": self.steps}
        if entry.get("head"):
            extra["head"] = str(entry["head"])
        record = self._add("step", "say", "", str(entry.get("text", "")), **extra)
        self.story.step(self.steps, record["t"], str(entry.get("head") or ""), record["text"])

    def on_event(self, event: dict[str, Any]) -> None:
        if not self.active:
            return
        if self.epoch_ms is not None and event.get("ts") is not None:
            offset = (float(event["ts"]) - self.epoch_ms) / 1000
            if offset < -0.5:
                return  # logged before this trace started (live logs arrive late)
            self._event_t = round(max(0.0, offset), 3)
        try:
            self._on_event(event)
        finally:
            self._event_t = None

    def _on_event(self, event: dict[str, Any]) -> None:
        ev = event.get("ev", "")
        node = str(event.get("node", "?"))
        try:
            self.story.feed(event, self._t())
        except Exception:  # noqa: BLE001 - the story must never break event delivery
            pass
        if ev == "chunk_stored":
            if event.get("ok", True):
                self._chunk(node, event)
            return
        if ev in ("user_reply", "shadow_reply"):
            kind = "replies" if ev == "user_reply" else "shadow"
            self._grow(f"{node}|{event.get('version') or 0}|{kind}", kind, "gateway", node,
                       int(event.get("version") or 0))
            return
        if ev == "raft_commit":
            self._raft(node, event)
            return
        handler = getattr(self, f"_ev_{ev}", None)
        if handler is not None:
            handler(node, event)

    # ------------------------------------------------------------ helpers --
    def _t(self) -> float:
        if self._event_t is not None:
            return self._event_t
        return round(self._now() - (self.started or 0.0), 3)

    def _add(self, lane: str, ev: str, node: str, text: str, **extra: Any) -> dict[str, Any]:
        self.seq += 1
        record = {"seq": self.seq, "t": self._t(), "lane": lane, "ev": ev, "node": node, "text": text}
        record.update({k: v for k, v in extra.items() if v not in (None, "", [])})
        self.records.append(record)
        return record

    def _lane(self, node: str) -> str:
        try:
            return self._lane_of(node) or "fleet"
        except Exception:  # noqa: BLE001 - a trace must never break event delivery
            return "fleet"

    def _grow(self, key: str, kind: str, lane: str, node: str, version: int,
              size: int = 0, source: str = "") -> dict[str, Any]:
        t = self._t()
        span = self.spans.get(key)
        if span is None:
            span = {"key": key, "kind": kind, "lane": lane, "node": node, "version": version,
                    "t0": t, "t1": t, "count": 0, "bytes": 0, "src": {}, "done": None}
            self.spans[key] = span
        span["t1"] = t
        span["count"] += 1
        span["bytes"] += size
        if source:
            span["src"][source] = span["src"].get(source, 0) + 1
        return span

    def _chunk(self, node: str, event: dict[str, Any]) -> None:
        source = event.get("source") or ""
        kind = SOURCE_KIND.get(source, "peer")
        try:
            version = int(self._version_of(event.get("hash", "")) or 0)
        except Exception:  # noqa: BLE001
            version = 0
        size = int(event.get("bytes", 0) or 0)
        if kind == "upload":  # the publisher's upload into an origin node (W = 2)
            self._grow(f"{node}|{version}|upload", "upload", "origin", node, version, size, kind)
            return
        self._grow(f"{node}|{version}|chunks", "chunks", self._lane(node), node, version, size, kind)
        if kind == "origin":
            self._grow(f"@origin|{version}|serve", "serve", "origin", "@origin", version, size, kind)

    # --------------------------------------------------------------- raft --
    def _raft(self, node: str, event: dict[str, Any]) -> None:
        index = event.get("index")
        if not isinstance(index, int) or index in self.raft_seen or event.get("rejected"):
            return
        self.raft_seen.add(index)  # one record per log entry, not one per origin node
        result = event.get("result") or {}
        cmd = str(event.get("cmd") or "")
        if cmd == "noop" or result.get("duplicate") or result.get("unchanged"):
            return
        version = event.get("version") or result.get("version")
        state = _raft_state(cmd, result)
        txid = result.get("txid")
        head = f"Raft chốt mục #{index}: "
        also: list[str] = []
        ids: list[str] = []
        if cmd == "create_version":
            text, also = head + f"ghi nhận {_vs(version)} đã tải lên kho gốc", ["origin"]
        elif cmd == "set_trial":
            text = head + f"đưa {_vs(version)} vào phòng thử"
        elif cmd == "verdict":
            word = "ĐẠT, được duyệt" if state == "approved" else "TRƯỢT, bị thu hồi"
            text, also, ids = head + f"{_vs(version)} {word}", ["judge"], ["validator"]
        elif cmd == "approve":
            text, also = head + f"duyệt tay {_vs(version)}", ["judge"]
        elif cmd == "revoke":
            text = head + f"người vận hành thu hồi {_vs(version)}"
        elif cmd == "tpc_start":
            text, also = head + f"mở rào hỏi các máy đã sẵn sàng chạy {_vs(version)} chưa", ["tpc"]
        elif cmd == "tpc_decide":
            also = ["tpc"]
            if state == "current":
                text = head + f"CHỐT {_vs(version)} làm bản hiện hành"
            else:
                ids = list(result.get("quarantined") or [])
                text = head + "HỦY rào, giữ bản đang chạy" + (f"; cách ly {', '.join(ids)}" if ids else "")
        elif cmd == "members":
            group, leader = result.get("group", ""), result.get("leader", "")
            ids = [leader] if leader else []
            live = len(result.get("live") or [])
            text = head + f"trưởng phòng {group} là {leader or 'chưa có ai'} ({live} máy còn sống)"
            also = [f"room:{group}"] if group else []
        elif cmd == "unquarantine":
            target = result.get("node", "")
            text, ids = head + f"gỡ cách ly {target}", [target] if target else []
            also = [self._lane(target)] if target else []
        else:
            text = head + CMD_WORDS.get(cmd, cmd)
        self._add("raft", "raft_commit", node, text, index=index, cmd=cmd, version=version, state=state,
                  txid=txid, group=result.get("group"), decision=result.get("decision"),
                  also=also, ids=ids)

    # ------------------------------------------------------------- events --
    def _ev_raft_leader(self, node: str, e: dict[str, Any]) -> None:
        self._add("raft", "raft_leader", node,
                  f"{node} thắng cử, thành leader Raft (nhiệm kỳ {e.get('term')})",
                  term=e.get("term"), ids=[node])

    def _ev_publish(self, node: str, e: dict[str, Any]) -> None:
        version = int(e.get("version") or 0)
        for key, span in list(self.spans.items()):  # uploads arrive before the manifest names them
            if span["kind"] == "upload" and not span["version"] and version:
                self.spans.pop(key)
                span["version"] = version
                span["key"] = f"{span['node']}|{version}|upload"
                self.spans[span["key"]] = span
        self._add("origin", "publish", node,
                  f"{node} nhận manifest đã ký của {_vs(version)} ({e.get('chunks')} khối)",
                  version=version, ids=[node])

    def _ev_upload_interrupted(self, node: str, e: dict[str, Any]) -> None:
        self._add("origin", "upload_interrupted", node, "Người phát hành mất kết nối giữa lúc tải lên",
                  version=e.get("version"))

    def _ev_room_assigned(self, node: str, e: dict[str, Any]) -> None:
        group, leader = e.get("group", ""), e.get("leader", "")
        live = list(e.get("live") or [])
        self._add(f"room:{group}", "room_assigned", node,
                  f"Trưởng phòng {group} là {leader or 'chưa có ai'} ({len(live)} máy còn sống)",
                  group=group, leader=leader, ids=[leader] if leader else [])

    def _ev_version_complete(self, node: str, e: dict[str, Any]) -> None:
        lane = self._lane(node)
        for version in e.get("versions") or []:
            span = self.spans.get(f"{node}|{version}|chunks")
            if span is not None and span["done"] is None:
                span["done"] = self._t()
            self._add(lane, "version_complete", node, f"{node} đã có đủ khối của {_vs(version)}",
                      version=version, ids=[node])

    def _ev_version_switch(self, node: str, e: dict[str, Any]) -> None:
        old, new, index = e.get("from"), e.get("to"), e.get("raft_index")
        text = f"{node} chuyển sang {_vs(new)}" + (f", thay {_vs(old)}" if old else "") + _at(index)
        self._add(self._lane(node), "version_switch", node, text, version=new, previous=old,
                  index=index, reason=e.get("reason"), ids=[node])

    def _ev_app_load(self, node: str, e: dict[str, Any]) -> None:
        role, v = e.get("role", ""), _vs(e.get("version"))
        text = {
            "trial": f"{node} nạp {v} chạy song song để thử",
            "prepare": f"{node} nạp sẵn {v}, chưa trả lời khách",
            "active": f"{node} nạp {v} và bắt đầu trả lời khách",
            "restart": f"{node} nạp lại {v} sau khi khởi động",
        }.get(str(role), f"{node} nạp {v}")
        self._add(self._lane(node), "app_load", node, text, version=e.get("version"), role=role, ids=[node])

    def _ev_app_unload(self, node: str, e: dict[str, Any]) -> None:
        why = {"revoked": " vì bị thu hồi", "retention": " vì đã có bản mới hơn"}.get(
            str(e.get("reason")), "")
        self._add(self._lane(node), "app_unload", node, f"{node} gỡ {_vs(e.get('version'))}{why}",
                  version=e.get("version"), reason=e.get("reason"), ids=[node])

    def _ev_app_load_failed(self, node: str, e: dict[str, Any]) -> None:
        self._add(self._lane(node), "app_load_failed", node, f"{node} nạp {_vs(e.get('version'))} bị lỗi",
                  version=e.get("version"), ids=[node])

    def _ev_revocation_received(self, node: str, e: dict[str, Any]) -> None:
        self._add(self._lane(node), "revocation_received", node,
                  f"{node} nhận tin {_vs(e.get('version'))} bị thu hồi{_at(e.get('raft_index'))}",
                  version=e.get("version"),
                  index=e.get("raft_index"), ids=[node])

    def _ev_leader_follow(self, node: str, e: dict[str, Any]) -> None:
        if not e.get("previous"):
            return  # first assignment after start: the Raft members entry shows it
        leader = e.get("leader")
        text = (f"{node} bắt đầu làm trưởng phòng {self._room(node)}" if leader == node
                else f"{node} nhận {leader} làm trưởng phòng {self._room(node)}")
        self._add(self._lane(node), "leader_follow", node, text + _at(e.get("assign_index")),
                  index=e.get("assign_index"), ids=[node])

    def _room(self, node: str) -> str:
        lane = self._lane(node)
        return lane.split(":", 1)[1] if lane.startswith("room:") else ""

    def _first(self, *key: Any) -> bool:
        """True the first time ``key`` is seen in this trace (refusals repeat every sync)."""
        if key in self.once:
            return False
        self.once.add(key)
        return True

    def _ev_stale_leader_ignored(self, node: str, e: dict[str, Any]) -> None:
        if self._first("stale", node, e.get("assign_index")):
            self._add(self._lane(node), "stale_leader_ignored", node,
                      f"{node} bỏ qua phân công trưởng phòng cũ ở mục #{e.get('assign_index')}", ids=[node])

    def _ev_downgrade_refused(self, node: str, e: dict[str, Any]) -> None:
        if self._first("downgrade", node, e.get("offered")):
            self._add(self._lane(node), "downgrade_refused", node,
                      f"{node} từ chối quay về bản cũ hơn {_vs(e.get('offered'))}", ids=[node])

    def _ev_chunk_rejected(self, node: str, e: dict[str, Any]) -> None:
        source = str(e.get("source") or "")
        ids = [node] + ([source] if source and not source.startswith("@") else [])
        who = SOURCE_WORDS.get(source, source)
        self._add(self._lane(node), "chunk_rejected", node,
                  f"{node} loại một khối hỏng từ {who}: mã băm không khớp",
                  ids=ids)

    def _ev_quarantined(self, node: str, e: dict[str, Any]) -> None:
        target = e.get("target", "")
        self._add(self._lane(target), "quarantined", node, f"Raft cách ly {target} để không chặn cả đội",
                  txid=e.get("txid"),
                  ids=[target])

    def _ev_quarantine_lifted(self, node: str, e: dict[str, Any]) -> None:
        target = e.get("target", "")
        self._add(self._lane(target), "quarantine_lifted", node, f"Gỡ cách ly {target}", ids=[target])

    def _ev_node_killed(self, node: str, e: dict[str, Any]) -> None:
        target = e.get("target", "")
        self._add(self._lane(target), "node_killed", target, f"Tắt {target}", fault=True, ids=[target])

    def _ev_node_restarted(self, node: str, e: dict[str, Any]) -> None:
        target = e.get("target", "")
        self._add(self._lane(target), "node_restarted", target, f"Bật lại {target}", ids=[target])

    def _ev_partition(self, node: str, e: dict[str, Any]) -> None:
        group = e.get("group", "")
        side, others = list(e.get("side") or []), list(e.get("others") or [])
        self._add(f"room:{group}", "partition", node,
                  f"Cắt mạng phòng {group} làm đôi: {', '.join(side)} | {', '.join(others)}", fault=True,
                  ids=side + others)

    def _ev_heal(self, node: str, e: dict[str, Any]) -> None:
        self._add("fleet", "heal", node, "Nối lại mạng")

    def _ev_isolate(self, node: str, e: dict[str, Any]) -> None:
        target = e.get("target", "")
        on = bool(e.get("on", True))
        text = f"Cô lập {target}: không máy nào liên lạc được với nó" if on else f"Nối lại mạng cho {target}"
        self._add(self._lane(target), "isolate", target, text, fault=on, ids=[target])

    def _ev_slow(self, node: str, e: dict[str, Any]) -> None:
        target = e.get("target", "")
        on = e.get("on", True)
        self._add(self._lane(target), "slow", target, f"{'Làm chậm' if on else 'Bỏ làm chậm'} {target}",
                  fault=bool(on), ids=[target])

    def _ev_pace(self, node: str, e: dict[str, Any]) -> None:
        limit = e.get("limit_bps")
        text = (f"Giới hạn băng thông: mỗi máy gửi tối đa {limit / 1048576:g} MB/s" if limit
                else "Bỏ giới hạn băng thông của các máy")
        self._add("fleet", "pace", node, text)

    def _ev_fault_set(self, node: str, e: dict[str, Any]) -> None:
        if (e.get("block") or e.get("unblock_all")) and "target" not in e:
            return  # a node's own block-table update (live isolate/heal): told by isolate / heal
        if "target" not in e and e.get("rate_bps") and not e.get("corrupt_next") \
                and float(e.get("delay_s", -1)) < 0:
            return  # a machine's own rate cap (live "pace"): told once by the dashboard's pace
        target = e.get("target", "")
        if "stall" in e:
            text = (f"Làm kẹt {target}: vẫn sống nhưng không tải được khối" if e.get("stall")
                    else f"Gỡ kẹt {target}")
        elif e.get("corrupt_next"):
            text = f"{target} sẽ gửi hỏng khối kế tiếp"
        else:
            text = f"Lỗi giả lập ở {target}"
        self._add(self._lane(target), "fault_set", target, text, fault=bool(e.get("stall", True)),
                  ids=[target])

    def _ev_bad_signature(self, node: str, e: dict[str, Any]) -> None:
        what = SIGNED_WORDS.get(str(e.get("what")), str(e.get("what")))
        self._add(self._lane(node), "bad_signature", node, f"{node} từ chối {what} có chữ ký sai",
                  ids=[node])

    # judge
    def _ev_eval_answers(self, node: str, e: dict[str, Any]) -> None:
        self._add("judge", "eval_answers", node,
                  f"Phòng thử trả lời {e.get('answered')}/{e.get('total')} câu đề cố định",
                  version=e.get("version"), ids=[node])

    def _ev_judge_start(self, node: str, e: dict[str, Any]) -> None:
        self._add("judge", "judge_start", node,
                  f"Giám khảo {e.get('judge')} chấm {_vs(e.get('version'))} ({e.get('cases')} câu)",
                  version=e.get("version"), ids=[node])

    def _ev_judge_verdict(self, node: str, e: dict[str, Any]) -> None:
        word = "ĐẠT" if e.get("verdict") == "pass" else "TRƯỢT"
        self._add("judge", "judge_verdict", node,
                  f"Giám khảo chấm {_vs(e.get('version'))} {word} ({e.get('passed')}/{e.get('total')})",
                  version=e.get("version"), verdict=e.get("verdict"), ids=[node])

    def _ev_judge_unavailable(self, node: str, e: dict[str, Any]) -> None:
        self._add("judge", "judge_unavailable", node,
                  f"Giám khảo không chấm được {_vs(e.get('version'))}: {e.get('error')}",
                  version=e.get("version"), fault=True, ids=[node])

    def _ev_verdict_submitted(self, node: str, e: dict[str, Any]) -> None:
        self._add("judge", "verdict_submitted", node,
                  f"Validator ký phán quyết {_vs(e.get('version'))} rồi gửi leader Raft ghi vào log",
                  version=e.get("version"),
                  verdict=e.get("verdict"), ids=[node])

    def _ev_verdict_rejected(self, node: str, e: dict[str, Any]) -> None:
        self._add("judge", "verdict_rejected", node,
                  f"Raft không nhận phán quyết {_vs(e.get('version'))}: {e.get('detail')}",
                  version=e.get("version"), ids=[node])

    def _ev_verdict_held(self, node: str, e: dict[str, Any]) -> None:
        word = "ĐẠT" if e.get("verdict") == "pass" else "TRƯỢT"
        self._add("judge", "verdict_held", node,
                  f"Dừng sau giám khảo: phán quyết {word} của {_vs(e.get('version'))} chờ người vận hành",
                  version=e.get("version"), verdict=e.get("verdict"), ids=[node])

    def _ev_verdict_released(self, node: str, e: dict[str, Any]) -> None:
        why = {"operator": "người vận hành bấm Tiếp", "hold_off": "tắt Dừng sau giám khảo",
               "gone": "bản đã rời phòng thử"}.get(str(e.get("by")), str(e.get("by")))
        self._add("judge", "verdict_released", node,
                  f"Thả phán quyết {_vs(e.get('version'))} ({why})", version=e.get("version"), ids=[node])

    def _ev_judge_blocked(self, node: str, e: dict[str, Any]) -> None:
        self._add("judge", "judge_blocked", node,
                  "Chặn mạng của giám khảo" if e.get("blocked") else "Mở lại mạng của giám khảo",
                  fault=bool(e.get("blocked")))

    def _ev_judge_switched(self, node: str, e: dict[str, Any]) -> None:
        self._add("judge", "judge_switched", node, f"Đổi giám khảo: {e.get('judge')}")

    def _ev_eval_set_invalid(self, node: str, e: dict[str, Any]) -> None:
        self._add("judge", "eval_set_invalid", node, f"Gói {_vs(e.get('version'))} không có bộ đề hợp lệ",
                  version=e.get("version"), fault=True)

    # readiness barrier
    def _ev_tpc_votes(self, node: str, e: dict[str, Any]) -> None:
        yes, blame, reason = list(e.get("yes") or []), list(e.get("blame") or []), e.get("reason") or ""
        text = f"Kiểm phiếu rào: {len(yes)} máy sẵn sàng"
        if reason:
            why = {"stalled": "có máy không tải thêm khối nào", "timeout": "hết thời gian chờ"}.get(
                reason, _reason(reason))
            text += f"; dừng vì {why}" + (f", do {', '.join(blame)}" if blame else "")
        self._add("tpc", "tpc_votes", node, text, txid=e.get("txid"), reason=reason,
                  seconds=e.get("seconds"), yes=len(yes), ids=blame or yes)

    def _ev_tpc_vote(self, node: str, e: dict[str, Any]) -> None:
        self._add("tpc", "tpc_vote", node, f"{node} báo sẵn sàng chạy {_vs(e.get('version'))}",
                  txid=e.get("txid"),
                  version=e.get("version"), ids=[node])

    def _ev_tpc_broadcast(self, node: str, e: dict[str, Any]) -> None:
        targets = list(e.get("targets") or [])
        self._add("tpc", "tpc_broadcast", node,
                  f"Báo {len(targets)} máy: "
                  + ("chốt bản mới" if e.get("decision") == "commit" else "hủy rào, giữ bản đang chạy"),
                  txid=e.get("txid"), decision=e.get("decision"), ids=targets)

    def _ev_tpc_done(self, node: str, e: dict[str, Any]) -> None:
        word = "lệnh chốt" if e.get("decision") == "commit" else "lệnh hủy rào"
        self._add("tpc", "tpc_done", node, f"{node} nhận {word}",
                  txid=e.get("txid"), decision=e.get("decision"), ids=[node])

    def _ev_tpc_asked_raft(self, node: str, e: dict[str, Any]) -> None:
        self._add("tpc", "tpc_asked_raft", node,
                  f"{node} không nghe được quyết định nên tự hỏi Raft: rào đã "
                  + ("chốt" if e.get("decision") == "commit" else "hủy"),
                  txid=e.get("txid"), decision=e.get("decision"), ids=[node])

    # gateways
    def _ev_gateway_view(self, node: str, e: dict[str, Any]) -> None:
        trial = e.get("trial")
        if e.get("current"):
            text = f"{node} trả lời khách bằng {_vs(e.get('current'))}"
        else:
            text = f"{node} chưa có bản nào để trả lời khách"
        text += (f", chạy thử {_vs(trial)}" if trial else "") + _at(e.get("current_index"))
        self._add("gateway", "gateway_view", node, text, version=e.get("current"), trial=trial,
                  index=e.get("current_index"), ids=[node])

    def _ev_mixed_blocked(self, node: str, e: dict[str, Any]) -> None:
        self._add("gateway", "mixed_blocked", node,
                  f"{node} chặn một câu trả lời bằng {_vs(e.get('got'))}: khách này đã dùng "
                  f"{_vs(e.get('wanted'))}, không cho lùi bản",
                  version=e.get("got"), wanted=e.get("wanted"), ids=[node])

    def _ev_behind_session(self, node: str, e: dict[str, Any]) -> None:
        if self._first("behind", node, e.get("min_index")):
            self._add("gateway", "behind_session", node,
                      f"{node} chưa biết bản mới mà khách đã thấy (mới tới mục #{e.get('known')}, "
                      f"cần #{e.get('min_index')})", ids=[node])
