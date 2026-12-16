"""The Demo's "Giải thích" mode: one scene's recorded events told as numbered beats.

``Story`` is fed the same events as ``SceneTrace`` (in order, with the scene time) and keeps

* ``items``: what each event contributed, in order: messages between nodes (who sent what to
  whom), state changes of nodes (the cards of the Demo stage) and facts for the beat titles.
  Chunk transfers are aggregated per (bucket, source, destination, version) edge, user replies per
  gateway and bucket, so a scene keeps a few thousand items at most;
* ``model``: every node's current card state (``initial`` is the state when the scene started).

``build()`` groups the items into beats, one interaction stage each: a Raft entry (AppendEntries
to the followers, acknowledgements, commit), a publish, the trial room loading, a slice of chunk
transfers, the validator's questions, the judge, the readiness barrier (PREPARE, votes, decision,
COMMIT), the gateways moving, a revocation, a fault. Every message of a beat comes from recorded
events (counts, sources, Raft indexes); nothing is invented. Messages carry a wave number: waves
play one after the other, the messages of one wave in parallel.

Card state (``kind`` says which fields a node has):

* peer: room, app, v (active version), lead (Raft-assigned room leader), follows, dl (download
  in flight: v/have/total), tpc (barrier: tx, st asked|wait|ready|done|abort, have/total), off,
  slow, stall, cut, quar, dead (revoked versions), trial (version loaded for trial), last;
* origin: role (leader|follower|candidate|down), term, commit, entry (last applied entry in words);
* gateway: v, trial, idx, replies, by (replies per version), blocked;
* validator / judge / publisher: v, stage (in words), name (judge), verdict.

Every node also has ``last``: the last thing that happened to it, in words.
"""

from __future__ import annotations

import copy
import math
import re
from collections.abc import Callable
from typing import Any

ORIGIN = "@origin"
PUSH = "@push"
PUBLISHER = "publisher"
JUDGE = "judge"
CLIENT_IDS = ("_client", "publisher")
BUCKET = 0.25  # s: chunk transfers of one edge inside a bucket make one item
REPLY_BUCKET = 0.5
MERGE_GAP = 1.5  # s: an anchor with the same phase as the last beat joins it within this gap
FOLLOW_GAP = 2.5  # s: consequences join their beat within this time (later ones make their own beat)
SLICE = 1.6  # s: target length of a slice of chunk transfers
MAX_SLICES = 3
LATE_GAP = 1.0  # s: a consequence too late for its beat joins the last beat within this time
STALL_SHOWN = 1.5  # s without a new chunk before a waiting machine gets the "đứng yên" arrows
STALL_WORDS = "1,5 giây"
VOTE_KINDS = {"vote-yes", "vote-wait", "vote-no", "prepare"}
PRIVATE_MSG_KEYS = ("say", "ks", "of", "_idx")  # message fields only the timeline lines use
CARRY_STOPS = {
    "fault",
    "decide",
    "bcast",
    "catchup",
    "lateflag",
    "revoked",
    "reset",
    "setup",
    "elect",
    "originsync",
    "votes",
    "prepare",
}
SPREAD = {"revoked": 3.0, "gw": 3.0, "read": 2.0}  # phases whose receipts merge across other beats
STATE_WORDS = {
    "uploaded": "đã tải lên",
    "trial": "đang thử",
    "approved": "đã duyệt",
    "committing": "đang chốt",
    "current": "hiện hành",
    "dead": "đã thu hồi",
    "abort": "hủy rào",
}


CMD_WORDS = {  # Raft commands, in words (never the command's code name)
    "noop": "mục mở đầu nhiệm kỳ",
    "members": "phân công trưởng phòng",
    "create_version": "ghi nhận phiên bản",
    "set_trial": "đưa bản vào phòng thử",
    "approve": "duyệt tay",
    "verdict": "phán quyết",
    "revoke": "thu hồi",
    "tpc_start": "mở rào sẵn sàng",
    "tpc_decide": "quyết định của rào",
    "unquarantine": "gỡ cách ly",
}


def _v(version: Any) -> str:
    return f"v{version}" if version else "?"


def _of(version: Any) -> str:
    """" của v3" (nothing when the version is unknown)."""
    return f" của {_v(version)}" if version else ""


def _idx(lo: int, hi: int) -> str:
    return f"#{lo}" if lo == hi else f"#{lo}–#{hi}"


def _at(index: Any) -> str:
    """Where Raft decided something, for a timeline line: " (Raft chốt ở mục #12)"."""
    return f" (Raft chốt ở mục #{index})" if index else ""


def _cmd(cmd: str) -> str:
    return CMD_WORDS.get(cmd, cmd)


def _chunks(n: int, ks: list[int] | None, total: int) -> str:
    """Chunks of one transfer: "khối 4/9", "khối 4, 5, 7 trong 9 khối", "6/9 khối" or "6 khối"."""
    ks = sorted(set(ks or []))
    if total and ks and len(ks) == n:
        if n == 1:
            return f"khối {ks[0]}/{total}"
        if n <= 4:
            return f"khối {', '.join(str(k) for k in ks)} trong {total} khối"
        return f"{n}/{total} khối"
    return f"{n} khối"


def _reason(text: str) -> str:
    """The origin's and the peers' reason strings, in words for the audience."""
    text = str(text or "")
    m = re.fullmatch(r"(\S+) left the live list", text)
    if m:
        return f"{m.group(1)} rời danh sách máy sống (mất nhịp tim)"
    m = re.fullmatch(r"(\S+) voted no: (.*)", text)
    if m:
        return f"{m.group(1)} trả lời KHÔNG ({_reason(m.group(2))})"
    m = re.fullmatch(r"downloading (\d+)/(\d+)", text)
    if m:
        return f"đang tải {m.group(1)}/{m.group(2)} khối"
    m = re.fullmatch(r"already at v(\d+)", text)
    if m:
        return f"đã ở v{m.group(1)}"
    return {
        "revoked": "bản đã bị thu hồi",
        "loading": "đang nạp bản mới",
        "unknown version, syncing": "chưa biết bản này, đang đồng bộ với Raft",
    }.get(text, text)


def _names(ids: list[str], limit: int = 4) -> str:
    ids = list(ids)
    if len(ids) <= limit:
        return ", ".join(ids)
    return f"{', '.join(ids[: limit - 1])} và {len(ids) - limit + 1} máy khác"


class Story:
    """See the module docstring."""

    def __init__(
        self,
        topology: dict[str, Any],
        snapshot: dict[str, dict[str, Any]] | None = None,
        version_of: Callable[[str], int | None] | None = None,
        pace: str = "normal",
        place_of: Callable[[str], tuple[int, int] | None] | None = None,
    ) -> None:
        self.version_of = version_of or (lambda digest: None)
        # chunk hash -> (its number in its version's manifest, from 1; the manifest's chunk count)
        self.place_of = place_of or (lambda digest: None)
        self.pace = pace
        self.items: list[dict[str, Any]] = []
        self.steps: list[dict[str, Any]] = []
        self.seq = 0
        self.topology: dict[str, Any] = {}
        self.model: dict[str, dict[str, Any]] = {}
        self._set_topology(topology)
        if snapshot:
            for node, state in snapshot.items():
                if node in self.model:
                    self.model[node].update(state)
        self.initial = copy.deepcopy(self.model)
        self.raft_leader = next(
            (n for n, s in self.model.items() if s.get("kind") == "origin" and s.get("role") == "leader"), ""
        )
        self.room_leader = {
            room["id"]: next(
                (m["id"] for m in room["machines"] if self.model.get(m["id"], {}).get("lead")), ""
            )
            for room in self.topology["rooms"]
        }
        self.ff = False
        self.raft_ph: dict[int, str] = {}  # Raft index -> phase of its beat
        self.raft_cmd: dict[int, dict[str, Any]] = {}  # index -> {cmd, version, txid, ...}
        self.raft_top = 0  # highest index applied by anyone
        self.batch: dict[str, dict[str, Any]] = {}  # leader -> last raft_committed
        self.decision_tx: dict[int, str] = {}  # tpc_decide index -> txid
        self.edges: dict[tuple[Any, ...], dict[str, Any]] = {}
        self.replies: dict[tuple[Any, ...], dict[str, Any]] = {}
        self.once: set[tuple[Any, ...]] = set()
        self.eval_hosts: dict[int, set[str]] = {}
        self.wait_have: dict[tuple[str, str], tuple[int, float]] = {}
        self.repairing: set[tuple[str, str]] = set()
        self.judge_asked: dict[int, dict[str, Any]] = {}
        self.restarted: set[str] = set()  # restarted since the scene began: their catch-up is its own beat
        self.fault_t: dict[str, float] = {}
        self.group_live: dict[str, int] = {}
        self.rev = 0
        self._cache: tuple[int, dict[str, Any]] | None = None

    # ----------------------------------------------------------- topology --
    def _set_topology(self, topology: dict[str, Any]) -> None:
        topo = {
            "origins": list(topology.get("origins") or []),
            "rooms": [],
            "gateways": list(topology.get("gateways") or []),
            "validator": topology.get("validator") or "",
            "trial": topology.get("trial") or "",
            "publisher": PUBLISHER,
            "judge": JUDGE,
        }
        for room in topology.get("rooms") or []:
            topo["rooms"].append(
                {
                    "id": room["id"],
                    "trial": room["id"] == topo["trial"],
                    "machines": [
                        {"id": m["id"], "app": bool(m.get("app"))} for m in room.get("machines") or []
                    ],
                }
            )
        self.topology = topo
        self.room_of = {m["id"]: room["id"] for room in topo["rooms"] for m in room["machines"]}
        self.app_of = {m["id"]: m["app"] for room in topo["rooms"] for m in room["machines"]}
        self.model = {n: self._blank(n) for n in self.nodes()}

    def nodes(self) -> list[str]:
        topo = self.topology
        ids = [PUBLISHER, *topo["origins"]]
        ids += [topo["validator"]] if topo["validator"] else []
        ids += [JUDGE, *topo["gateways"]]
        ids += [m["id"] for room in topo["rooms"] for m in room["machines"]]
        return ids

    def _blank(self, node: str) -> dict[str, Any]:
        topo = self.topology
        if node in topo["origins"]:
            return {
                "kind": "origin",
                "role": "follower",
                "term": 0,
                "commit": 0,
                "entry": "",
                "off": False,
                "last": "",
            }
        if node in topo["gateways"]:
            return {
                "kind": "gateway",
                "v": 0,
                "trial": 0,
                "idx": 0,
                "replies": 0,
                "by": {},
                "blocked": 0,
                "off": False,
                "last": "",
            }
        if node == topo["validator"]:
            return {"kind": "validator", "v": 0, "stage": "", "off": False, "last": ""}
        if node == JUDGE:
            return {"kind": "judge", "name": "", "v": 0, "stage": "", "verdict": "", "last": ""}
        if node == PUBLISHER:
            return {"kind": "publisher", "v": 0, "sent": 0, "stage": "", "last": ""}
        return {
            "kind": "peer",
            "room": self.room_of.get(node, ""),
            "app": self.app_of.get(node, False),
            "v": 0,
            "lead": False,
            "follows": "",
            "dl": None,
            "tpc": None,
            "off": False,
            "slow": False,
            "stall": False,
            "cut": False,
            "quar": False,
            "dead": [],
            "trial": 0,
            "last": "",
        }

    # -------------------------------------------------------------- input --
    def _item(
        self,
        t: float,
        ph: str,
        cls: str,
        *,
        stage: int = 0,
        msgs: list[dict[str, Any]] | None = None,
        changes: list[tuple[str, dict[str, Any], str]] | None = None,
        info: dict[str, Any] | None = None,
        notes: list[tuple[str, str]] | None = None,
        ri: int = 0,
    ) -> dict[str, Any]:
        """One event's part of the story. ``changes``: (node, patch, text) applied to the model now;
        ``notes``: (node, text) lines for a node's timeline without a state change."""
        self.seq += 1
        known = self.model
        out_msgs = []
        for m in msgs or []:
            to = [d for d in m["to"] if d in known and d != m["from"]]
            if m["from"] in known and to:
                out_msgs.append(dict(m, to=to))
        out_changes = []
        for node, patch, text in changes or []:
            if node not in known:
                continue
            state = known[node]
            if patch.get("_reset"):
                state.clear()
                state.update({k: v for k, v in patch.items() if k != "_reset"})
            else:
                state.update(patch)
            if text:
                state["last"] = text
            out_changes.append((node, dict(patch), text))
        item = {
            "seq": self.seq,
            "t": round(t, 3),
            "ph": "setup" if self.ff else ph,
            "ph0": ph,
            "cls": cls,
            "stage": stage,
            "msgs": out_msgs,
            "changes": out_changes,
            "info": info or {},
            "notes": [(n, x) for n, x in notes or [] if n in known],
            "ri": ri,
        }
        self.items.append(item)
        return item

    def step(self, k: int, t: float, head: str, text: str) -> None:
        self.rev += 1
        self.steps.append({"k": k, "t": round(t, 3), "head": head, "text": text})

    def mark(self, t: float, what: str) -> None:
        self.rev += 1
        if what == "ff_start" and not self.ff:
            self.ff = True
            self._item(t, "setup", "anchor", info={"what": "setup"})
        elif what == "ff_end" and self.ff:
            self._item(t, "setup", "anchor", info={"what": "setup_end"})
            self.ff = False

    def reset_fleet(self, t: float, topology: dict[str, Any] | None) -> None:
        """A scene built a new fleet: every node starts blank (Raft indexes restart from 1)."""
        self.rev += 1
        if topology:
            self._set_topology(topology)
        self.model = {n: self._blank(n) for n in self.nodes()}
        changes = [(n, {"_reset": True, **self._blank(n)}, "") for n in self.nodes()]
        self.raft_leader = ""
        self.room_leader = {room["id"]: "" for room in self.topology["rooms"]}
        self.raft_ph.clear()
        self.raft_cmd.clear()
        self.raft_top = 0
        self.batch.clear()
        self.decision_tx.clear()
        self.edges.clear()
        self.replies.clear()
        self.eval_hosts.clear()
        self.wait_have.clear()
        self._item(t, "reset", "anchor", changes=changes, info={"what": "reset"})

    def feed(self, event: dict[str, Any], t: float) -> None:
        self.rev += 1
        ev = str(event.get("ev") or "")
        handler = getattr(self, f"_on_{ev}", None)
        if handler is not None:
            handler(str(event.get("node") or "?"), event, t)

    # ------------------------------------------------------------ helpers --
    def _origins_alive(self) -> list[str]:
        return [o for o in self.topology["origins"] if not self.model[o].get("off")]

    def _leader(self) -> str:
        return self.raft_leader or next(iter(self._origins_alive()), "")

    def _first(self, *key: Any) -> bool:
        if key in self.once:
            return False
        self.once.add(key)
        return True

    @staticmethod
    def _msg(src: str, to: list[str] | str, label: str, mk: str, w: int = 0, **extra: Any) -> dict[str, Any]:
        return {
            "from": src,
            "to": [to] if isinstance(to, str) else list(to),
            "label": label,
            "mk": mk,
            "w": w,
            **{k: v for k, v in extra.items() if v is not None},
        }

    def _peer_room_leader(self, node: str) -> str:
        return self.room_leader.get(self.room_of.get(node, ""), "")

    # ---------------------------------------------------------------- raft --
    def _on_raft_election(self, node: str, e: dict[str, Any], t: float) -> None:
        term = int(e.get("term") or 0)
        others = [o for o in self._origins_alive() if o != node]
        self._item(
            t,
            f"elect:{term}",
            "anchor",
            stage=0,
            msgs=[
                self._msg(
                    node,
                    others,
                    f"RequestVote · nhiệm kỳ {term}",
                    "raft",
                    0,
                    say=("", f"{{src}} xin phiếu bầu leader Raft (nhiệm kỳ {term})"),
                )
            ],
            changes=[
                (
                    node,
                    {"role": "candidate", "term": term},
                    f"Ứng cử leader Raft nhiệm kỳ {term}, xin phiếu các nút kho gốc khác",
                )
            ],
            info={"what": "election", "node": node, "term": term},
        )

    def _on_raft_vote(self, node: str, e: dict[str, Any], t: float) -> None:
        term, granted, cand = int(e.get("term") or 0), bool(e.get("granted")), str(e.get("candidate") or "")
        label = "bầu cho" if granted else "từ chối"
        heard = "{src} bầu mình làm leader" if granted else "{src} từ chối bầu mình"
        note = (
            f"Bầu {cand} làm leader Raft (nhiệm kỳ {term})"
            if granted
            else f"Từ chối bầu {cand} (nhiệm kỳ {term})"
        )
        self._item(
            t,
            f"elect:{term}",
            "follow",
            stage=0,
            msgs=[self._msg(node, cand, label, "vote-yes" if granted else "vote-no", 1, say=("", heard))],
            notes=[(node, note)],
            info={"what": "vote", "node": node, "candidate": cand, "granted": granted},
        )

    def _on_raft_leader(self, node: str, e: dict[str, Any], t: float) -> None:
        term = int(e.get("term") or 0)
        self.raft_leader = node
        self._item(
            t,
            f"elect:{term}",
            "follow",
            stage=1,
            changes=[
                (node, {"role": "leader", "term": term}, f"Thắng cử: thành leader Raft (nhiệm kỳ {term})")
            ],
            info={"what": "leader", "node": node, "term": term},
        )

    def _on_raft_follow(self, node: str, e: dict[str, Any], t: float) -> None:
        term, leader = int(e.get("term") or 0), str(e.get("leader") or "")
        self._item(
            t,
            f"elect:{term}",
            "follow",
            stage=1,
            changes=[
                (
                    node,
                    {"role": "follower", "term": term},
                    f"Nhận {leader} làm leader Raft mới (nhiệm kỳ {term})",
                )
            ],
            info={"what": "follow"},
        )

    def _on_raft_role(self, node: str, e: dict[str, Any], t: float) -> None:
        if node == self.raft_leader:
            self.raft_leader = ""
        self._item(
            t,
            f"elect:{e.get('term')}",
            "follow",
            stage=1,
            changes=[
                (
                    node,
                    {"role": str(e.get("role") or "follower"), "term": int(e.get("term") or 0)},
                    "Thôi làm leader Raft",
                )
            ],
        )

    def _on_raft_committed(self, node: str, e: dict[str, Any], t: float) -> None:
        self.batch[node] = {
            "first": int(e.get("first") or 0),
            "index": int(e.get("index") or 0),
            "acked": list(e.get("acked") or []),
        }

    def _entry(self, cmd: str, result: dict[str, Any], version: Any) -> tuple[str, str]:
        """(phase key, short words) of a Raft entry."""
        txid = result.get("txid")
        if result.get("duplicate") or result.get("unchanged"):
            return "", f"{_cmd(cmd)} lặp lại, không đổi gì"
        if cmd == "noop":
            return "", "mục mở đầu nhiệm kỳ của leader mới"
        if cmd == "members":
            return "members", f"trưởng phòng {result.get('group')} là {result.get('leader') or 'chưa có ai'}"
        if cmd == "create_version":
            return f"create:{version}", f"ghi nhận {_v(version)} đã tải lên kho gốc"
        if cmd == "set_trial":
            return f"trial:{version}", f"đưa {_v(version)} vào phòng thử"
        if cmd == "approve":
            return f"approve:{version}", f"duyệt tay {_v(version)}"
        if cmd == "verdict":
            word = "ĐẠT, được duyệt" if result.get("verdict") == "pass" else "TRƯỢT, bị thu hồi"
            return f"verdict:{version}", f"{_v(version)} {word}"
        if cmd == "revoke":
            return f"verdict:{version}", f"thu hồi {_v(version)}"
        if cmd == "tpc_start":
            return f"tpc:{txid}", f"mở rào hỏi sẵn sàng cho {_v(version)}"
        if cmd == "tpc_decide":
            if result.get("decision") == "commit":
                return f"decide:{txid}", f"CHỐT {_v(version)} làm bản hiện hành"
            return f"decide:{txid}", f"HỦY rào của {_v(version)}, giữ bản đang chạy"
        if cmd == "unquarantine":
            return f"unquar:{result.get('node')}", f"gỡ cách ly {result.get('node')}"
        return "", _cmd(cmd)

    def _on_raft_commit(self, node: str, e: dict[str, Any], t: float) -> None:
        index = e.get("index")
        if not isinstance(index, int):
            return
        result = e.get("result") or {}
        cmd = str(e.get("cmd") or "")
        version = e.get("version") or result.get("version")
        if e.get("rejected"):
            words, ph_key = f"lệnh {_cmd(cmd)} bị từ chối", ""
        else:
            ph_key, words = self._entry(cmd, result, version)
        entry_text = f"#{index} {words}"
        if index not in self.raft_cmd:
            # the first node to apply an entry: the leader that committed it
            self.raft_cmd[index] = {"cmd": cmd, "version": version, "result": result, "words": words, "t": t}
            self.raft_top = max(self.raft_top, index)
            leader = node
            if cmd == "noop":
                ph = f"elect:{self.model.get(node, {}).get('term', 0)}"
            else:
                ph = ph_key or f"raft:{index}"
            self.raft_ph[index] = ph
            batch = self.batch.get(leader)
            followers = [o for o in self.topology["origins"] if o != leader and not self.model[o].get("off")]
            msgs = [self._msg(leader, followers, f"AppendEntries #{index}", "append", 0, idx=index)]
            if batch and batch["first"] <= index <= batch["index"]:
                acked = [a for a in batch["acked"] if a in self.model]
                for a in acked:
                    msgs.append(self._msg(a, leader, f"đã ghi #{index}", "ack", 1, idx=index))
            prev_room_leader = (
                self.room_leader.get(str(result.get("group") or ""), "") if cmd == "members" else ""
            )
            changes = [
                (
                    leader,
                    {"commit": index, "entry": entry_text},
                    f"Chốt mục #{index} (đa số đã chép): {words}",
                )
            ]
            changes += self._raft_effects(cmd, result, version, index, t)
            if cmd == "tpc_decide":
                self.decision_tx[index] = str(result.get("txid") or "")
            info = {
                "prev_live": self.raft_cmd[index].get("prev_live"),
                "what": "raft",
                "index": index,
                "cmd": cmd,
                "version": version,
                "words": words,
                "result": result,
                "leader": leader,
                "prev": prev_room_leader,
            }
            cls = "follow" if cmd == "noop" else "anchor"
            self._item(t, ph, cls, stage=1, msgs=msgs, changes=changes, info=info, ri=index)
            return
        # another origin applied a known entry: it learned the commit from the leader
        ph = self.raft_ph.get(index, f"raft:{index}")
        leader = self._leader()
        catching_up = t - float(self.raft_cmd[index].get("t", t)) > 3.0
        if catching_up:
            ph = f"originsync:{node}"
        msg = self._msg(leader, node, f"commit #{index}", "commit", 2, idx=index) if leader != node else None
        self._item(
            t,
            ph,
            "anchor" if catching_up else "follow",
            stage=1,
            msgs=[msg] if msg else [],
            changes=[
                (node, {"commit": index, "entry": entry_text}, f"Chép và áp dụng mục #{index}: {words}")
            ],
            info={"what": "apply", "index": index, "node": node} if catching_up else {},
        )

    def _raft_effects(
        self, cmd: str, result: dict[str, Any], version: Any, index: int, t: float
    ) -> list[tuple[str, dict[str, Any], str]]:
        out: list[tuple[str, dict[str, Any], str]] = []
        if cmd == "members" and not result.get("unchanged"):
            group, leader = str(result.get("group") or ""), str(result.get("leader") or "")
            old = self.room_leader.get(group, "")
            self.room_leader[group] = leader
            live = len(result.get("live") or [])
            self.raft_cmd[index]["prev_live"] = self.group_live.get(group)
            self.group_live[group] = live
            if old and old != leader and old in self.model:
                text = f"Bị thay chức trưởng phòng {group} bằng {leader}{_at(index)}"
                out.append((old, {"lead": False}, text))
            if leader in self.model:
                out.append((leader, {"lead": True}, f"Được giao làm trưởng phòng {group}{_at(index)}"))
        elif cmd == "tpc_decide":
            for q in result.get("quarantined") or []:
                if q in self.model:
                    out.append((q, {"quar": True}, f"Bị cách ly để không chặn cả đội{_at(index)}"))
        elif cmd == "unquarantine":
            target = str(result.get("node") or "")
            if target in self.model:
                out.append((target, {"quar": False}, f"Được gỡ cách ly{_at(index)}"))
        return out

    # --------------------------------------------------------- room leaders --
    def _on_leader_follow(self, node: str, e: dict[str, Any], t: float) -> None:
        leader, index, via = str(e.get("leader") or ""), int(e.get("assign_index") or 0), e.get("via")
        ph = self.raft_ph.get(index, "members")
        room = self.room_of.get(node, "")
        if via == "heartbeat" and leader != node:
            msg = self._msg(
                leader,
                node,
                f"nhịp tim trưởng phòng #{index}",
                "room",
                3,
                say=(f"Gửi nhịp tim trưởng phòng {room} cho {{to}}", ""),
            )
        else:
            msg = self._msg(
                self._leader(),
                node,
                f"trưởng phòng {leader} (#{index})",
                "room",
                3,
                say=(
                    f"Báo {{to}}: trưởng phòng {room} là {leader}",
                    f"Được kho gốc {{src}} báo: trưởng phòng là {leader}",
                ),
            )
        text = (
            f"Nhận {leader} làm trưởng phòng {room}{_at(index)}"
            if leader != node
            else f"Bắt đầu làm trưởng phòng {room}{_at(index)}"
        )
        cmd_t = float((self.raft_cmd.get(index) or {}).get("t", t))
        cls = "note" if self.fault_t.get(node, -1.0) > cmd_t else "follow"  # learnt after a restart
        self._item(t, ph, cls, stage=1, msgs=[msg], changes=[(node, {"follows": leader}, text)], ri=index)

    def _on_stale_leader_ignored(self, node: str, e: dict[str, Any], t: float) -> None:
        if self._first("stale", node, e.get("assign_index")):
            self._item(
                t,
                "",
                "note",
                notes=[
                    (
                        node,
                        f"Bỏ qua phân công trưởng phòng cũ ở mục #{e.get('assign_index')}: "
                        f"đã biết mục mới hơn #{e.get('my_index')}",
                    )
                ],
            )

    def _on_leader_stepped_down(self, node: str, e: dict[str, Any], t: float) -> None:
        self._item(
            t,
            "",
            "note",
            changes=[
                (
                    node,
                    {"lead": False},
                    f"Nhường chức trưởng phòng cho {e.get('successor')}{_at(e.get('assign_index'))}",
                )
            ],
        )

    # ------------------------------------------------------------- publish --
    def _on_chunk_stored(self, node: str, e: dict[str, Any], t: float) -> None:
        if not e.get("ok", True):
            return
        source, digest = str(e.get("source") or ""), str(e.get("hash") or "")
        try:
            version = int(self.version_of(digest) or 0)
        except Exception:  # noqa: BLE001 - the story must never break event delivery
            version = 0
        size = int(e.get("bytes") or 0)
        if source == "publisher" and (node, digest) in self.repairing:
            self.repairing.discard((node, digest))
            return  # the leader's re-replication, told by chunk_repair_copy
        if source == "publisher":
            item = self._edge(t, PUBLISHER, node, version, size, "upload", "upload", "anchor", digest=digest)
            pub = self.model[PUBLISHER]
            pub["sent"] = int(pub.get("sent") or 0) + 1
            item["changes"] = [(PUBLISHER, {"sent": pub["sent"], "stage": "tải khối lên kho gốc"}, "")]
            return
        if node not in self.room_of:
            return
        if source == ORIGIN:
            return  # chunk_served on the origin node says which node sent it
        src = self._peer_room_leader(node) if source == PUSH else source
        if src not in self.model:
            return
        self._edge(t, src, node, version, size, "chunk", "flow", "flow", push=source == PUSH, digest=digest)

    def _on_chunk_served(self, node: str, e: dict[str, Any], t: float) -> None:
        to = str(e.get("to") or "")
        if node not in self.topology["origins"] or to not in self.model or to in self.topology["origins"]:
            return  # (origin to origin: a repair copy, told by chunk_repair_copy)
        digest = str(e.get("hash") or "")
        try:
            version = int(self.version_of(digest) or 0)
        except Exception:  # noqa: BLE001
            version = 0
        size = int(e.get("bytes") or 0)
        if to == self.topology["validator"]:
            self._edge(t, node, to, version, size, "read", "read", "anchor", digest=digest)
        else:
            self._edge(t, node, to, version, size, "chunk", "flow", "flow", digest=digest)

    def _on_chunk_repair_copy(self, node: str, e: dict[str, Any], t: float) -> None:
        src, to, digest = str(e.get("src") or ""), str(e.get("to") or ""), str(e.get("hash") or "")
        if src not in self.model or to not in self.model:
            return
        self.repairing.add((to, digest))
        if len(self.repairing) > 4000:
            self.repairing.clear()
        try:
            version = int(self.version_of(digest) or 0)
        except Exception:  # noqa: BLE001
            version = 0
        self._edge(t, src, to, version, int(e.get("bytes") or 0), "repair", "repair", "anchor", digest=digest)

    def _on_chunk_repair(self, node: str, e: dict[str, Any], t: float) -> None:
        lost = int(e.get("lost") or 0)
        if lost:
            self._item(t, "", "note", notes=[(node, f"Mất hẳn {lost} khối: không còn bản nào trên kho gốc")])

    def _edge(
        self,
        t: float,
        src: str,
        dst: str,
        version: int,
        size: int,
        mk: str,
        ph: str,
        cls: str,
        push: bool = False,
        digest: str = "",
    ) -> dict[str, Any]:
        key = (int(t / BUCKET), src, dst, version, mk)
        item = self.edges.get(key)
        if item is None:
            w = (
                0
                if src in self.topology["origins"] or src == PUBLISHER
                else (1 if src == self._peer_room_leader(dst) else 2)
            )
            item = self._item(
                t,
                ph,
                cls,
                msgs=[self._msg(src, dst, "", mk, w, v=version or None, n=0, bytes=0)],
                info={"what": mk},
            )
            self.edges[key] = item
            if len(self.edges) > 4000:
                self.edges.clear()
        if item["msgs"]:
            m = item["msgs"][0]
            m["n"] += 1
            m["bytes"] += size
            if push:
                m["push"] = True
            place = self._place(digest) if digest else None
            if place is not None:
                # the chunk's number in its manifest, for the timeline ("khối 4/9"); dropped from the
                # messages the story returns
                m["ks"] = [*m.get("ks", []), place[0]]
                m["of"] = place[1]
        return item

    def _place(self, digest: str) -> tuple[int, int] | None:
        try:
            place = self.place_of(digest)
        except Exception:  # noqa: BLE001 - the story must never break event delivery
            return None
        if not place or not place[0] or not place[1]:
            return None
        return int(place[0]), int(place[1])

    def _on_publish(self, node: str, e: dict[str, Any], t: float) -> None:
        version, chunks = int(e.get("version") or 0), int(e.get("chunks") or 0)
        for item in self.items[-400:]:  # uploads arrive before the manifest names their version
            for m in item["msgs"]:
                if m["mk"] == "upload" and not m.get("v"):
                    m["v"] = version
        self._item(
            t,
            f"create:{version}",
            "anchor",
            stage=0,
            msgs=[
                self._msg(
                    PUBLISHER,
                    node,
                    f"manifest {_v(version)} đã ký · {chunks} khối",
                    "op",
                    0,
                    v=version,
                    say=("", f"Nhận manifest đã ký của {_v(version)} ({chunks} khối) từ người phát hành"),
                )
            ],
            changes=[
                (
                    PUBLISHER,
                    {
                        "v": version,
                        "stage": f"gửi manifest {_v(version)}",
                        "sent": self.model[PUBLISHER].get("sent", 0),
                    },
                    f"Gửi manifest đã ký của {_v(version)} ({chunks} khối) cho leader Raft {node}",
                )
            ],
            info={"what": "publish", "version": version, "chunks": chunks, "node": node},
        )

    def _on_upload_interrupted(self, node: str, e: dict[str, Any], t: float) -> None:
        self._item(
            t,
            f"fault:{t}",
            "anchor",
            changes=[(PUBLISHER, {"stage": "đứt kết nối"}, "Mất kết nối giữa lúc tải lên")],
            info={
                "what": "fault",
                "kind": "upload_interrupted",
                "node": PUBLISHER,
                "version": e.get("version"),
            },
        )

    # --------------------------------------------------------------- peers --
    def _on_peer_state(self, node: str, e: dict[str, Any], t: float) -> None:
        state = self.model.get(node)
        if state is None or state.get("kind") != "peer":
            return
        dead = {int(v) for v in e.get("dead") or []}
        progress = e.get("progress") or {}
        dl = None
        for key in sorted(progress, key=lambda k: -int(k)):
            v = int(key)
            have, total = progress[key]
            if v in dead or v <= int(e.get("active") or 0):
                continue
            if have < total or (state.get("dl") or {}).get("v") == v:
                dl = {"v": v, "have": int(have), "total": int(total)}
                break
        if dl == state.get("dl"):
            return
        self._item(t, "", "note", changes=[(node, {"dl": dl}, "")])

    def _on_version_complete(self, node: str, e: dict[str, Any], t: float) -> None:
        for version in e.get("versions") or []:
            dl = self.model.get(node, {}).get("dl") or {}
            total = dl.get("total") or 0
            patch = {"dl": {"v": version, "have": total, "total": total} if total else None}
            got = f"{total}/{total} khối" if total else "khối"
            self._item(t, "", "note", changes=[(node, patch, f"Đã đủ {got}{_of(version)}")])

    def _on_app_load(self, node: str, e: dict[str, Any], t: float) -> None:
        version, role = e.get("version"), e.get("role")
        if role == "trial":
            self._item(
                t,
                f"trialload:{version}",
                "anchor",
                changes=[
                    (node, {"trial": version}, f"Nạp {_v(version)} chạy song song với bản hiện tại để thử")
                ],
                info={"what": "trialload", "node": node, "version": version},
            )
        else:
            text = {
                "active": f"Nạp {_v(version)} và bắt đầu trả lời khách",
                "restart": f"Nạp lại {_v(version)} sau khi khởi động",
            }.get(str(role), f"Nạp sẵn {_v(version)} bên cạnh bản đang chạy, chưa trả lời khách")
            self._item(t, "", "note", notes=[(node, text)])

    def _on_app_unload(self, node: str, e: dict[str, Any], t: float) -> None:
        version = e.get("version")
        patch = {"trial": 0} if self.model.get(node, {}).get("trial") == version else {}
        why = {"revoked": " vì bị thu hồi", "retention": " khỏi ứng dụng vì đã có bản mới hơn"}.get(
            str(e.get("reason") or ""), ""
        )
        self._item(t, f"revoked:{version}", "follow", changes=[(node, patch, f"Gỡ {_v(version)}{why}")])

    def _on_version_switch(self, node: str, e: dict[str, Any], t: float) -> None:
        old, new, index, reason = e.get("from"), e.get("to"), e.get("raft_index"), e.get("reason")
        state = self.model.get(node, {})
        patch: dict[str, Any] = {"v": new, "tpc": None}
        if (state.get("dl") or {}).get("v") == new:
            patch["dl"] = None
        if state.get("trial") == new:
            patch["trial"] = 0
        if self.app_of.get(node):
            switch = f"chuyển sang {_v(new)} và trả lời khách bằng {_v(new)}"
        else:
            switch = f"chuyển sang {_v(new)}" + (f", thay {_v(old)}" if old else "")
        txid = self.decision_tx.get(int(index or 0), "")
        if reason == "commit" and txid:
            patch["tpc"] = {"tx": txid, "v": new, "st": "done"}  # the card shows the barrier that chose it
            text = f"C{switch[1:]}{_at(index)}"
            self._item(t, f"bcast:{txid}", "follow", stage=1, changes=[(node, patch, text)])
        else:
            # missed the decision (off, cut or late): asked Raft what is current
            text = f"Bắt kịp: Raft đã chốt {_v(new)} ở mục #{index}, {switch}"
            msg = self._msg(
                self._leader(),
                node,
                f"{_v(new)} hiện hành #{index}",
                "sync",
                0,
                v=new,
                say=(f"Báo {{to}}: {_v(new)} là bản hiện hành (mục #{index})", ""),
            )
            self._item(
                t,
                f"catchup:{node}",
                "anchor",
                msgs=[msg],
                changes=[(node, patch, text)],
                info={"what": "catchup", "node": node, "version": new, "index": index},
            )

    def _on_revocation_received(self, node: str, e: dict[str, Any], t: float) -> None:
        version, index = e.get("version"), e.get("raft_index")
        state = self.model.get(node, {})
        dead = sorted({*state.get("dead", []), version})
        patch: dict[str, Any] = {"dead": dead}
        if (state.get("dl") or {}).get("v") == version:
            patch["dl"] = None
        if (state.get("tpc") or {}).get("v") == version:
            patch["tpc"] = None
        msg = self._msg(
            self._leader(),
            node,
            f"cờ thu hồi {_v(version)} #{index}",
            "revoke",
            0,
            v=version,
            say=(f"Báo {{to}}: {_v(version)} đã bị thu hồi", ""),
        )
        late = node in self.restarted
        self._item(
            t,
            f"lateflag:{node}:{version}" if late else f"revoked:{version}",
            "anchor",
            msgs=[msg],
            changes=[
                (
                    node,
                    patch,
                    f"Nhận tin {_v(version)} bị thu hồi (mục #{index}): xoá các khối chỉ {_v(version)} dùng",
                )
            ],
            info={"what": "revoked", "node": node, "version": version, "index": index, "late": late},
        )

    def _on_downgrade_refused(self, node: str, e: dict[str, Any], t: float) -> None:
        if self._first("downgrade", node, e.get("offered")):
            self._item(
                t,
                "",
                "note",
                notes=[
                    (
                        node,
                        f"Từ chối quay về {_v(e.get('offered'))}: bản đang chạy được chốt sau "
                        f"(mục #{e.get('active_index')}, còn {_v(e.get('offered'))} "
                        f"ở mục #{e.get('offered_index')})",
                    )
                ],
            )

    def _on_chunk_rejected(self, node: str, e: dict[str, Any], t: float) -> None:
        source = str(e.get("source") or "")
        who = {ORIGIN: "kho gốc", PUSH: "trưởng phòng"}.get(source, source)
        self._item(t, "", "note", changes=[(node, {}, f"Loại một khối hỏng từ {who}: mã băm không khớp")])

    def _on_quarantine(self, node: str, e: dict[str, Any], t: float) -> None:
        self._item(
            t,
            "",
            "note",
            changes=[
                (
                    node,
                    {"quar": bool(e.get("on"))},
                    "Được báo: mình đang bị cách ly" if e.get("on") else "Được báo: mình hết bị cách ly",
                )
            ],
        )

    # --------------------------------------------------- validator, judge --
    def _on_serve(self, node: str, e: dict[str, Any], t: float) -> None:
        request = str(e.get("request_id") or "")
        validator = self.topology["validator"]
        if not request.startswith("eval-") or not validator:
            return
        version = int(e.get("version") or 0)
        self.eval_hosts.setdefault(version, set()).add(node)
        key = (-1, validator, node, version, "eval")
        item = self.edges.get(key)
        if item is None:
            item = self._item(
                t,
                f"eval:{version}",
                "anchor",
                stage=0,
                msgs=[self._msg(validator, node, "", "eval", 0, v=version, n=0)],
                changes=[
                    (validator, {"v": version, "stage": f"hỏi bộ đề {_v(version)}"}, "")
                ],
                info={"what": "eval", "version": version},
            )
            self.edges[key] = item
        if item["msgs"]:
            item["msgs"][0]["n"] += 1

    def _on_eval_answers(self, node: str, e: dict[str, Any], t: float) -> None:
        version, answered, total = (
            int(e.get("version") or 0),
            int(e.get("answered") or 0),
            int(e.get("total") or 0),
        )
        hosts = sorted(self.eval_hosts.get(version) or [])
        if total and answered >= total and hosts:
            msgs = [
                self._msg(
                    h,
                    node,
                    f"{answered} câu trả lời",
                    "eval-reply",
                    1,
                    v=version,
                    say=(f"Gửi {answered} câu trả lời bộ đề của {_v(version)} cho {{to}}", ""),
                )
                for h in hosts
            ]
            self._item(
                t,
                f"eval:{version}",
                "follow",
                stage=1,
                msgs=msgs,
                changes=[
                    (
                        node,
                        {"v": version, "stage": f"có {answered}/{total} câu trả lời"},
                        f"Nhận đủ {answered}/{total} câu trả lời bộ đề của {_v(version)}",
                    )
                ],
                info={
                    "what": "eval_answers",
                    "version": version,
                    "answered": answered,
                    "total": total,
                    "hosts": hosts,
                },
            )
        else:
            self._item(
                t,
                "",
                "note",
                changes=[
                    (
                        node,
                        {"v": version, "stage": f"chờ phòng thử nạp {_v(version)}"},
                        f"Hỏi bộ đề của {_v(version)}: phòng thử chưa trả lời ({answered}/{total} câu)",
                    )
                ],
            )

    def _on_review_collected(self, node: str, e: dict[str, Any], t: float) -> None:
        version = int(e.get("version") or 0)
        self._item(
            t,
            "read",
            "follow",
            changes=[
                (
                    node,
                    {"v": version, "stage": f"đã đọc gói {_v(version)}"},
                    f"Đọc xong gói {_v(version)} ({e.get('kind')}) từ kho gốc",
                )
            ],
            info={"what": "review", "version": version, "kind": e.get("kind")},
        )

    def _on_judge_start(self, node: str, e: dict[str, Any], t: float) -> None:
        version, cases, name = int(e.get("version") or 0), int(e.get("cases") or 0), str(e.get("judge") or "")
        self.judge_asked[version] = self._item(
            t,
            f"judge:{version}",
            "anchor",
            stage=0,
            msgs=[self._msg(node, JUDGE, f"chấm {cases} mục", "judge", 0, v=version, say=("", ""))],
            changes=[
                (
                    node,
                    {"stage": f"gửi giám khảo {cases} mục"},
                    f"Gửi giám khảo {name} chấm {cases} câu trả lời của {_v(version)}",
                ),
                (
                    JUDGE,
                    {"name": name, "v": version, "stage": f"đang chấm {_v(version)}", "verdict": ""},
                    f"Nhận {cases} câu trả lời của {_v(version)} để chấm",
                ),
            ],
            info={"what": "judge_start", "version": version, "cases": cases, "judge": name},
        )

    def _on_judge_verdict(self, node: str, e: dict[str, Any], t: float) -> None:
        version, verdict = int(e.get("version") or 0), str(e.get("verdict") or "")
        passed, total = e.get("passed"), e.get("total")
        word = "ĐẠT" if verdict == "pass" else "TRƯỢT"
        score = f"{passed}/{total}" if passed is not None and total else ""
        hard = e.get("decided_by") == "hard_checks"
        mk = "verdict-pass" if verdict == "pass" else "verdict-fail"
        asked = self.judge_asked.pop(version, None)
        if hard:
            if asked is not None:
                # failed hard checks end the grading before the judge is asked (evalset.grade): no arrow
                asked["msgs"] = []
                asked["changes"] = [
                    (node, {"stage": "kiểm cứng trước"}, f"Kiểm cứng {_v(version)} trước khi gọi giám khảo")
                ]
            msgs: list[dict[str, Any]] = []
            changes = [
                (
                    node,
                    {"stage": f"kiểm cứng: {word} {score}"},
                    f"Kiểm cứng chấm {_v(version)}: {word} {score}".strip(),
                ),
                (JUDGE, {"stage": "không cần chấm", "verdict": ""}, ""),
            ]
        else:
            msgs = [self._msg(JUDGE, node, f"{word} {score}".strip(), mk, 0, v=version, say=("", ""))]
            changes = [
                (
                    JUDGE,
                    {"stage": f"đã chấm {_v(version)}", "verdict": f"{word} {score}".strip()},
                    f"Chấm xong {_v(version)}: {word} {score}".strip(),
                ),
                (
                    node,
                    {"stage": f"giám khảo: {word} {score}"},
                    f"Giám khảo chấm {_v(version)}: {word} {score}".strip(),
                ),
            ]
        self._item(
            t,
            f"judge:{version}",
            "follow",
            stage=1,
            msgs=msgs,
            changes=changes,
            info={
                "what": "judge_verdict",
                "version": version,
                "verdict": verdict,
                "score": score,
                "hard": hard,
                "judge": e.get("judge"),
                "reason": str(e.get("reason") or ""),
            },
        )

    def _on_judge_unavailable(self, node: str, e: dict[str, Any], t: float) -> None:
        version = int(e.get("version") or 0)
        self._item(
            t,
            f"judge:{version}",
            "anchor",
            changes=[
                (JUDGE, {"stage": "không trả lời"}, f"Không chấm được {_v(version)}"),
                (node, {"stage": "giám khảo không trả lời"}, f"Giám khảo không trả lời: {e.get('error')}"),
            ],
            info={"what": "judge_unavailable", "version": version},
        )

    def _on_verdict_submitted(self, node: str, e: dict[str, Any], t: float) -> None:
        version, verdict = int(e.get("version") or 0), str(e.get("verdict") or "")
        word = "ĐẠT" if verdict == "pass" else "TRƯỢT"
        self._item(
            t,
            f"verdict:{version}",
            "anchor",
            stage=0,
            msgs=[
                self._msg(
                    node,
                    self._leader(),
                    f"phán quyết {word} (ký)",
                    "verdict-pass" if verdict == "pass" else "verdict-fail",
                    0,
                    v=version,
                    say=("", f"Nhận phán quyết {word} có chữ ký cho {_v(version)} từ {{src}}"),
                )
            ],
            changes=[
                (
                    node,
                    {"stage": f"đã gửi phán quyết {word}"},
                    f"Ký phán quyết {_v(version)} {word} rồi gửi leader Raft ghi vào log",
                )
            ],
            info={"what": "verdict_submitted", "version": version, "verdict": verdict},
        )

    def _on_verdict_rejected(self, node: str, e: dict[str, Any], t: float) -> None:
        self._item(
            t,
            "",
            "note",
            notes=[(node, f"Raft không nhận phán quyết {_v(e.get('version'))}: {e.get('detail')}")],
        )

    # ------------------------------------------------------------- barrier --
    def _on_tpc_phase1(self, node: str, e: dict[str, Any], t: float) -> None:
        txid, version = str(e.get("txid") or ""), int(e.get("version") or 0)
        parts = [p for p in e.get("participants") or [] if p in self.model]
        changes = [
            (
                p,
                {"tpc": {"tx": txid, "v": version, "st": "asked"}},
                f"Được hỏi: sẵn sàng chạy {_v(version)} chưa?",
            )
            for p in parts
        ]
        self._item(
            t,
            f"prepare:{txid}",
            "anchor",
            msgs=[
                self._msg(
                    node,
                    parts,
                    f"PREPARE {txid}",
                    "prepare",
                    0,
                    v=version,
                    say=(f"Hỏi {{to}}: sẵn sàng chạy {_v(version)} chưa?", ""),
                )
            ],
            changes=changes,
            info={"what": "prepare", "txid": txid, "version": version, "n": len(parts), "node": node},
        )

    def _on_tpc_round(self, node: str, e: dict[str, Any], t: float) -> None:
        txid, version, rnd = str(e.get("txid") or ""), int(e.get("version") or 0), int(e.get("round") or 0)
        msgs, changes = [], []
        for p in e.get("yes") or []:
            if p in self.model:
                msgs.append(
                    self._msg(
                        p,
                        node,
                        "SẴN SÀNG",
                        "vote-yes",
                        1 if rnd == 1 else 2,
                        v=version,
                        say=("", f"{{src}} báo sẵn sàng chạy {_v(version)}"),
                    )
                )
                patch: dict[str, Any] = {"tpc": {"tx": txid, "v": version, "st": "ready"}}
                dl = self.model[p].get("dl") or {}
                full = ""
                if dl.get("v") == version and dl.get("total"):
                    # a machine answers SẴN SÀNG only with every chunk; its progress report is throttled
                    patch["dl"] = {"v": version, "have": dl["total"], "total": dl["total"]}
                    full = f": đủ {dl['total']}/{dl['total']} khối"
                changes.append((p, patch, f"Báo sẵn sàng cho {_v(version)}{full or ': đủ khối, đã nạp sẵn'}"))
        waiting = e.get("waiting") or {}
        for p, pair in sorted(waiting.items()):
            if p not in self.model:
                continue
            have, total = (list(pair) + [0, 0])[:2]
            label = f"CHƯA SẴN SÀNG {have}/{total}" if total else "CHƯA SẴN SÀNG"
            before = self.wait_have.get((txid, p))
            stalled = False
            if before is None or have > before[0]:
                self.wait_have[(txid, p)] = (have, t)
            elif t - before[1] >= STALL_SHOWN:
                stalled = True
                self.wait_have[(txid, p)] = (have, t)
            if rnd == 1:
                msgs.append(
                    self._msg(
                        p, node, label, "vote-wait", 1, v=version,
                        say=("", f"{{src}} báo chưa sẵn sàng chạy {_v(version)} (còn thiếu khối)"),
                    )
                )
            elif stalled:
                # asked again and no new chunk for a while: the arrows that lead to an abort. (Machines
                # that are still downloading show it on their card's progress, without an arrow every round.)
                msgs.append(
                    self._msg(
                        node, p, "hỏi lại", "prepare", 0, v=version,
                        say=(
                            f"Hỏi lại {{to}}: sẵn sàng chạy {_v(version)} chưa?",
                            f"Bị hỏi lại: sẵn sàng chạy {_v(version)} chưa?",
                        ),
                    )
                )
                msgs.append(
                    self._msg(
                        p, node, f"{label}, đứng yên", "vote-wait", 2, v=version,
                        say=("", f"{{src}} vẫn chưa sẵn sàng, {STALL_WORDS} không có khối mới"),
                    )
                )
            reason = (e.get("reasons") or {}).get(p) or ""
            changes.append(
                (
                    p,
                    {"tpc": {"tx": txid, "v": version, "st": "wait", "have": have, "total": total}},
                    f"Báo chưa sẵn sàng cho {_v(version)}: mới có {have}/{total} khối"
                    if total
                    else f"Báo chưa sẵn sàng cho {_v(version)}: {_reason(reason) or 'đang chuẩn bị'}",
                )
            )
        info = {
            "what": "votes",
            "txid": txid,
            "version": version,
            "round": rnd,
            "yes": list(e.get("yes") or []),
            "ready": int(e.get("ready") or 0),
            "waiting": {p: list(x) for p, x in waiting.items()},
            "silent": list(e.get("silent") or []),
        }
        for p in e.get("silent") or []:
            if p in self.model:
                changes.append((p, {}, f"Không trả lời câu hỏi sẵn sàng chạy {_v(version)}"))
        self._item(
            t,
            f"votes:{txid}" if rnd == 1 else "flow",
            "anchor" if rnd == 1 else "flow",
            stage=1,
            msgs=msgs,
            changes=changes,
            info=info,
        )

    def _on_tpc_votes(self, node: str, e: dict[str, Any], t: float) -> None:
        txid = str(e.get("txid") or "")
        self._item(
            t,
            f"decide:{txid}",
            "anchor",
            stage=0,
            info={
                "what": "tally",
                "txid": txid,
                "yes": len(e.get("yes") or []),
                "reason": e.get("reason") or "",
                "blame": list(e.get("blame") or []),
                "seconds": e.get("seconds"),
            },
        )

    def _on_quarantined(self, node: str, e: dict[str, Any], t: float) -> None:
        target = str(e.get("target") or "")
        self._item(
            t,
            f"decide:{e.get('txid')}",
            "follow",
            stage=2,
            changes=[(target, {"quar": True}, "Bị Raft cách ly để không chặn cả đội")],
            info={"what": "quarantined", "node": target},
        )

    def _on_tpc_broadcast(self, node: str, e: dict[str, Any], t: float) -> None:
        txid, decision = str(e.get("txid") or ""), str(e.get("decision") or "")
        targets = [p for p in e.get("targets") or [] if p in self.model]
        index = next((i for i, tx in self.decision_tx.items() if tx == txid), 0)
        version = (self.raft_cmd.get(index) or {}).get("version")
        if decision == "commit":
            label, mk = f"COMMIT #{index}" if index else "COMMIT", "commit-tx"
            at = f" (mục #{index})" if index else ""
            say = (
                f"Báo {{to}}: chốt {_v(version)}{at}, chuyển sang bản mới",
                f"Nhận lệnh chốt {_v(version)}{at} từ {{src}}",
            )
        else:
            label, mk = f"ABORT {txid}", "abort-tx"
            say = ("Báo {to}: hủy rào, giữ bản đang chạy", "Nhận lệnh hủy rào từ {src}")
        changes = []
        if decision != "commit":
            for p in targets:
                tpc = self.model[p].get("tpc")
                if tpc and tpc.get("tx") == txid:
                    changes.append((p, {"tpc": dict(tpc, st="abort")}, "Giữ bản đang chạy vì rào bị hủy"))
        self._item(
            t,
            f"bcast:{txid}",
            "anchor",
            stage=0,
            msgs=[self._msg(node, targets, label, mk, 0, v=version, say=say)],
            changes=changes,
            info={
                "what": "broadcast",
                "txid": txid,
                "decision": decision,
                "n": len(targets),
                "index": index,
                "version": version,
                "node": node,
            },
        )

    def _on_tpc_done(self, node: str, e: dict[str, Any], t: float) -> None:
        txid, decision = str(e.get("txid") or ""), str(e.get("decision") or "")
        tpc = self.model.get(node, {}).get("tpc")
        patch = (
            {"tpc": dict(tpc, st="done" if decision == "commit" else "abort")}
            if tpc and tpc.get("tx") == txid
            else {}
        )
        self._item(t, f"bcast:{txid}", "follow", stage=1, changes=[(node, patch, "")])

    def _on_tpc_asked_raft(self, node: str, e: dict[str, Any], t: float) -> None:
        txid, decision = str(e.get("txid") or ""), str(e.get("decision") or "")
        leader = self._leader()
        self._item(
            t,
            f"ask:{txid}",
            "anchor",
            msgs=[
                self._msg(
                    node, leader, f"hỏi kết quả {txid}", "sync", 0, say=("", "{src} hỏi kết quả của rào")
                ),
                self._msg(
                    leader,
                    node,
                    "CHỐT" if decision == "commit" else "HỦY",
                    "sync",
                    1,
                    say=(f"Trả lời {{to}}: rào đã {'chốt' if decision == 'commit' else 'hủy'}", ""),
                ),
            ],
            changes=[
                (
                    node,
                    {},
                    "Không nghe được quyết định nên tự hỏi Raft: rào đã "
                    + ("chốt" if decision == "commit" else "hủy"),
                )
            ],
            info={"what": "asked", "txid": txid, "node": node},
        )

    # ------------------------------------------------------------ gateways --
    def _on_gateway_view(self, node: str, e: dict[str, Any], t: float) -> None:
        state = self.model.get(node)
        if state is None:
            return
        current, trial, index = (
            int(e.get("current") or 0),
            int(e.get("trial") or 0),
            int(e.get("current_index") or 0),
        )
        leader = self._leader()
        if current != state.get("v"):
            if current:
                label = f"{_v(current)} hiện hành #{index}"
                say = (f"Báo {{to}}: {_v(current)} là bản hiện hành (mục #{index})", "")
                text = f"Trả lời khách bằng {_v(current)}{_at(index)}"
            else:
                label = "chưa có bản hiện hành"
                say = ("Báo {to}: chưa có bản hiện hành", "")
                text = "Chưa có bản nào để trả lời khách"
            self._item(
                t,
                f"gw:{current}",
                "anchor",
                msgs=[self._msg(leader, node, label, "sync", 0, v=current, say=say)],
                changes=[(node, {"v": current, "trial": trial, "idx": index}, text)],
                info={"what": "gateway", "version": current, "index": index},
            )
        elif trial != state.get("trial"):
            if trial:
                self._item(
                    t,
                    f"trial:{trial}",
                    "follow",
                    stage=2,
                    msgs=[
                        self._msg(
                            leader,
                            node,
                            f"{_v(trial)} đang thử",
                            "sync",
                            3,
                            v=trial,
                            say=(f"Báo {{to}}: {_v(trial)} đang chạy thử", ""),
                        )
                    ],
                    changes=[
                        (
                            node,
                            {"trial": trial},
                            f"Biết {_v(trial)} đang chạy thử: "
                            "gửi thêm bản sao câu hỏi của khách sang phòng thử",
                        )
                    ],
                )
            else:
                self._item(
                    t, "", "note", changes=[(node, {"trial": 0}, "Thôi gửi bản sao câu hỏi sang phòng thử")]
                )

    def _on_user_reply(self, node: str, e: dict[str, Any], t: float) -> None:
        state = self.model.get(node)
        if state is None:
            return
        version = str(e.get("version") or 0)
        by = dict(state.get("by") or {})
        by[version] = by.get(version, 0) + 1
        state["by"] = by
        state["replies"] = int(state.get("replies") or 0) + 1
        key = (int(t / REPLY_BUCKET), node)
        item = self.replies.get(key)
        if item is None:
            item = self._item(t, "", "note", changes=[(node, {}, "")])
            self.replies[key] = item
            if len(self.replies) > 2000:
                self.replies.clear()
        item["changes"][0] = (node, {"replies": state["replies"], "by": dict(by)}, "")

    def _on_mixed_blocked(self, node: str, e: dict[str, Any], t: float) -> None:
        state = self.model.get(node)
        if state is None:
            return
        self._item(
            t,
            "",
            "note",
            changes=[
                (
                    node,
                    {"blocked": int(state.get("blocked") or 0) + 1},
                    f"Chặn một câu trả lời bằng {_v(e.get('got'))}: khách này đã dùng "
                    f"{_v(e.get('wanted'))}, không cho lùi bản",
                )
            ],
        )

    def _on_shadow_reply(self, node: str, e: dict[str, Any], t: float) -> None:
        host = str(e.get("served_by") or "")
        if host in self.model:
            self._edge(t, node, host, int(e.get("version") or 0), 0, "shadow", "flow", "flow")

    # -------------------------------------------------------------- faults --
    def _fault(self, t: float, kind: str, target: str, patch: dict[str, Any], text: str, **info: Any) -> None:
        self._item(
            t,
            f"fault:{kind}:{target}:{t}",
            "anchor",
            changes=[(target, patch, text)],
            info={"what": "fault", "kind": kind, "node": target, **info},
        )

    def _on_node_killed(self, node: str, e: dict[str, Any], t: float) -> None:
        target = str(e.get("target") or "")
        state = self.model.get(target, {})
        role = ""
        patch: dict[str, Any] = {"off": True}
        if state.get("kind") == "origin":
            role = "leader Raft" if state.get("role") == "leader" else "nút kho gốc"
            patch["role"] = "down"
            if target == self.raft_leader:
                self.raft_leader = ""
        elif state.get("lead"):
            role = f"trưởng phòng {state.get('room')}"
        self._fault(t, "killed", target, patch, "Bị tắt", role=role)

    def _on_node_restarted(self, node: str, e: dict[str, Any], t: float) -> None:
        target = str(e.get("target") or "")
        self.restarted.add(target)
        self.fault_t[target] = t
        state = self.model.get(target, {})
        patch: dict[str, Any] = {"off": False}
        if state.get("kind") == "origin":
            patch["role"] = "follower"
        self._fault(t, "restarted", target, patch, "Bật lại, đọc dữ liệu cũ trên ổ đĩa")

    def _on_fault_set(self, node: str, e: dict[str, Any], t: float) -> None:
        target = str(e.get("target") or "")
        if "stall" in e:
            on = bool(e.get("stall"))
            self._fault(
                t,
                "stall" if on else "unstall",
                target,
                {"stall": on},
                "Bị làm kẹt: vẫn sống nhưng không tải được khối" if on else "Hết bị kẹt",
            )
        elif e.get("corrupt_next"):
            self._fault(t, "corrupt", target, {}, "Sẽ gửi hỏng khối kế tiếp (lỗi giả lập)")

    def _on_slow(self, node: str, e: dict[str, Any], t: float) -> None:
        target = str(e.get("target") or "")
        on = bool(e.get("on", True))
        text = "Bị làm chậm đường truyền" if on else "Hết bị làm chậm"
        self._fault(t, "slow" if on else "unslow", target, {"slow": on}, text)

    def _on_partition(self, node: str, e: dict[str, Any], t: float) -> None:
        side, others = list(e.get("side") or []), list(e.get("others") or [])
        self._item(
            t,
            f"fault:partition:{t}",
            "anchor",
            changes=[(n, {"cut": True}, "Bị cắt mạng với nửa kia của phòng") for n in side + others],
            info={
                "what": "fault",
                "kind": "partition",
                "group": e.get("group"),
                "side": side,
                "others": others,
            },
        )

    def _on_isolate(self, node: str, e: dict[str, Any], t: float) -> None:
        target = str(e.get("target") or "")
        if target not in self.model:
            return
        on = bool(e.get("on", True))
        state = self.model.get(target, {})
        role = ""
        if state.get("kind") == "origin" and state.get("role") == "leader":
            role = "leader Raft"
        elif state.get("lead"):
            role = f"trưởng phòng {state.get('room')}"
        self._fault(t, "isolated" if on else "rejoined", target, {"cut": on},
                    "Bị cô lập: không máy nào liên lạc được với nó" if on else "Được nối lại mạng",
                    role=role)

    def _on_heal(self, node: str, e: dict[str, Any], t: float) -> None:
        cut = [n for n, s in self.model.items() if s.get("cut")]
        self._item(
            t,
            f"fault:heal:{t}",
            "anchor",
            changes=[(n, {"cut": False}, "Mạng được nối lại") for n in cut],
            info={"what": "fault", "kind": "heal"},
        )

    def _on_judge_blocked(self, node: str, e: dict[str, Any], t: float) -> None:
        on = bool(e.get("blocked"))
        self._fault(
            t,
            "judge_blocked" if on else "judge_open",
            JUDGE,
            {"stage": "bị chặn mạng" if on else ""},
            "Bị chặn mạng" if on else "Được mở lại mạng",
        )

    def _on_quarantine_lifted(self, node: str, e: dict[str, Any], t: float) -> None:
        target = str(e.get("target") or "")
        self._item(t, f"unquar:{target}", "follow", stage=2, changes=[(target, {"quar": False}, "")])

    # ------------------------------------------------------------- output --
    def build(self) -> dict[str, Any]:
        if self._cache is not None and self._cache[0] == self.rev:
            return self._cache[1]
        story = StoryBuilder(self).build()
        self._cache = (self.rev, story)
        return story


def snapshot_from_frame(frame: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Card states read from a dashboard frame: where a scene starts when it does not rebuild the fleet."""
    raft = frame.get("raft") or {}
    leaders = {room.get("room"): room.get("leader") for room in raft.get("rooms") or []}
    trial = int(raft.get("trial") or 0)
    out: dict[str, dict[str, Any]] = {}
    for o in frame.get("origins") or []:
        alive = bool(o.get("alive"))
        out[o["id"]] = {
            "role": o.get("role") if alive else "down",
            "term": int(o.get("term") or 0),
            "commit": int(o.get("commit") or 0),
            "off": not alive,
            "entry": f"#{o.get('commit')}" if o.get("commit") else "",
        }
    for p in frame.get("peers") or []:
        active = int(p.get("active") or 0)
        dead = [int(v) for v in p.get("dead") or []]
        dl = None
        progress = p.get("progress") or {}
        for key in sorted(progress, key=lambda k: -int(k)):
            have, total = progress[key]
            if int(key) > active and int(key) not in dead and have < total:
                dl = {"v": int(key), "have": int(have), "total": int(total)}
                break
        loaded = [int(v) for v in p.get("loaded") or []]
        out[p["id"]] = {
            "v": active,
            "lead": leaders.get(p.get("group")) == p["id"],
            "follows": p.get("leader") or "",
            "dl": dl,
            "off": not p.get("alive"),
            "slow": bool(p.get("slow")),
            "stall": bool(p.get("stalled")),
            "cut": bool(p.get("cut")),
            "quar": bool(p.get("quarantined")),
            "dead": dead,
            "trial": trial if trial and trial in loaded and trial != active else 0,
        }
    for g in frame.get("gateways") or []:
        if g.get("alive"):
            out[g["id"]] = {
                "v": int(g.get("current") or 0),
                "trial": int(g.get("trial") or 0),
                "idx": int(g.get("current_index") or 0),
                "replies": int(g.get("delivered") or 0),
            }
        else:
            out[g["id"]] = {"off": True}
    validator = frame.get("validator") or {}
    if validator.get("id"):
        out[validator["id"]] = {"off": not validator.get("alive", True)}
        out[JUDGE] = {"name": str(validator.get("judge") or "")}
    return out


# ====================================================================== builder ==
class StoryBuilder:
    """Groups a ``Story``'s items into beats (see the module docstring)."""

    def __init__(self, story: Story) -> None:
        self.s = story
        self.field_seq: dict[str, dict[str, int]] = {}

    def build(self) -> dict[str, Any]:
        beats = self._group(self.s.items)
        beats = self._tidy(beats)
        for prev, beat in zip(beats, beats[1:]):
            beat["t0"] = max(beat["t0"], prev["t0"])  # a beat told later never starts earlier
            beat["t1"] = max(beat["t1"], beat["t0"])
        initial = copy.deepcopy(self.s.initial)
        while beats and beats[0]["ph"] == "start":  # state notes before the first beat: the start state
            for it in beats.pop(0)["items"]:
                for node, patch, text in it["changes"]:
                    if node in initial:
                        initial[node].update({k: v for k, v in patch.items() if k != "_reset"})
                        if text:
                            initial[node]["last"] = text
        out = []
        for k, beat in enumerate(beats, start=1):
            out.append(self._render(k, beat))
        index = self._index(out)
        return {
            "topology": self.s.topology,
            "initial": initial,
            "beats": out,
            "steps": self.s.steps,
            "index": index,
            "pace": self.s.pace,
        }

    # ------------------------------------------------------------ grouping --
    @staticmethod
    def _new(item: dict[str, Any], ph: str) -> dict[str, Any]:
        return {"ph": ph, "items": [item], "t0": item["t"], "t1": item["t"], "ta": item["t"]}

    def _group(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Items in order → beats. An anchor opens a beat (or joins the beat of its phase when that
        is recent); a follow joins its cause's beat (the beat of its phase, or of the Raft entry it
        names) while that is recent; flows (chunk transfers, later vote rounds) collect in flow beats;
        notes (state only) go to the last beat."""
        beats: list[dict[str, Any]] = []
        by_ph: dict[str, dict[str, Any]] = {}
        by_ri: dict[int, dict[str, Any]] = {}

        def add(beat: dict[str, Any], item: dict[str, Any], anchor: bool = False) -> None:
            beat["items"].append(item)
            beat["t1"] = max(beat["t1"], item["t"])
            if anchor:
                beat["ta"] = item["t"]
            if item["ri"] and item["cls"] == "anchor":
                by_ri[item["ri"]] = beat

        def open_beat(item: dict[str, Any], ph: str) -> dict[str, Any]:
            last = beats[-1] if beats else None
            if last is not None and last["ph"] == "setup":
                last["closed"] = True
            beat = self._new(item, ph)
            beats.append(beat)
            if item["ri"]:
                by_ri[item["ri"]] = beat
            return beat

        for item in items:
            ph, cls = item["ph"], item["cls"]
            last = beats[-1] if beats else None
            if ph == "setup":
                if last is not None and last["ph"] in ("setup", "reset") and not last.get("closed"):
                    last["ph"] = "setup"
                    add(last, item)
                else:
                    beats.append(self._new(item, "setup"))
                if item["ph0"] and item["ph0"] != "setup":
                    by_ph[item["ph0"]] = beats[-1]  # late consequences of the set-up stay in it
                if item["ri"]:
                    by_ri[item["ri"]] = beats[-1]
                if item["info"].get("what") == "setup_end":
                    beats[-1]["closed"] = True
                continue
            if cls == "note" or (cls == "follow" and not ph):
                if last is None:
                    beats.append(self._new(item, "start"))
                else:
                    add(last, item)
                continue
            if cls == "follow":
                target = by_ri.get(item["ri"]) if item["ri"] else None
                target = target or by_ph.get(ph)
                if target is not None and item["t"] - target["ta"] <= FOLLOW_GAP:
                    add(target, item)
                    continue
                if last is not None and item["t"] - last["t1"] <= LATE_GAP and last["ph"] != "setup":
                    add(last, item)  # too late for its cause: told with what happens now
                    continue
                cls = "anchor"
            if cls == "anchor":
                target = by_ph.get(ph)
                kind = ph.split(":", 1)[0]
                if target is not None and not target.get("closed"):
                    later = beats[beats.index(target) + 1 :]
                    if kind in SPREAD and item["t"] - target["t0"] <= SPREAD[kind]:
                        add(target, item, anchor=True)
                        continue
                    if (
                        len(later) <= 2
                        and item["t"] - target["t1"] <= MERGE_GAP
                        and all(b["ph"] == "flow" for b in later)
                    ):
                        add(target, item, anchor=True)
                        continue
                by_ph[ph] = open_beat(item, ph)
                continue
            # flow
            if last is not None and last["ph"] == "flow":
                add(last, item)
            else:
                open_beat(item, "flow")
        return beats

    def _tidy(self, beats: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Fold flow beats with little to show into the next flow beat (or the previous beat), split
        long ones into slices."""
        out: list[dict[str, Any]] = []
        carry: list[dict[str, Any]] = []
        for i, beat in enumerate(beats):
            if beat["ph"] == "start":
                if out:
                    out[-1]["items"] += beat["items"]
                else:
                    out.append(beat)
                continue
            if beat["ph"] != "flow":
                out.append(beat)
                continue
            if carry:
                beat["items"][:0] = carry
                carry = []
            msgs = sum(len(it["msgs"]) for it in beat["items"])
            short = beat["t1"] - beat["t0"] < 0.4
            j = next((j for j in range(i + 1, len(beats)) if beats[j]["ph"] == "flow"), None)
            nxt = beats[j] if j is not None else None
            between = beats[i + 1 : j] if j is not None else []
            votes = any(m["mk"] in VOTE_KINDS for it in beat["items"] for m in it["msgs"])
            # transfers may wait past a Raft write, but votes never move past another step, and nothing
            # moves past a fault, a decision or a restart
            blocked = any(b["ph"].split(":", 1)[0] in CARRY_STOPS for b in between) or (votes and between)
            soon = nxt is not None and nxt["t0"] - beat["t1"] < 1.0 and not blocked
            if soon and (msgs == 0 or short):
                # a few transfers (or only progress) between two steps: told with the next transfers, so
                # the cards do not move ahead of the step that explains it
                carry = beat["items"]
                continue
            if msgs == 0 or (short and not votes):
                # a short burst that cannot wait for the next transfers: its cards move with the step
                # before, without arrows of its own
                if out:
                    for it in beat["items"]:
                        it["quiet"] = True
                    out[-1]["items"] += beat["items"]
                    out[-1]["t1"] = max(out[-1]["t1"], beat["t1"])
                else:
                    out.append(beat)
                continue
            out.extend(self._slices(beat))
        if carry:
            out.append({"ph": "flow", "items": carry, "t0": carry[0]["t"], "t1": carry[-1]["t"]})
        return out

    def _slices(self, beat: dict[str, Any]) -> list[dict[str, Any]]:
        span = beat["t1"] - beat["t0"]
        n = max(1, min(MAX_SLICES, math.ceil(span / SLICE - 0.25)))
        if n == 1:
            return [beat]
        edges = [beat["t0"] + span * i / n for i in range(1, n)]
        parts: list[list[dict[str, Any]]] = [[] for _ in range(n)]
        for item in beat["items"]:
            j = sum(1 for e in edges if item["t"] >= e)
            parts[j].append(item)
        out = []
        for part in parts:
            if not part:
                continue
            if not any(it["msgs"] for it in part) and out:
                out[-1]["items"] += part
                out[-1]["t1"] = part[-1]["t"]
                continue
            out.append({"ph": "flow", "items": part, "t0": part[0]["t"], "t1": part[-1]["t"]})
        if len(out) > 1:
            for j, b in enumerate(out, start=1):
                b["slice"] = (j, len(out))
        return out

    # ----------------------------------------------------------- rendering --
    def _render(self, k: int, beat: dict[str, Any]) -> dict[str, Any]:
        items = sorted(beat["items"], key=lambda it: it["seq"])
        setup = beat["ph"] == "setup"
        msgs = [] if setup else self._messages(items)
        changes: dict[str, dict[str, Any]] = {}
        lasts: dict[str, str] = {}
        for it in items:
            for node, patch, text in it["changes"]:
                patch = self._fresh(node, patch, it["seq"])
                if patch.get("_reset"):
                    changes[node] = dict(patch)
                elif patch:
                    changes.setdefault(node, {}).update(patch)
                if text and self._fresh(node, {"last": text}, it["seq"]):
                    lasts[node] = text
        lines = self._lines(items, msgs)
        for m in msgs:  # what only the timeline lines needed
            for key in PRIVATE_MSG_KEYS:
                m.pop(key, None)
        for node, texts in lines.items():
            if node not in lasts and texts and node in self.s.model:
                lasts[node] = texts[-1]
        title, why = self._words(beat, items, msgs, lasts)
        focus: list[str] = []
        for m in msgs:
            for n in [m["from"], *m["to"]]:
                if n not in focus:
                    focus.append(n)
        for node, text in lasts.items():
            if node not in focus:
                focus.append(node)
            changes.setdefault(node, {})["last"] = text
        for node in changes:
            if node not in focus and len(changes[node]) > 1:
                focus.append(node)
        steps = self.s.steps
        step = 0
        for st in steps:
            if st["t"] <= beat["t0"] + 0.05:
                step = st["k"]
        return {
            "k": k,
            "t0": beat["t0"],
            "t1": beat["t1"],
            "ph": beat["ph"],
            "title": title,
            "why": why,
            "messages": msgs,
            "focus": focus,
            "changes": changes,
            "step": step,
            "waves": max((m["w"] for m in msgs), default=-1) + 1,
            "lines": lines,
        }

    def _fresh(self, node: str, patch: dict[str, Any], seq: int) -> dict[str, Any]:
        """The part of a patch that is newer than what earlier beats set (an item told in a later
        beat than its place in time must not undo a newer state)."""
        seen = self.field_seq.setdefault(node, {})
        if patch.get("_reset"):
            self.field_seq[node] = {key: seq for key in patch}
            return patch
        out = {}
        for key, value in patch.items():
            if seen.get(key, -1) <= seq:
                seen[key] = seq
                out[key] = value
        return out

    def _messages(self, items: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """Messages of a beat: aggregated per edge, waves made consecutive across the items' stages."""
        stages = sorted({it["stage"] for it in items if it["msgs"] and not it.get("quiet")})
        offset, base = {}, 0
        for st in stages:
            offset[st] = base
            base += max(m["w"] for it in items if it["stage"] == st for m in it["msgs"]) + 1
        agg: dict[tuple[Any, ...], dict[str, Any]] = {}
        for it in items:
            if it.get("quiet"):
                continue
            for m in it["msgs"]:
                w = m["w"] + offset.get(it["stage"], 0)
                mk = m["mk"]
                if mk in ("chunk", "upload", "read", "shadow", "eval", "repair"):
                    key: tuple[Any, ...] = (mk, m["from"], tuple(m["to"]), m.get("v"), w)
                elif mk in ("append", "ack", "commit"):
                    key = (mk, m["from"], tuple(m["to"]), w)
                elif (
                    mk in ("vote-wait", "vote-yes", "prepare")
                    and it["info"].get("what") == "votes"
                    and it["info"].get("round", 1) > 1
                ):
                    key = (mk, m["from"], tuple(m["to"]), w)
                else:
                    key = (mk, m["from"], tuple(m["to"]), m["label"], w)
                cur = agg.get(key)
                if cur is None:
                    cur = agg[key] = dict(m, w=w)
                    if "idx" in m:
                        cur["lo"] = cur["hi"] = m["idx"]
                    continue
                if mk in ("chunk", "upload", "read", "shadow", "eval", "repair"):
                    cur["n"] = cur.get("n", 0) + m.get("n", 0)
                    cur["bytes"] = cur.get("bytes", 0) + m.get("bytes", 0)
                    cur["push"] = cur.get("push") or m.get("push")
                    if "ks" in m:
                        cur["ks"] = [*cur.get("ks", []), *m["ks"]]
                        cur["of"] = m["of"]
                elif "idx" in m:
                    cur["lo"], cur["hi"] = min(cur["lo"], m["idx"]), max(cur["hi"], m["idx"])
                else:
                    cur["label"] = m["label"]
                    cur["n"] = cur.get("n", 1) + 1
        out = []
        for m in agg.values():
            mk = m["mk"]
            if mk in ("chunk", "upload", "read", "repair"):
                if not m.get("n"):
                    continue
                m["label"] = f"{m['n']} khối"
                if mk == "repair":
                    m["label"] += " chép bù"
            elif mk == "shadow":
                m["label"] = f"{m['n']} câu shadow"
            elif mk == "eval":
                m["label"] = f"câu hỏi bộ đề ×{m['n']}"
            elif mk == "append":
                m["label"] = f"AppendEntries {_idx(m['lo'], m['hi'])}"
            elif mk == "ack":
                m["label"] = f"đã ghi {_idx(m['lo'], m['hi'])}"
            elif mk == "commit":
                m["label"] = f"commit {_idx(m['lo'], m['hi'])}"
            m.pop("idx", None)
            out.append(m)
        # one message per (sender, label, wave) when it went to several nodes
        merged: dict[tuple[Any, ...], dict[str, Any]] = {}
        final = []
        for m in out:
            if m["mk"] in ("chunk", "upload", "read", "shadow"):
                final.append(m)
                continue
            key = (m["from"], m["mk"], m["label"], m["w"], m.get("v"))
            cur = merged.get(key)
            if cur is None:
                merged[key] = m
                final.append(m)
            else:
                cur["to"] = cur["to"] + [d for d in m["to"] if d not in cur["to"]]
        waves = {w: j for j, w in enumerate(sorted({m["w"] for m in final}))}
        for m in final:
            m["w"] = waves[m["w"]]
        final.sort(key=lambda m: (m["w"], -(m.get("n") or 0)))
        for j, m in enumerate(final):
            m["id"] = j
            if "lo" in m:
                m["_idx"] = _idx(m["lo"], m["hi"])  # for the timeline lines; dropped with "say"
            m.pop("lo", None)
            m.pop("hi", None)
        return final

    def _lines(self, items: list[dict[str, Any]], msgs: list[dict[str, Any]]) -> dict[str, list[str]]:
        """Every node's timeline lines in this beat, in words: one short sentence each, saying what the
        node sent or received and why, then what changed on it."""
        order: list[tuple[str, str]] = []  # (node, template) in the order they happened
        sources: dict[tuple[str, str], list[str]] = {}  # the senders a receiving line names

        def add(node: str, text: str, src: str = "") -> None:
            if not text:
                return
            key = (node, text)
            if key not in sources:
                sources[key] = []
                order.append(key)
            if src and src not in sources[key]:
                sources[key].append(src)

        for m in msgs:
            to = m["to"]
            target = f"{len(to)} máy" if len(to) > 3 else ", ".join(to)
            send, recv = self._say(m)
            add(m["from"], send.replace("{to}", target))
            for d in to:
                add(d, recv, m["from"])
        for it in items:
            for node, _patch, text in it["changes"]:
                add(node, text)
            for node, text in it["notes"]:
                add(node, text)
        lines: dict[str, list[str]] = {}
        for node, text in order:
            text = text.replace("{src}", _names(sources[(node, text)]))
            if text not in lines.setdefault(node, []):
                lines[node].append(text)
        return lines

    def _say(self, m: dict[str, Any]) -> tuple[str, str]:
        """(sender's line, receiver's line) of a message; ``{to}`` and ``{src}`` are filled in later."""
        mk, src, dst = m["mk"], m["from"], m["to"][0]
        s = self.s
        n, v = int(m.get("n") or 0), m.get("v")
        if mk in ("chunk", "upload", "read", "repair"):
            what = _chunks(n, m.get("ks"), int(m.get("of") or 0))
            of = "" if mk == "read" else _of(v)
            if mk == "upload":
                return f"Tải {what}{of} lên kho gốc {{to}}", f"Nhận {what}{of} từ người phát hành"
            if mk == "read":
                return (
                    f"Gửi {what} của gói cho {{to}} đọc",
                    f"Đọc {what} của gói từ kho gốc {src}, băm lại từng khối để kiểm tra",
                )
            if mk == "repair":
                return (
                    f"Chép bù {what}{of} sang {{to}}: mỗi khối phải có 2 bản trên kho gốc",
                    f"Nhận {what}{of} chép bù từ {src}",
                )
            if src in s.topology["origins"]:
                return f"Gửi {what}{of} cho {{to}}", f"Nhận {what}{of} từ kho gốc {src}"
            room_src, room_dst = s.room_of.get(src, ""), s.room_of.get(dst, "")
            if room_src and room_src != room_dst:
                return (
                    f"Chuyển {what}{of} sang {{to}}, phòng {room_dst} (relay liên phòng)",
                    f"Nhận {what}{of} từ {src}, phòng {room_src} (relay liên phòng)",
                )
            return f"Chia {what}{of} cho {{to}} (trong phòng)", f"Nhận {what}{of} từ {src} (trong phòng)"
        if mk == "shadow":
            return (
                f"Gửi bản sao {n} câu hỏi của khách cho {{to}} chạy thử {_v(v)}",
                f"Nhận bản sao {n} câu hỏi của khách từ {src} để chạy thử {_v(v)}",
            )
        if mk == "eval":
            return (
                f"Hỏi {{to}} {n} câu trong bộ đề cố định của {_v(v)}",
                f"Nhận {n} câu hỏi bộ đề của {_v(v)} từ {src}",
            )
        idx = m.get("_idx", "")
        if mk == "append":
            return f"Gửi mục {idx} của log Raft cho {{to}} chép", ""
        if mk == "ack":
            return f"Báo {{to}}: đã chép mục {idx}", f"{{src}} xác nhận đã chép mục {idx}"
        if mk == "commit":
            return f"Báo {{to}}: mục {idx} đã chốt, áp dụng được", ""
        if "say" in m:
            return m["say"]
        return f"Gửi {m['label']} cho {{to}}", f"Nhận {m['label']} từ {{src}}"

    def _index(self, beats: list[dict[str, Any]]) -> dict[str, list[list[Any]]]:
        index: dict[str, list[list[Any]]] = {}
        for beat in beats:
            for node, lines in beat.pop("lines").items():
                for text in lines:
                    index.setdefault(node, []).append([beat["k"], beat["t0"], text])
        return index

    # --------------------------------------------------------------- words --
    def _words(
        self,
        beat: dict[str, Any],
        items: list[dict[str, Any]],
        msgs: list[dict[str, Any]],
        lasts: dict[str, str],
    ) -> tuple[str, str]:
        ph = beat["ph"]
        kind = ph.split(":", 1)[0]
        infos = [it["info"] for it in items if it["info"]]
        raft = [i for i in infos if i.get("what") == "raft"]
        fn = getattr(self, f"_w_{kind}", None)
        if fn is not None:
            words = fn(ph, infos, raft, msgs, beat)
            if words:
                return words
        if raft:
            return self._raft_title(
                raft
            ), "Mọi quyết định đi qua log Raft: entry chỉ có hiệu lực khi đa số origin đã ghi"
        said = [f"{node}: {text}" for node, text in lasts.items() if text]
        if said:
            more = f" (+{len(said) - 2})" if len(said) > 2 else ""
            return "; ".join(said[:2]) + more, ""
        return "Diễn biến", ""

    @staticmethod
    def _raft_title(raft: list[dict[str, Any]]) -> str:
        lo, hi = min(r["index"] for r in raft), max(r["index"] for r in raft)
        words = []
        for r in raft:
            if r["words"] not in words:
                words.append(r["words"])
        return f"Raft {_idx(lo, hi)}: " + "; ".join(words)

    def _w_reset(self, ph, infos, raft, msgs, beat):
        topo = self.s.topology
        rooms = topo["rooms"]
        per = len(rooms[0]["machines"]) if rooms else 0
        return (
            f"Đội máy mới: {len(topo['origins'])} nút kho gốc, {len(rooms)} phòng × {per} máy",
            "Bắt đầu từ đầu: chưa có leader Raft, chưa có phiên bản nào",
        )

    def _w_setup(self, ph, infos, raft, msgs, beat):
        top = 0
        for it in beat["items"]:
            for _node, patch, _text in it["changes"]:
                if isinstance(patch.get("v"), int) and it["info"].get("what") != "gateway":
                    top = max(top, patch["v"])
        target = f" lên {_v(top)}" if top else ""
        return (
            f"Dựng sân khấu: đội máy mới, tua nhanh{target}",
            "Phần chuẩn bị chạy nhanh, không giới hạn băng thông; cảnh chính bắt đầu ở bước sau",
        )

    def _w_elect(self, ph, infos, raft, msgs, beat):
        leader = next((i for i in infos if i.get("what") == "leader"), None)
        cand = next((i for i in infos if i.get("what") == "election"), None)
        votes = [i for i in infos if i.get("what") == "vote" and i.get("granted")]
        term = ph.split(":", 1)[1]
        if leader is not None:
            got = f" (phiếu của {', '.join(v['node'] for v in votes)})" if votes else ""
            title = f"Bầu leader Raft: {leader['node']} thắng nhiệm kỳ {term}{got}"
        elif cand is not None:
            title = f"{cand['node']} ứng cử leader Raft nhiệm kỳ {term}"
        else:
            title = f"Leader Raft nhiệm kỳ {term}"
        return (
            title,
            "Raft cần đúng một leader mỗi nhiệm kỳ, được đa số bầu; mọi quyết định đi qua log của nó",
        )

    def _w_members(self, ph, infos, raft, msgs, beat):
        if not raft:
            return None
        sizes = {room["id"]: len(room["machines"]) for room in self.s.topology["rooms"]}
        parts, changed = [], []
        for r in raft:
            res = r.get("result") or {}
            group = res.get("group")
            if not group:
                continue
            live, size = len(res.get("live") or []), sizes.get(group, 0)
            prev_live = r.get("prev_live")
            leader = res.get("leader") or "—"
            if r.get("prev") and r["prev"] != leader:
                part = f"{group}: {r['prev']} → {leader}"
            else:
                part = f"{group} = {leader}"
            if prev_live is not None and live > prev_live:
                part += f" (có lại {live}/{size} máy)" if live == size else f" ({live}/{size} máy sống)"
            elif live < size:
                part += f" ({live}/{size} máy sống)"
            parts.append(part)
            if r.get("prev") and r["prev"] != res.get("leader"):
                changed.append((r["prev"], res.get("leader"), group))
        lo, hi = min(r["index"] for r in raft), max(r["index"] for r in raft)
        title = f"Raft {_idx(lo, hi)}: trưởng phòng " + ", ".join(parts)
        why = (
            "Không bầu trong phòng: leader Raft chọn theo nhịp tim rồi ghi vào log; máy chỉ theo phân công "
            "có chỉ số Raft cao hơn"
        )
        back = [
            r
            for r in raft
            if r.get("prev_live") is not None
            and len((r.get("result") or {}).get("live") or []) > r["prev_live"]
        ]
        gone = [
            r
            for r in raft
            if r.get("prev_live") is not None
            and len((r.get("result") or {}).get("live") or []) < r["prev_live"]
        ]
        if back and not changed:
            why = (
                "Leader Raft lại nghe nhịp tim của máy vừa bật: ghi danh sách phòng mới vào log; "
                "trưởng phòng giữ nguyên"
            )
        elif gone and not changed:
            why = (
                "Leader Raft mất nhịp tim của một máy: ghi danh sách phòng mới vào log; trưởng phòng "
                "chỉ đổi khi chính nó im lặng"
            )
        if changed:
            old, new, group = changed[0]
            why = (
                f"Leader Raft không còn nghe nhịp tim của {old} → giao phòng {group} cho {new}; máy chỉ theo "
                "phân công có chỉ số Raft cao hơn nên không có hai trưởng phòng"
            )
        return title, why

    def _w_create(self, ph, infos, raft, msgs, beat):
        pub = next((i for i in infos if i.get("what") == "publish"), None)
        version = ph.split(":", 1)[1]
        idx = f" → Raft #{raft[0]['index']} ghi v{version} (đã tải lên)" if raft else ""
        title = f"Manifest v{version} đã ký{idx}" if pub else self._raft_title(raft) if raft else None
        return (
            (
                title,
                "Leader kiểm chữ ký operator và đủ W=2 bản của mọi khối rồi mới ghi; phiên bản chỉ "
                "tồn tại khi đa số origin đã ghi",
            )
            if title
            else None
        )

    def _w_upload(self, ph, infos, raft, msgs, beat):
        n = sum(m.get("n", 0) for m in msgs if m["mk"] == "upload")
        targets = sorted({d for m in msgs if m["mk"] == "upload" for d in m["to"]})
        v = next((m.get("v") for m in msgs if m.get("v")), 0)
        what = f" {_v(v)}" if v else ""
        return (
            f"Người phát hành tải{what} lên kho gốc: {n} bản khối vào {', '.join(targets)}",
            "W=2: mỗi khối nằm trên ít nhất 2 trong 3 nút kho gốc, mất 1 nút vẫn còn",
        )

    def _w_repair(self, ph, infos, raft, msgs, beat):
        rep = [m for m in msgs if m["mk"] == "repair"]
        n = sum(m.get("n", 0) for m in rep)
        pairs = ", ".join(sorted({f"{m['from']} → {d}" for m in rep for d in m["to"]}))
        return (
            f"Leader Raft chép bù {n} khối chỉ còn 1 bản trên kho gốc: {pairs}",
            "Mỗi khối phải nằm trên 2 nút kho gốc (W=2); mất một nút thì leader tự chép bù sang nút khác",
        )

    def _w_trial(self, ph, infos, raft, msgs, beat):
        room = self.s.topology.get("trial") or "?"
        version = ph.split(":", 1)[1]
        idx = f"Raft #{raft[0]['index']}: " if raft else ""
        return (
            f"{idx}v{version} vào phòng thử {room}",
            "Mỗi lúc chỉ một bản thử, chỉ trong phòng thử; người dùng vẫn nhận bản hiện hành",
        )

    def _w_approve(self, ph, infos, raft, msgs, beat):
        version = ph.split(":", 1)[1]
        idx = f"Raft #{raft[0]['index']}: " if raft else ""
        return (
            f"{idx}duyệt tay v{version}",
            "Bản đầu tiên chưa có bản cũ để so nên được duyệt tay; các bản sau phải qua giám khảo",
        )

    def _w_trialload(self, ph, infos, raft, msgs, beat):
        nodes = list(dict.fromkeys(i["node"] for i in infos if i.get("what") == "trialload"))
        version = ph.split(":", 1)[1]
        return (
            f"{', '.join(nodes)} nạp v{version} bên cạnh bản đang chạy để thử",
            "Máy ứng dụng phòng thử chạy song song hai bản; chỉ validator và câu hỏi sao chép "
            "chạm vào bản thử",
        )

    def _w_eval(self, ph, infos, raft, msgs, beat):
        version = ph.split(":", 1)[1]
        ans = next((i for i in infos if i.get("what") == "eval_answers"), None)
        asked = sum(m.get("n", 0) for m in msgs if m["mk"] == "eval")
        hosts = sorted({d for m in msgs if m["mk"] == "eval" for d in m["to"]})
        got = f": {ans['answered']}/{ans['total']} câu có trả lời" if ans else ""
        return (
            f"Validator hỏi {', '.join(hosts) or 'phòng thử'} {asked} câu bộ đề cố định của v{version}{got}",
            "Bộ đề cố định nằm trong gói; câu hỏi thật của người dùng không gửi cho giám khảo",
        )

    def _w_read(self, ph, infos, raft, msgs, beat):
        # (a chunk shared by several versions is stored once, so no version is named here)
        reads = [m for m in msgs if m["mk"] == "read"]
        n = sum(m.get("n", 0) for m in reads)
        review = next((i for i in infos if i.get("what") == "review"), None)
        what = f"gói {review['kind']}" if review else "bộ đề và tiêu chí"
        return (
            f"Validator đọc {what} từ kho gốc ({n} khối, băm lại từng khối)",
            "Bộ đề cố định và tiêu chí nằm trong chính gói đã ký; băm lại từng khối nên không ai tráo "
            "được đề. Bản hiện hành được đọc để so sánh",
        )

    def _w_lateflag(self, ph, infos, raft, msgs, beat):
        info = next((i for i in infos if i.get("what") == "revoked"), {})
        node, v = info.get("node"), info.get("version")
        return (
            f"{node} vừa bật lại hỏi Raft: thấy cờ thu hồi {_v(v)} (#{info.get('index')}) → xoá khối "
            f"{_v(v)}, không bao giờ nạp",
            "Cờ thu hồi nằm trong log Raft nên máy tắt lúc thu hồi vẫn thấy khi bật lại",
        )

    def _w_judge(self, ph, infos, raft, msgs, beat):
        start = next((i for i in infos if i.get("what") == "judge_start"), None)
        verdict = next((i for i in infos if i.get("what") == "judge_verdict"), None)
        version = ph.split(":", 1)[1]
        if verdict is not None:
            word = "ĐẠT" if verdict["verdict"] == "pass" else "TRƯỢT"
            score = verdict.get("score") or ""
            if verdict.get("hard"):
                title = f"Kiểm cứng của validator đánh {word} v{version} ({score}): không cần gọi giám khảo"
            else:
                title = f"Giám khảo {verdict.get('judge') or ''} chấm v{version}: {word} {score}".strip()
        elif start is not None:
            title = f"Giám khảo {start['judge']} chấm v{version} ({start['cases']} mục)"
        else:
            title = f"Giám khảo không chấm được v{version}"
        why = "Kiểm cứng (luật trong code) chạy trước; giám khảo chấm 2 lần đảo thứ tự, ngưỡng 80%"
        if verdict is not None and verdict.get("reason"):
            why = verdict["reason"].rstrip(". ")
        return title, why

    def _w_verdict(self, ph, infos, raft, msgs, beat):
        version = ph.split(":", 1)[1]
        sub = next((i for i in infos if i.get("what") == "verdict_submitted"), None)
        res = (raft[0].get("result") or {}) if raft else {}
        cmd = raft[0]["cmd"] if raft else ""
        idx = f"Raft #{raft[0]['index']}" if raft else "Raft"
        if cmd == "revoke":
            return (
                f"{idx}: người vận hành ghi cờ thu hồi v{version}",
                "Cờ thu hồi nằm trong log Raft: máy nào cũng sẽ thấy, kể cả máy đang tắt",
            )
        passed = (res.get("verdict") or (sub or {}).get("verdict")) == "pass"
        if passed:
            return (
                f"Phán quyết ĐẠT (có chữ ký) → {idx}: v{version} đã duyệt",
                "Phán quyết ký bằng khóa của validator; Raft ghi nó nên không ai bỏ qua được",
            )
        return (
            f"Phán quyết TRƯỢT → {idx} ghi cờ thu hồi v{version}",
            "Cờ thu hồi nằm trong log Raft: máy nào cũng sẽ thấy, kể cả máy đang tắt khi bật lại",
        )

    def _w_tpc(self, ph, infos, raft, msgs, beat):
        idx = f"Raft #{raft[0]['index']}: " if raft else ""
        version = raft[0].get("version") if raft else None
        return (
            f"{idx}mở rào hỏi sẵn sàng" + (f" cho {_v(version)}" if version else ""),
            "Rào 2PC: chỉ chốt khi mọi máy đã đủ khối và nạp xong bản mới; lệnh mở rào nằm trong log",
        )

    def _w_prepare(self, ph, infos, raft, msgs, beat):
        info = next((i for i in infos if i.get("what") == "prepare"), {})
        return (
            f"Leader {info.get('node', '')} hỏi {info.get('n', 0)} máy: "
            f"sẵn sàng chạy {_v(info.get('version'))}? "
            f"(PREPARE)",
            "Máy chưa đủ khối trả lời 'chưa sẵn sàng' kèm số khối rồi tải ngay; leader hỏi lại mỗi nhịp",
        )

    def _w_votes(self, ph, infos, raft, msgs, beat):
        info = next((i for i in infos if i.get("what") == "votes"), {})
        ready, waiting = info.get("ready", 0), len(info.get("waiting") or {})
        if ready == 0 and waiting:
            title = f"Chưa máy nào SẴN SÀNG: {waiting} máy trả lời CHƯA kèm số khối đã có"
        else:
            title = f"{ready} máy SẴN SÀNG"
            if waiting:
                title += f", {waiting} máy CHƯA ({_names(sorted(info['waiting']))})"
        silent = info.get("silent") or []
        if silent:
            title += f"; {len(silent)} máy không trả lời"
        if ready and not waiting and not silent:
            return (
                f"Cả {ready} máy trả lời SẴN SÀNG ngay: đã đủ khối và đã nạp sẵn {_v(info.get('version'))}",
                "Máy chỉ trả lời SẴN SÀNG khi đã có đủ khối và nạp xong bản mới bên cạnh bản đang chạy",
            )
        return (
            title,
            "Leader chờ khi số khối của máy chưa sẵn sàng còn tăng; chỉ máy đứng yên cả một cửa sổ "
            "mới bị đổ lỗi",
        )

    def _w_flow(self, ph, infos, raft, msgs, beat):
        chunk = [m for m in msgs if m["mk"] == "chunk"]
        versions = sorted({m.get("v") for m in chunk if m.get("v")})
        vs = "/".join(_v(v) for v in versions) or "khối"
        origins = set(self.s.topology["origins"])
        from_origin = sum(m.get("n", 0) for m in chunk if m["from"] in origins)
        total = sum(m.get("n", 0) for m in chunk)
        yes = sorted({m["from"] for m in msgs if m["mk"] == "vote-yes"})
        waits = sorted({m["from"] for m in msgs if m["mk"] == "vote-wait"})
        sl = beat.get("slice")
        part = f" ({sl[0]}/{sl[1]})" if sl else ""
        bits = []
        if chunk:
            if from_origin and from_origin >= total * 0.5:
                bits.append(
                    f"Tải {vs}{part}: trưởng phòng kéo {from_origin} khối từ kho gốc, chia trong phòng"
                )
            elif from_origin:
                bits.append(
                    f"Tải {vs}{part}: {from_origin} khối từ kho gốc, {total - from_origin} khối giữa các máy"
                )
            else:
                bits.append(f"Tải {vs}{part}: các máy trong phòng chia nhau {total} khối")
        if yes:
            bits.append(f"{len(yes)} máy báo SẴN SÀNG")
        if waits:
            bits.append(f"{_names(waits)} vẫn CHƯA SẴN SÀNG, hơn {STALL_WORDS} không có khối mới")
        shadow = sum(m.get("n", 0) for m in msgs if m["mk"] == "shadow")
        if shadow:
            hosts = ", ".join(sorted({d for m in msgs if m["mk"] == "shadow" for d in m["to"]}))
            bits.append(
                f"Gateway sao chép {shadow} câu hỏi sang {hosts} (shadow)"
                if not chunk
                else f"gateway sao chép {shadow} câu hỏi sang {hosts}"
            )
        if not bits:
            return None
        why = (
            (
                "Kho gốc gửi mỗi khối khoảng một lần cho mỗi phòng; trong phòng các máy chia nhau (P2P), "
                "khối hiếm nhất trước"
            )
            if chunk
            else "Bản sao câu hỏi chỉ để đếm và kiểm khói; người dùng vẫn nhận câu trả lời của bản hiện hành"
        )
        if waits and not chunk:
            why = "Máy không tải thêm khối nào trong cả một cửa sổ sẽ bị đổ lỗi và rào bị hủy"
        return " · ".join(bits), why

    def _w_decide(self, ph, infos, raft, msgs, beat):
        tally = next((i for i in infos if i.get("what") == "tally"), None)
        quarantined = [i["node"] for i in infos if i.get("what") == "quarantined"]
        res = (raft[0].get("result") or {}) if raft else {}
        idx = f"Raft #{raft[0]['index']}" if raft else "Raft"
        version = raft[0].get("version") if raft else None
        if res.get("decision") == "commit" or (tally and not tally.get("reason") and not raft):
            n = tally["yes"] if tally else ""
            return (
                f"Đủ {n} phiếu SẴN SÀNG → {idx} CHỐT {_v(version)} làm bản hiện hành",
                "Điểm chốt duy nhất: một entry Raft vừa ghi quyết định vừa đặt bản hiện hành",
            )
        reason = (tally or {}).get("reason") or res.get("reason") or ""
        blame = (tally or {}).get("blame") or []
        why_words = {
            "stalled": f"{_names(blame)} không tải thêm khối nào cả một cửa sổ",
            "timeout": f"chạm trần thời gian, {_names(blame)} chưa xong",
        }.get(reason, _reason(reason))
        title = f"{why_words} → {idx} HỦY rào" if why_words else f"{idx} HỦY rào"
        if quarantined or res.get("quarantined"):
            title += f"; cách ly {_names(quarantined or res.get('quarantined'))}"
        return title, (
            "Hủy rồi thử lại sau một khoảng nghỉ; bị đổ lỗi đủ số lần thì bị cách ly để cả đội "
            "không bị chặn mãi"
        )

    def _w_bcast(self, ph, infos, raft, msgs, beat):
        info = next((i for i in infos if i.get("what") == "broadcast"), {})
        switched = sum(1 for it in beat["items"] for _n, p, _x in it["changes"] if "v" in p and "tpc" in p)
        if info.get("decision") == "commit":
            if not switched and not any(it["info"].get("what") == "raft" for it in beat["items"]):
                return (
                    f"Leader {info.get('node')} gửi lại lệnh chốt"
                    f"{' (mục #' + str(info['index']) + ')' if info.get('index') else ''} "
                    f"tới {info.get('n')} máy",
                    "Leader mới không biết ai đã nhận quyết định cuối: gửi lại tới khi mọi máy xác nhận",
                )
            tail = f" → {switched} máy chuyển sang {_v(info.get('version'))}" if switched else ""
            return (
                f"Leader gửi COMMIT #{info.get('index')} tới {info.get('n')} máy{tail}",
                "Máy chỉ tiến theo chỉ số Raft; leader gửi lại tới khi mọi máy xác nhận",
            )
        return (
            f"Leader báo {info.get('n')} máy hủy rào: giữ bản đang chạy",
            "Rào bị hủy thì không máy nào đổi bản; leader mở rào mới sau một khoảng nghỉ",
        )

    def _w_gw(self, ph, infos, raft, msgs, beat):
        gateways = set(self.s.topology.get("gateways") or [])
        nodes = sorted({d for m in msgs if m["mk"] == "sync" for d in m["to"] if d in gateways})
        info = next((i for i in infos if i.get("what") == "gateway"), {})
        return (
            f"{', '.join(nodes)} phục vụ {_v(info.get('version'))} cho người dùng "
            f"(Raft #{info.get('index')})",
            "Gateway chỉ phục vụ bản đã chốt; một phiên không bao giờ thấy bản cũ sau bản mới",
        )

    def _w_revoked(self, ph, infos, raft, msgs, beat):
        nodes = [i["node"] for i in infos if i.get("what") == "revoked"]
        version = ph.split(":", 1)[1]
        idx = next((i.get("index") for i in infos if i.get("what") == "revoked"), "")
        who = f"{len(nodes)} máy" if len(nodes) > 3 else ", ".join(nodes)
        return (
            f"{who} nhận cờ thu hồi v{version} (Raft #{idx}): gỡ v{version}, xoá khối chỉ v{version} dùng",
            "Máy đã nhận cờ không bao giờ nạp lại bản bị thu hồi, kể cả sau khi bật lại",
        )

    def _w_catchup(self, ph, infos, raft, msgs, beat):
        info = next((i for i in infos if i.get("what") == "catchup"), {})
        return (
            f"{info.get('node')} bắt kịp: Raft #{info.get('index')} nói "
            f"{_v(info.get('version'))} là hiện hành "
            f"→ chuyển sang {_v(info.get('version'))}",
            "Máy lỡ quyết định thì tự hỏi Raft (anti-entropy) và chỉ tiến theo chỉ số Raft",
        )

    def _w_originsync(self, ph, infos, raft, msgs, beat):
        node = ph.split(":", 1)[1]
        idx = [i["index"] for i in infos if i.get("what") == "apply"]
        span = _idx(min(idx), max(idx)) if idx else ""
        return (
            f"{node} chép lại log Raft {span} từ leader",
            "Nút kho gốc bật lại làm follower: leader gửi những entry nó còn thiếu (AppendEntries)",
        )

    def _w_unquar(self, ph, infos, raft, msgs, beat):
        node = ph.split(":", 1)[1]
        idx = f"Raft #{raft[0]['index']}" if raft else "Raft"
        return (
            f"{idx} gỡ cách ly {node} (đã chạy bản chốt sau lúc bị cách ly)",
            "Máy bị cách ly được gỡ khi nó đã bắt kịp bản hiện hành",
        )

    def _w_ask(self, ph, infos, raft, msgs, beat):
        info = next((i for i in infos if i.get("what") == "asked"), {})
        return (
            f"{info.get('node')} tự hỏi Raft kết quả của rào",
            "Máy đã bỏ phiếu không chờ mãi: tự hỏi Raft, nên 2PC không treo khi leader chết",
        )

    def _w_fault(self, ph, infos, raft, msgs, beat):
        info = next((i for i in infos if i.get("what") == "fault"), {})
        kind, node, role = info.get("kind"), info.get("node"), info.get("role")
        if kind == "killed":
            if role == "leader Raft":
                return (
                    f"Tắt {node} (leader Raft)",
                    "Hai nút kho gốc còn lại là đa số: chúng sẽ bầu leader mới; "
                    "log đã nhân bản nên không mất quyết định nào",
                )
            if role and role.startswith("trưởng phòng"):
                return (
                    f"Tắt {node} ({role})",
                    "Leader Raft sẽ thấy mất nhịp tim và ghi trưởng phòng mới với chỉ số Raft cao hơn",
                )
            return (
                f"Tắt {node}" + (f" ({role})" if role else ""),
                "Máy tắt sẽ lỡ các thay đổi; khi bật lại nó hỏi Raft trạng thái mới nhất",
            )
        if kind == "restarted":
            return (
                f"Bật lại {node}",
                "Máy bật lại đọc ổ đĩa cũ rồi hỏi Raft; chỉ theo những gì có chỉ số cao hơn",
            )
        if kind == "stall":
            return (
                f"Làm kẹt {node}: vẫn sống, vẫn gửi nhịp tim nhưng không tải được khối",
                "Lỗi đĩa giả lập trong code: rào 2PC sẽ phải quyết định có chờ máy này không",
            )
        if kind == "unstall":
            return f"Gỡ kẹt {node}", "Máy tải bù phần còn thiếu trong phòng"
        if kind == "slow":
            return f"Làm chậm {node}", "Đường truyền của máy bị giới hạn trong code (token bucket)"
        if kind == "unslow":
            return f"Bỏ làm chậm {node}", ""
        if kind == "partition":
            return (
                f"Cắt đôi phòng {info.get('group')}: {', '.join(info.get('side') or [])} | "
                f"{', '.join(info.get('others') or [])}",
                "Bảng chặn trong code: hai nửa không nói chuyện được",
            )
        if kind == "heal":
            return "Nối lại mạng", ""
        if kind == "isolated":
            if role == "leader Raft":
                return (
                    f"Cô lập {node} (leader Raft) khỏi mạng",
                    "Hai nút kho gốc còn lại vẫn là đa số: chúng bầu leader mới với nhiệm kỳ cao hơn; "
                    "leader cũ không chốt được gì vì không còn ai xác nhận",
                )
            return (
                f"Cô lập {node}" + (f" ({role})" if role else "") + " khỏi mạng",
                "Bảng chặn trong code ở cả hai đầu: máy vẫn chạy nhưng không ai nói chuyện được với nó",
            )
        if kind == "rejoined":
            return f"Nối lại mạng cho {node}", "Node quay lại hỏi Raft và theo chỉ số mới nhất"
        if kind == "upload_interrupted":
            return (
                "Người phát hành đứt kết nối giữa lúc tải lên",
                "Raft chưa ghi gì: phiên bản chưa tồn tại tới khi đủ W=2 và manifest được ghi",
            )
        if kind in ("judge_blocked", "judge_open"):
            return (
                "Chặn mạng của giám khảo" if kind == "judge_blocked" else "Mở lại mạng của giám khảo",
                "Không có phán quyết thì không bản nào được duyệt",
            )
        if kind == "corrupt":
            return f"{node} sẽ gửi hỏng khối kế tiếp", "Máy nhận băm lại từng khối và loại khối sai hash"
        return None
