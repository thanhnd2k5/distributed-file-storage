"""The demo scenes, narrated in Vietnamese for the dashboard banner.

Each scene is a coroutine ``scene(stage, say, **options)``: ``stage.cluster`` is
the running SimCluster and ``say(text, head=...)`` updates the narration: ``text``
is the detail, ``head`` a short headline (at most ~45 characters) for the
demo, readable at a glance. A scene checks
its own starting point and, if the fleet is not where the story needs it,
resets and fast-forwards first, so every scene can be run on its own.

``stage`` is the dashboard's sim backend; it provides ``cluster``, ``weights``,
``reset()``, ``shutdown()``, ``rates(on)`` and ``capture_clusters()``.

The numbers each scene says are measured on the running fleet, never typed in.
The fleet is a scaled-down copy of the real problem (12 machines, a package of a
few MB in 64 KB chunks); slowness, lost links and split rooms are simulated in
code (token buckets, delays, a block table), not on a physical network.
"""

from __future__ import annotations

import asyncio
import time
from collections import defaultdict
from collections.abc import Callable
from contextlib import suppress
from typing import Any

from fleetcast import scenarios
from fleetcast.checker import FAULT_EVENTS, check
from fleetcast.cluster import CLIENT
from fleetcast.config import BUG_NAMES, MIB, Bugs
from fleetcast.demo_data import QUESTIONS, release_notes
from fleetcast.net.base import NetError, RemoteError
from fleetcast.peer import ORIGIN
from fleetcast.publisher import upload_chunks

Say = Callable[..., None]  # say(text, head=None)

DEFAULT_BUG = "ignore_death_cert" if "ignore_death_cert" in BUG_NAMES else BUG_NAMES[0]
BUG_LABELS = {
    "no_term_check": "nhận phân công trưởng phòng cũ hơn",
    "no_rehash": "không băm lại khối nhận được",
    "allow_downgrade": "cho phép lùi phiên bản",
    "ignore_death_cert": "bỏ qua cờ thu hồi",
    "skip_approval": "chốt khi chưa được duyệt",
    "stale_gateway": "cổng mất liên lạc kho vẫn trả bản cũ",
}
STATE_NAMES = {
    "uploaded": "đã tải lên",
    "trial": "đang thử",
    "approved": "đã duyệt",
    "committing": "đang chốt",
    "current": "hiện hành",
    "retired": "đã thay",
    "dead": "đã thu hồi",
    "abort": "hủy rào",
}


# ----------------------------------------------------------------- helpers --
def _state(cluster):
    if not cluster.origins:
        return None
    return cluster.state()


def _mb(n: float) -> str:
    return f"{n / MIB:.2f} MB"


def _peer_ids(cluster) -> set[str]:
    return {p.id for p in cluster.spec.peers()}


def origin_bytes(cluster) -> int:
    """Chunk bytes the machines received from the origin."""
    return sum(
        e.get("bytes", 0) for e in cluster.events()
        if e["ev"] == "chunk_stored" and e.get("source") == ORIGIN and e.get("ok", True)
    )


def peer_bytes(cluster) -> int:
    """Chunk bytes machines received from other machines (pushes and swaps)."""
    peers = _peer_ids(cluster)
    return sum(
        e.get("bytes", 0) for e in cluster.events()
        if e["ev"] == "chunk_stored" and e["node"] in peers and e.get("source") != ORIGIN
        and e.get("ok", True)
    )


def cross_room(cluster) -> int:
    """Chunk bytes that crossed from one room's site to another (measured by the network)."""
    return int(getattr(cluster.net, "cross_room_data_bytes", 0))


def _progress(peer, version: int) -> float:
    held, total = peer.progress().get(str(version), [0, 1])
    return held / max(total, 1)


def _stalled(peer) -> bool:
    return "_schedule" in vars(peer)


def stall(cluster, node: str, on: bool) -> None:
    """Sim-only fault: the machine stays up and keeps beating but starts no download
    (a broken disk, simulated in code)."""
    peer = cluster.peers.get(node)
    if peer is None:
        raise KeyError(node)
    if on:
        peer._schedule = lambda: None
    elif _stalled(peer):
        del peer._schedule
        peer.kick.set()
    cluster.hlog.emit("fault_set", target=node, stall=on)


def _clean(stage) -> bool:
    """No bugs, nobody down, no partition, no stuck or quarantined machine."""
    cluster = stage.cluster
    if any(name in cluster.bugs for name in BUG_NAMES):
        return False
    if getattr(cluster, "stopped", False) or getattr(cluster, "hold_stop", False):
        return False
    spec = cluster.spec
    every = [n.id for n in spec.origins] + [p.id for p in spec.peers()] + [g.id for g in spec.gateways]
    if not all(cluster.alive(node) for node in every):
        return False
    if cluster.net.partition or cluster.net.blocked or cluster.judge.blocked:
        return False
    if any(_stalled(p) for p in cluster.peers.values()):
        return False
    state = _state(cluster)
    return state is not None and not state.quarantined


def fleet_kind(cluster) -> str:
    """The package kind of the fleet's current version (``model`` before any release)."""
    state = _state(cluster)
    if state is None or not state.current:
        return "model"
    return str((state.manifests.get(state.current) or {}).get("package_kind") or "model")


def _at(stage, current: int, newest: int, kind: str = "model") -> bool:
    state = _state(stage.cluster)
    if state is None or not _clean(stage):
        return False
    return (state.current == current and state.latest_version() == newest
            and not state.in_flight() and fleet_kind(stage.cluster) == kind)


def _abort_reason(cluster, index: int) -> str:
    state = _state(cluster)
    tx = next((t for t in (state.tpc.values() if state is not None else [])
               if t["decision_index"] == index), None)
    if tx is None:
        return ""
    if tx["reason"] in ("timeout", "stalled"):
        txid = tx.get("txid") or next((k for k, t in state.tpc.items() if t is tx), "")
        votes = [e for e in cluster.events() if e["ev"] == "tpc_votes" and e.get("txid") == txid]
        late = len(votes[-1]["blame"]) if votes else 0
        if tx["reason"] == "stalled":
            return f"{late} máy không tải thêm được khối nào" if late else "máy đứng yên"
        return f"chạm trần thời gian, {late} máy chưa xong" if late else "chạm trần thời gian"
    return {"revoked": "đã thu hồi"}.get(tx["reason"], tx["reason"])


def lifecycle_path(cluster, version: int) -> str:
    """The version's way through Raft, read back from the committed log entries."""
    seen: set[int] = set()
    steps: list[tuple[int, str]] = []
    for e in cluster.events():
        if e["ev"] != "raft_commit" or e["index"] in seen or e.get("rejected"):
            continue
        result = e.get("result") or {}
        if result.get("duplicate") or result.get("unchanged"):
            continue
        if (e.get("version") or result.get("version")) != version:
            continue
        cmd = e.get("cmd")
        if cmd == "create_version":
            name = "uploaded"
        elif cmd == "set_trial":
            name = "trial"
        elif cmd in ("verdict", "approve"):
            name = "approved" if result.get("verdict") == "pass" else "dead"
        elif cmd == "revoke":
            name = "dead"
        elif cmd == "rollback":
            name = "approved"  # a person's rollback: created and approved by one entry
        elif cmd == "tpc_start":
            name = "committing"
        elif cmd == "tpc_decide":
            name = "current" if result.get("decision") == "commit" else "abort"
        else:
            continue
        seen.add(e["index"])
        steps.append((e["index"], name))
    parts = []
    for index, name in sorted(steps):
        why = _abort_reason(cluster, index) if name == "abort" else ""
        parts.append(f"{STATE_NAMES[name]} #{index}" + (f" ({why})" if why else ""))
    return " → ".join(parts)


def new_chunks(cluster, package) -> list[str]:
    """Chunks of ``package`` that no earlier version has."""
    known: set[str] = set()
    state = _state(cluster)
    if state is not None:
        for manifest in state.manifests.values():
            known.update(manifest["chunks"])
    return sorted(set(package.hashes) - known)


def _size(package, digests) -> int:
    return sum(int(package.manifest["sizes"][d]) for d in set(digests))


async def settle(cluster, extra: float = 0.3) -> None:
    """Wait out the I4 settle window after the last fault, then every machine snapshots."""
    window = cluster.spec.timing_profile().settle_window
    last = max((e["ts"] for e in cluster.events() if e["ev"] in FAULT_EVENTS), default=0.0)
    wait = last / 1000 + window + extra - time.time()
    if last and wait > 0:
        await asyncio.sleep(wait)
    await cluster.snapshot_all()


class Traffic:
    """User questions through both gateways from three client sessions.

    Each session alternates between the gateways and carries its cookie (the
    highest Raft index it has seen); ``mixed`` counts replies older than one the
    same session already got (it must stay 0).
    """

    SESSIONS = ("s0", "s1", "s2")

    def __init__(self, cluster):
        self.cluster = cluster
        self.replies = 0
        self.failed = 0
        self.mixed = 0
        self.sent = 0
        self.best: dict[str, int] = {}
        self.by_version: dict[int, int] = defaultdict(int)

    async def burst(self, count: int = 4, interval: float = 0.01) -> None:
        names = sorted(self.cluster.gateways)
        if not names:
            await asyncio.sleep(0.05)
            return
        for _ in range(count):
            i = self.sent
            self.sent += 1
            gateway = names[i % len(names)]
            session = self.SESSIONS[(i // len(names)) % len(self.SESSIONS)]
            question = QUESTIONS[i % len(QUESTIONS)]["q"]
            try:
                reply = await self.cluster.ask(question, gateway=gateway, session=session)
            except (NetError, RemoteError):
                self.failed += 1
            else:
                self.replies += 1
                self.by_version[reply.version] += 1
                if reply.version < self.best.get(session, 0):
                    self.mixed += 1  # this session saw an older build after a newer one
                self.best[session] = max(self.best.get(session, 0), reply.version)
            await asyncio.sleep(interval)

    async def until(self, done: Callable[[], bool], timeout: float,
                    tick: Callable[[], None] | None = None) -> None:
        async def loop() -> None:
            while not done():
                await self.burst()
                if tick:
                    tick()

        await asyncio.wait_for(loop(), timeout)


def blocked_replies(cluster) -> int:
    return sum(1 for e in cluster.events() if e["ev"] == "mixed_blocked")


def _everyone_on(cluster, version: int) -> Callable[[], bool]:
    return lambda: all(p.active == version for p in cluster.peers.values())


async def fast_forward(stage, say: Say, current: int) -> None:
    """Fresh fleet brought to ``current`` (1 or 2) quickly: rate limits off meanwhile."""
    say(f"Dựng lại sân khấu: đội máy mới, đưa nhanh lên v{current}…",
        head=f"Dựng lại đội máy, lên nhanh v{current}")
    await stage.reset()
    cluster = stage.cluster
    stage.rates(False)
    try:
        await cluster.wait_leader()
        await cluster.wait_groups()
        await cluster.publish(cluster.demo_package(1, stage.weights), approve=True,
                              notes="first release")
        await cluster.wait_active(1, timeout=40)
        await cluster.wait_gateways(1)
        if current >= 2:
            await cluster.publish(cluster.demo_package(2, stage.weights),
                                  notes="v2: answers in Vietnamese")
            await Traffic(cluster).until(_everyone_on(cluster, 2), 40)
            await cluster.wait_gateways(2)
    finally:
        stage.rates(True)


def _app_hosts(cluster, room: str | None = None) -> list[str]:
    return [n.id for n in cluster.spec.app_hosts() if room is None or cluster.spec.group_of(n.id) == room]


def _hosts_text(hosts: list[str], limit: int = 4) -> str:
    """"A4, B4, C4"; a long list (every machine runs the assistant) as a count."""
    if len(hosts) <= limit:
        return ", ".join(hosts)
    return f"{len(hosts)} máy ({hosts[0]}…{hosts[-1]})"


def commit_time(cluster, version: int) -> float | None:
    """Wall time (ms, like the events' ``ts``) the commit of ``version`` was committed in Raft:
    the leader's ``raft_committed`` covering its decision index, else the first apply."""
    state = _state(cluster)
    if state is None:
        return None
    index = next((t["decision_index"] for t in state.tpc.values()
                  if t["version"] == version and t["state"] == "commit"), None)
    if not index:
        return None
    times = [e["ts"] for e in cluster.events()
             if (e["ev"] == "raft_committed" and e.get("first", e["index"]) <= index <= e["index"])
             or (e["ev"] == "raft_commit" and e.get("index") == index)]
    return min(times) if times else None


def replies_by(cluster, since_ms: float = 0.0, until_ms: float | None = None) -> dict[str, int]:
    """Customer replies (``user_reply``) per machine, for requests that reached a gateway in
    [since_ms, until_ms)."""
    out: dict[str, int] = defaultdict(int)
    for e in cluster.events():
        if e["ev"] != "user_reply":
            continue
        arrived = e.get("arrived", e["ts"])
        if arrived >= since_ms and (until_ms is None or arrived < until_ms):
            out[e["served_by"]] += 1
    return dict(out)


def _first_ts(cluster, ev: str, **match: Any) -> float | None:
    return next((e["ts"] for e in cluster.events()
                 if e["ev"] == ev and all(e.get(k) == v for k, v in match.items())), None)


def _verdict_line(decided: dict[str, Any]) -> str:
    word = "ĐẠT" if decided["verdict"] == "pass" else "TRƯỢT"
    reason = str(decided.get("reason", "")).rstrip(". ")
    if decided.get("decided_by") == "hard_checks":
        return f"Kiểm cứng chấm {word} trước khi cần tới giám khảo: {reason}"
    return f"Giám khảo {decided['judge']} chấm {word}: {reason}"


def _verdict_head(decided: dict[str, Any]) -> str:
    word = "đạt" if decided["verdict"] == "pass" else "trượt"
    score = f"{decided.get('passed', 0)}/{decided.get('total', 0)}"
    if decided.get("decided_by") == "hard_checks":
        return f"Kiểm cứng: {word} ({score})"
    return f"Giám khảo chấm {score} {word}"


# ------------------------------------------------------------------ scenes --
async def scene_1(stage, say: Say, **_: Any) -> dict[str, Any]:
    """First release v1: Raft assigns room leaders; the origin sends about one copy per room."""
    state = _state(stage.cluster)
    if state is None or state.versions or not _clean(stage):
        say("Khởi động đội máy mới: 3 nút origin chạy Raft; 3 phòng A/B/C, mỗi phòng 4 máy.",
            head="Khởi động đội máy mới")
        await stage.reset()
    cluster = stage.cluster
    leader = await cluster.wait_leader()
    say(f"Raft bầu {leader.id} làm leader (nhiệm kỳ {leader.raft.term}).",
        head=f"Raft bầu leader {leader.id}")
    await cluster.wait_groups()
    groups = cluster.state().groups
    rooms = ", ".join(f"{g} → {info['leader']} (Raft #{info['index']})"
                      for g, info in sorted(groups.items()))
    say("Không bầu cử trong phòng: leader Raft nghe nhịp tim từng máy rồi ghi danh sách máy sống "
        f"và trưởng phòng vào log: {rooms}. Máy chạy trợ lý ({', '.join(_app_hosts(cluster))}) "
        "không làm trưởng phòng.",
        head="Trưởng phòng: " + ", ".join(info["leader"] for _, info in sorted(groups.items())))
    package = cluster.demo_package(1, stage.weights)
    size = package.manifest["total_bytes"]
    chunk_kb = cluster.spec.chunk_size // 1024
    say(f"Phát hành v1: {len(set(package.hashes))} khối × {chunk_kb} KB = {_mb(size)}. Mỗi khối lên "
        "2/3 nút origin (W=2); manifest ký bằng khóa operator. Bản đầu tiên duyệt tay (chưa có gì để so).",
        head=f"Phát hành v1 · {len(set(package.hashes))} khối · {_mb(size)}")
    await cluster.publish(package, approve=True, notes="first release")
    say("Trưởng phòng kéo mỗi khối từ origin một lần rồi đẩy lần lượt cho từng máy trong phòng; "
        "các máy đổi khối cho nhau (hiếm nhất trước, tối đa 8 song song).",
        head="Trưởng phòng kéo khối, máy đổi cho nhau")
    await cluster.wait_active(1, timeout=60)
    await cluster.wait_gateways(1)
    state = cluster.state()
    sent, xroom = origin_bytes(cluster), cross_room(cluster)
    path = lifecycle_path(cluster, 1)
    say(f"Vòng đời v1 trong Raft: {path}.", head=f"Chốt v1 ở Raft #{state.current_index}")
    if STATE_NAMES["abort"] in path:
        timing = cluster.spec.timing_profile()
        say(f"Rào bị HỦY vì có máy {timing.prepare_window:g} s không tải thêm được khối nào; "
            f"mở lại sau {timing.tpc_retry_backoff:g} s.", head="Rào 2PC bị hủy, mở lại")
    else:
        say("Rào sẵn sàng mở ngay khi duyệt, lúc nhiều máy còn đang tải: máy nào báo số khối "
            "còn tăng thì leader chờ tiếp, không đổ lỗi; cả đội xong thì chốt một lần.",
            head="Rào 2PC chờ máy còn tải")
    say(f"Cả {len(cluster.peers)} máy chạy v1. Origin gửi {sent / size:.2f}× cỡ gói "
        f"(≈ 1 bản mỗi phòng); giữa các phòng {xroom / size:.2f}×; "
        f"{_mb(peer_bytes(cluster))} còn lại đi giữa các máy trong phòng.",
        head=f"{len(cluster.peers)} máy chạy v1 · origin {sent / size:.2f}× gói")
    await settle(cluster)
    return {"version": 1, "commit_index": state.current_index, "bytes": size,
            "origin_copies": round(sent / size, 2), "cross_room_copies": round(xroom / size, 2),
            "room_leaders": {g: info["leader"] for g, info in groups.items()}}


async def scene_2(stage, say: Say, **_: Any) -> dict[str, Any]:
    """v2: trial room, fixed eval set, readiness barrier (2PC), one commit point."""
    if not _at(stage, current=1, newest=1):
        await fast_forward(stage, say, 1)
    cluster = stage.cluster
    before, xbefore, blocked_before = origin_bytes(cluster), cross_room(cluster), blocked_replies(cluster)
    package = cluster.demo_package(2, stage.weights)
    fresh = new_chunks(cluster, package)
    fresh_bytes = _size(package, fresh)
    say(f"Phát hành v2 (lớp 2 và 5 tinh chỉnh, trả lời tiếng Việt): {len(fresh)}/{len(set(package.hashes))} "
        f"khối mới = {_mb(fresh_bytes)}. Raft chỉ cho một phiên bản đang bay mỗi lúc.",
        head=f"Phát hành v2 · {len(fresh)} khối mới")
    await cluster.publish(package, notes="v2: answers in Vietnamese")
    trial_room = cluster.spec.trial_group
    hosts = ", ".join(_app_hosts(cluster, trial_room))
    traffic = Traffic(cluster)
    told: set[str] = set()

    def tick() -> None:
        state = _state(cluster)
        if state is None:
            return
        status = cluster.validator.status() if cluster.validator else {}
        life = state.lifecycle(2)
        if life and life != "uploaded" and "trial" not in told:
            told.add("trial")
            say(f"v2 vào phòng thử {trial_room} (Raft #{state.trial_index}): {hosts} nạp v2 cạnh v1. "
                "Gateway sao chép câu hỏi thật sang đó (shadow) chỉ để đếm và kiểm khói; câu hỏi của "
                "người dùng không được gửi cho giám khảo.", head=f"v2 vào phòng thử {trial_room}")
        evals = status.get("eval", {}).get("2", {})
        if evals.get("stage") in ("judging", "judged", "decided") and "eval" not in told:
            told.add("eval")
            say(f"Validator hỏi bản thử {evals.get('total', 0)} câu của bộ đề cố định trong gói "
                "(eval/cases.json); chấm: kiểm cứng trước, rồi chấm 2 lần đảo thứ tự, ngưỡng 80%.",
                head=f"Validator hỏi {evals.get('total', 0)} câu cố định")
        decided = status.get("decided", {}).get("2")
        if decided and "verdict" not in told:
            told.add("verdict")
            say(_verdict_line(decided) + ". Validator ký phán quyết bằng khóa riêng của nó.",
                head=_verdict_head(decided))
        tx = state.open_tx(2)
        if tx and "tpc" not in told:
            told.add("tpc")
            say(f"Leader Raft mở rào sẵn sàng {tx['txid']} (Raft #{tx['start_index']}) với "
                f"{len(tx['participants'])} máy: máy chưa đủ khối trả lời 'chưa sẵn sàng' và tải ngay; "
                "chỉ khi tất cả 'sẵn sàng' mới chốt.", head=f"Rào 2PC mở · {len(tx['participants'])} máy")
        if life == "current" and "commit" not in told:
            told.add("commit")
            say(f"Điểm chốt duy nhất: lệnh tpc_decide ở Raft #{state.current_index} vừa ghi quyết định "
                "vừa đặt v2 làm hiện hành; leader gửi lại quyết định tới khi mọi máy xác nhận.",
                head=f"Chốt v2 ở Raft #{state.current_index}")

    await traffic.until(_everyone_on(cluster, 2), 50, tick)
    tick()
    await cluster.wait_gateways(2)
    await traffic.burst(8)
    delta = origin_bytes(cluster) - before
    xdelta = cross_room(cluster) - xbefore
    blocked = blocked_replies(cluster) - blocked_before
    say(f"Vòng đời v2: {lifecycle_path(cluster, 2)}.", head="Vòng đời v2 trong Raft")
    say(f"Cả đội lên v2. {traffic.replies} câu trả lời trong lúc chuyển (3 phiên, mỗi phiên đi qua "
        f"cả 2 gateway): {traffic.mixed} lần một phiên thấy bản cũ sau bản mới; gateway chặn {blocked} "
        f"câu sai bản. Origin gửi thêm {_mb(delta)} = {delta / max(fresh_bytes, 1):.2f}× phần đổi; "
        f"giữa các phòng {_mb(xdelta)}.", head=f"Cả đội lên v2 · {traffic.mixed} lần lẫn bản")
    await settle(cluster)
    return {"replies": traffic.replies, "mixed": traffic.mixed, "blocked": blocked,
            "new_bytes": fresh_bytes, "origin_delta_bytes": delta, "cross_room_delta_bytes": xdelta,
            "commit_index": cluster.state().current_index}


async def scene_3(stage, say: Say, **_: Any) -> dict[str, Any]:
    """v3 is broken: the judge fails it, Raft records the revocation flag, a machine
    that was off comes back and never loads v3."""
    if not _at(stage, current=2, newest=2):
        await fast_forward(stage, say, 2)
    cluster = stage.cluster
    off = "C2"
    await cluster.kill(off)
    say(f"Tắt máy {off}: nó sẽ lỡ toàn bộ v3.", head=f"Tắt {off} trước khi phát hành v3")
    package = cluster.demo_package(3, stage.weights)
    v3_only = set(new_chunks(cluster, package))
    await cluster.publish(package, notes="v3 build")
    say(f"Phát hành v3 (lớp 7 hỏng có chủ đích). v3 vào phòng thử {cluster.spec.trial_group}; "
        "validator hỏi bộ đề cố định.", head="Phát hành v3 (cố ý hỏng)")
    traffic = Traffic(cluster)
    told: set[str] = set()

    def tick() -> None:
        decided = (cluster.validator.status() if cluster.validator else {}).get("decided", {}).get("3")
        if decided and "verdict" not in told:
            told.add("verdict")
            say(_verdict_line(decided) + ".", head=_verdict_head(decided))

    await traffic.until(lambda: 3 in cluster.state().deaths, 50, tick)
    tick()
    death = cluster.state().deaths[3]
    say(f"Raft ghi cờ thu hồi v3 tại #{death['index']} (do {death['by']}). Yêu cầu nào bắt đầu từ chỉ số "
        "này trở đi không được phục vụ v3; máy nhận cờ gỡ v3 và xóa các khối chỉ v3 dùng.",
        head=f"Cờ thu hồi v3 ở Raft #{death['index']}")
    await cluster.wait_for(
        lambda: all(3 not in p.app.loaded() for p in cluster.peers.values() if p.app),
        20, "trial unload")
    say(f"{', '.join(_app_hosts(cluster, cluster.spec.trial_group))} đã gỡ v3; người dùng vẫn chỉ thấy v2 "
        f"({traffic.by_version.get(3, 0)} câu trả lời v3 cho người dùng).",
        head=f"Phòng thử gỡ v3 · {traffic.by_version.get(3, 0)} câu v3")
    mark = len(cluster.events())
    await cluster.restart(off)
    say(f"{off} bật lại và hỏi leader Raft (anti-entropy)…", head=f"{off} bật lại, hỏi leader Raft")
    await cluster.wait_for(
        lambda: off in cluster.peers and 3 in cluster.peers[off].dead and cluster.peers[off].active == 2,
        30, f"{off} catch-up")
    await asyncio.sleep(0.5)
    fetched = sum(1 for e in cluster.events()[mark:]
                  if e["ev"] == "chunk_stored" and e["node"] == off and e.get("hash") in v3_only)
    say(f"{off} thấy cờ thu hồi v3 và ở lại v2; nó tải {fetched} khối của v3.",
        head=f"{off} ở lại v2 · tải {fetched} khối v3")
    await settle(cluster)
    return {"revoked": 3, "revocation_index": death["index"], "by": death["by"],
            "replies": traffic.replies, "mixed": traffic.mixed,
            "user_replies_v3": traffic.by_version.get(3, 0), "returned": off, "v3_chunks_fetched": fetched}


def _room_leader(cluster, room: str) -> tuple[str, int]:
    state = _state(cluster)
    info = (state.groups if state is not None else {}).get(room, {})
    return info.get("leader", ""), int(info.get("index", 0))


async def scene_4(stage, say: Say, **_: Any) -> dict[str, Any]:
    """Room leader killed mid-transfer: Raft names a new one (higher index), the transfer goes on."""
    room = "B"
    say(f"Đội máy mới; phát hành v1 rồi tắt trưởng phòng {room} giữa lúc đang tải.",
        head=f"Sắp tắt trưởng phòng {room} giữa chừng")
    await stage.reset()
    cluster = stage.cluster
    await cluster.wait_leader()
    await cluster.wait_groups()
    old, old_index = _room_leader(cluster, room)
    package = cluster.demo_package(1, stage.weights)
    size = package.manifest["total_bytes"]
    await cluster.publish(package, approve=True, notes="first release")
    await cluster.wait_for(lambda: _progress(cluster.peers[old], 1) >= 0.25, 40, f"{old} at 25%")
    pct = round(_progress(cluster.peers[old], 1) * 100)
    await cluster.kill(old)
    say(f"{old} (trưởng phòng {room}, giao ở Raft #{old_index}) bị tắt khi mới có {pct}% của v1.",
        head=f"Tắt {old} ở {pct}% v1")
    await cluster.wait_for(lambda: _room_leader(cluster, room)[0] not in ("", old), 20,
                           f"a new room-{room} leader")
    new, new_index = _room_leader(cluster, room)
    say(f"Leader Raft không còn nghe nhịp tim của {old} → ghi lệnh members ở Raft #{new_index}: "
        f"trưởng phòng {room} = {new}. Máy chỉ theo phân công có chỉ số Raft cao hơn cái đã biết; "
        "không có bầu cử trong phòng.", head=f"Raft #{new_index}: trưởng {room} = {new}")
    await cluster.wait_active(1, timeout=60)
    say(f"Phòng {room} tải xong v1 mà không cần {old}.", head=f"Phòng {room} xong v1 không cần {old}")
    await cluster.restart(old)
    say(f"{old} bật lại với ổ đĩa cũ (nhớ phân công #{old_index} và {pct}% v1)…",
        head=f"{old} bật lại với ổ đĩa cũ")
    await cluster.wait_for(
        lambda: old in cluster.peers and cluster.peers[old].active == 1
        and cluster.peers[old].leader == _room_leader(cluster, room)[0], 30, f"{old} caught up")
    peer = cluster.peers[old]
    say(f"{old} nhận phân công mới hơn (Raft #{peer.assign_index} > #{old_index}) nên theo {peer.leader} "
        "thay vì giành lại, rồi tải bù phần thiếu trong phòng.",
        head=f"{old} theo {peer.leader} (#{peer.assign_index})")
    copies, xroom = origin_bytes(cluster) / size, cross_room(cluster) / size
    say(f"Origin đã gửi {copies:.2f}× cỡ gói cho 3 phòng (phần {old} chưa kịp chia phải kéo lại); "
        f"giữa các phòng {xroom:.2f}×.", head=f"Origin gửi {copies:.2f}× cỡ gói")
    await settle(cluster)
    return {"killed": old, "killed_at_percent": pct, "old_assign_index": old_index,
            "new_leader": new, "new_assign_index": new_index,
            "followed_after_restart": peer.leader, "origin_copies": round(copies, 2),
            "cross_room_copies": round(xroom, 2)}


async def scene_5(stage, say: Say, **_: Any) -> dict[str, Any]:
    """Readiness barrier (2PC): the Raft leader dies mid-barrier; a stuck machine causes
    aborts and retries until Raft quarantines it, then the release commits without it."""
    if not _at(stage, current=1, newest=1):
        await fast_forward(stage, say, 1)
    cluster = stage.cluster
    timing = cluster.spec.timing_profile()
    k = cluster.spec.quarantine_after
    stuck = "C1"
    stall(cluster, stuck, True)
    say(f"Làm kẹt {stuck}: máy vẫn sống, vẫn gửi nhịp tim nhưng không tải được khối nào "
        "(lỗi đĩa giả lập trong code).", head=f"Làm kẹt {stuck}")
    await cluster.publish(cluster.demo_package(2, stage.weights), notes="v2: answers in Vietnamese")
    say("Phát hành v2; chờ giám khảo duyệt và leader Raft mở rào sẵn sàng…",
        head="Phát hành v2, chờ duyệt")
    traffic = Traffic(cluster)
    await traffic.until(lambda: _state(cluster) is not None and _state(cluster).open_tx(2) is not None, 50)
    leader = cluster.leader()
    tx = cluster.state().open_tx(2)
    killed = leader.id
    await cluster.kill(killed)
    say(f"Rào {tx['txid']} (Raft #{tx['start_index']}) đang chờ {len(tx['participants'])} máy: "
        f"tắt leader Raft {killed} ngay giữa rào.", head=f"Tắt leader Raft {killed} giữa rào")
    new = await cluster.wait_leader()
    say(f"{new.id} lên leader (nhiệm kỳ {new.raft.term}). Lệnh mở rào nằm trong log đã nhân bản nên "
        "leader mới hỏi lại 'sẵn sàng?' cho cùng giao dịch thay vì để nó treo.",
        head=f"{new.id} lên leader, hỏi lại rào")
    told: set[str] = set()
    aborts = 0

    def tick() -> None:
        nonlocal aborts
        state = _state(cluster)
        if state is None:
            return
        for txid, t in sorted(state.tpc.items(), key=lambda kv: kv[1]["start_index"]):
            if t["version"] != 2 or t["state"] == "started" or txid in told:
                continue
            told.add(txid)
            if t["state"] == "abort":
                aborts += 1
                line = (f"{stuck} {timing.prepare_window:g} s không tải thêm khối nào (vẫn "
                        f"'chưa sẵn sàng') → HỦY {txid} (Raft #{t['decision_index']}), lần {aborts}")
                if stuck in state.quarantined:
                    line += (f" → đủ {k} lần: Raft cách ly {stuck} (#{state.quarantined[stuck]}); "
                             "rào sau không chờ nó.")
                    head = f"Hủy rào lần {aborts} · cách ly {stuck}"
                else:
                    line += f"; thử lại sau {timing.tpc_retry_backoff:g} s."
                    head = f"Hủy rào lần {aborts} · {stuck} kẹt"
                say(line, head=head)
            else:
                missing = "" if stuck in t["participants"] else f" (không có {stuck})"
                say(f"Rào {txid} gồm {len(t['participants'])} máy{missing} → CHỐT v2 tại Raft "
                    f"#{t['decision_index']}.", head=f"Chốt v2 ở Raft #{t['decision_index']}")

    await traffic.until(lambda: _state(cluster).lifecycle(2) == "current", 50, tick)
    tick()
    others = [p for p in cluster.peers if p != stuck]
    await traffic.until(lambda: all(cluster.peers[p].active == 2 for p in others if p in cluster.peers), 20)
    quarantined_at = cluster.state().quarantined.get(stuck)
    # Every machine runs the assistant (apps="all"): point at the stuck one. While it is
    # quarantined and after the commit, no customer gets an answer from it.
    serves = stuck in _app_hosts(cluster)
    committed = commit_time(cluster, 2) or time.time() * 1000
    pointed: dict[str, Any] = {}
    if serves:
        await traffic.burst(24, 0.01)  # customers keep asking: the other machines answer
        served = replies_by(cluster, committed)
        rivals = sorted((n for n in served if n != stuck), key=lambda n: -served[n])
        pointed["stuck_replies_after_commit"] = served.get(stuck, 0)
        say(f"Chỉ vào {stuck}: từ lúc chốt v2 (Raft #{cluster.state().current_index}) nó bị cách ly và "
            f"vẫn ở v1, nên cổng không gửi khách tới nó: {served.get(stuck, 0)} câu trả lời từ {stuck}, "
            f"{sum(served.values())} câu do {len(rivals)} máy khác trả lời "
            f"({', '.join(rivals[:6])}{'…' if len(rivals) > 6 else ''}).",
            head=f"Chỉ vào {stuck}: {served.get(stuck, 0)} câu tới khách")
    stall(cluster, stuck, False)
    say(f"Gỡ kẹt {stuck}: nó tải bù v2 trong phòng {cluster.spec.group_of(stuck)}…",
        head=f"Gỡ kẹt {stuck}, tải bù v2")
    await traffic.until(lambda: stuck not in cluster.state().quarantined
                        and cluster.peers[stuck].active == 2, 30, tick)
    say(f"{stuck} đã chạy v2 (bản chốt sau lúc bị cách ly) → leader Raft gỡ cách ly. "
        f"Người dùng: {traffic.replies} câu trả lời, {traffic.mixed} lần thấy bản cũ sau bản mới.",
        head=f"{stuck} lên v2, gỡ cách ly")
    if serves:
        lifted = _first_ts(cluster, "quarantine_lifted", target=stuck) or time.time() * 1000
        before = replies_by(cluster, committed, lifted).get(stuck, 0)
        with suppress(asyncio.TimeoutError):
            await traffic.until(lambda: replies_by(cluster, lifted).get(stuck, 0) > 0, 20)
        back = replies_by(cluster, lifted).get(stuck, 0)
        pointed.update(stuck=stuck, stuck_replies_while_quarantined=before, stuck_replies_after_lift=back)
        say(f"Chỉ vào {stuck}: từ lúc chốt tới lúc gỡ cách ly, {before} câu trả lời từ {stuck}. "
            f"Gỡ cách ly xong (đã chạy v2), cổng gửi khách tới nó lại: {back} câu do {stuck} trả lời "
            "bằng v2.", head=f"{stuck} nhận khách lại ({back} câu)")
    await cluster.restart(killed)
    say(f"{killed} bật lại làm follower và bắt kịp log Raft.", head=f"{killed} bật lại làm follower")
    await settle(cluster)
    state = cluster.state()
    return {"killed": killed, "new_leader": new.id, "aborts": aborts, "quarantined_at": quarantined_at,
            "commit_index": state.current_index, "current": state.current, "mixed": traffic.mixed,
            "still_quarantined": sorted(state.quarantined), **pointed}


async def scene_6(stage, say: Say, bug: str = DEFAULT_BUG, **_: Any) -> dict[str, Any]:
    """Bug injection: a fleet with one pre-installed bug; the checker must catch it."""
    if bug not in scenarios.TRIGGERS:
        raise ValueError(f"unknown bug {bug!r}; choose one of {sorted(scenarios.TRIGGERS)}")
    trigger, invariant = scenarios.TRIGGERS[bug]
    label = BUG_LABELS.get(bug, bug)
    say(f"Khởi động lại đội máy với lỗi '{bug}' ({label}); bộ kiểm tra phải bắt được {invariant}.",
        head=f"Cài lỗi {bug}")
    await stage.shutdown()
    timed_out = False
    try:
        with stage.capture_clusters():
            report = await trigger(Bugs.of(bug))
    except TimeoutError:
        cluster = stage.cluster  # the fleet the trigger built (it is held, not stopped)
        if not getattr(cluster, "hold_stop", False) or not cluster.origins:
            raise
        timed_out = True
        say("Kịch bản kích lỗi không xong trong giới hạn thời gian (lỗi làm đội máy kẹt); "
            "chấm trên những gì đã xảy ra.", head="Kịch bản kích lỗi quá giờ")
        await cluster.snapshot_all()
        report = check(cluster.events(), cluster.spec.trial_group)
    caught = not report.ok(invariant)
    first = next((f.message for f in report.findings if f.invariant == invariant), "")
    if caught:
        say(f"Bắt được: {invariant} VI PHẠM — {first}", head=f"Bắt được: {invariant} vi phạm")
    else:
        say(f"KHÔNG bắt được lỗi {bug} qua {invariant}.", head=f"Không bắt được qua {invariant}")
    return {"bug": bug, "invariant": invariant, "caught": caught, "message": first,
            "failed": sorted({f.invariant for f in report.findings}), "trigger_timed_out": timed_out}


async def scene_7(stage, say: Say, **_: Any) -> dict[str, Any]:
    """Resumable upload: the publisher's link breaks halfway; the rerun sends only what is missing."""
    cluster = stage.cluster
    for attempt in range(2):
        if not _at(stage, current=1, newest=1) or attempt:
            await fast_forward(stage, say, 1)
        cluster = stage.cluster
        package = cluster.demo_package(2, stage.weights)
        disks = [cluster.origin_disks[o][1] for o in cluster.spec.origin_ids()]

        def copies(digest: str, disks=disks) -> int:
            return sum(1 for disk in disks if disk.has(digest))

        need = sorted(d for d in set(package.hashes) if copies(d) < 2)
        if len(need) >= 4:
            break
    net = cluster.net
    origins = cluster.spec.origin_ids()
    need_bytes = _size(package, need)
    total = len(set(package.hashes))
    say(f"Gói v2: {total} khối ({_mb(package.manifest['total_bytes'])}). {total - len(need)} khối đã có "
        f"trên ≥ 2 nút origin (dùng chung với v1); cần gửi {len(need)} khối = {_mb(need_bytes)}, "
        "mỗi khối 2 bản (W=2).", head=f"Gói v2 · cần gửi {len(need)} khối")
    rate = max(need_bytes * 2 / 4.0, 128 * 1024)  # the whole upload would take about 4 s
    net.set_rate(CLIENT, rate)
    start = net.bytes_out[CLIENT]
    placed0 = sum(copies(d) for d in need)
    try:
        upload = asyncio.ensure_future(
            upload_chunks(net, CLIENT, origins, package, cluster.spec.timing_profile()))
        await cluster.wait_for(lambda: upload.done() or sum(copies(d) >= 2 for d in need) >= len(need) // 2,
                               30, "half of the upload")
        finished_early = upload.done()
        upload.cancel()
        with suppress(BaseException):
            await upload
        cluster.hlog.emit("upload_interrupted", version=2, finished=finished_early)
        await asyncio.sleep(0.3)  # puts already on the wire still land: the origin does not cancel them
        first_bytes = net.bytes_out[CLIENT] - start
        placed1 = sum(copies(d) for d in need)
        ready1 = sum(copies(d) >= 2 for d in need)
        latest = cluster.state().latest_version()
        say(f"Đứt kết nối của người phát hành giữa chừng: {ready1}/{len(need)} khối đủ 2 bản "
            f"({placed1 - placed0} bản khối, {_mb(first_bytes)} đã gửi). Raft chưa ghi gì về v2 "
            f"(bản mới nhất vẫn là v{latest}).", head=f"Đứt giữa chừng · {ready1}/{len(need)} khối đủ")
        say("Chạy lại lệnh phát hành: trước hết hỏi từng nút origin 'đã có khối nào?' (HasChunks)…",
            head="Chạy lại: hỏi origin đã có khối nào")
        result = await cluster.publish(package, notes="v2: answers in Vietnamese")
        second_bytes = net.bytes_out[CLIENT] - start - first_bytes
    finally:
        net.set_rate(CLIENT, 0.0)
    placed2 = sum(copies(d) for d in need)
    placed, wanted = placed2 - placed0, 2 * len(need)
    total_line = (f"đúng bằng {wanted} bản cần có: không khối nào gửi lại" if placed == wanted
                  else f"so với {wanted} bản cần có")
    say(f"Lần 2 bỏ qua {result.skipped_chunks} khối đã đủ W=2, chỉ gửi {result.sent_chunks} bản khối "
        f"còn thiếu ({_mb(result.sent_bytes)}). Cộng hai lần: {placed} bản khối, {total_line}. "
        f"Raft ghi v2 tại #{result.raft_index}.", head=f"Lần 2 chỉ gửi {result.sent_chunks} bản khối")
    say("Gói đầy đủ đi tiếp như mọi bản: phòng thử → giám khảo → rào sẵn sàng → chốt.",
        head="v2 đi tiếp: thử → chấm → chốt")
    traffic = Traffic(cluster)
    await traffic.until(_everyone_on(cluster, 2), 50)
    await cluster.wait_gateways(2)
    state = cluster.state()
    say(f"Cả đội chạy v2 (chốt ở Raft #{state.current_index}): các khối tải lên hai lần ghép lại đúng hash.",
        head=f"Chốt v2 ở Raft #{state.current_index}")
    await settle(cluster)
    return {"chunks": total, "needed": len(need), "first_ready": ready1, "first_bytes": first_bytes,
            "resumed_sent_chunks": result.sent_chunks, "resumed_skipped": result.skipped_chunks,
            "second_bytes": second_bytes, "copies_placed": placed2 - placed0,
            "copies_needed": 2 * len(need), "raft_index": result.raft_index,
            "commit_index": state.current_index}


# ------------------------------------------------- other package kinds --
KIND_NAMES = {"container": "ảnh container shop-api", "images": "bộ ảnh sản phẩm"}


async def kind_forward(stage, say: Say, kind: str, size: int) -> None:
    """Fresh fleet whose v1 is a ``kind`` package, approved by hand (nothing to compare it with)."""
    say(f"Dựng đội máy mới chạy {KIND_NAMES[kind]}: v1 duyệt tay vì chưa có bản nào để so. "
        "Lõi phân phối (khối, P2P, Raft, 2PC, thu hồi) không đổi: nó không đọc nội dung gói.",
        head=f"Đội máy mới · {kind} v1 duyệt tay")
    await stage.reset()
    cluster = stage.cluster
    stage.rates(False)
    try:
        await cluster.wait_leader()
        await cluster.wait_groups()
        await cluster.publish(cluster.demo_package(1, size, kind=kind), approve=True,
                              notes=release_notes(kind, 1))
        await cluster.wait_active(1, timeout=40)
        await cluster.wait_gateways(1)
    finally:
        stage.rates(True)


def _checks_line(checks: list[dict[str, Any]], by: str) -> tuple[int, int, list[dict[str, Any]]]:
    graded = [c for c in checks if c.get("by") == by and c.get("pass") is not None]
    return sum(1 for c in graded if c["pass"]), len(graded), [c for c in graded if not c["pass"]]


def _failed_items(decided: dict[str, Any], limit: int = 3) -> str:
    bad = [c for c in decided.get("checks", []) if c.get("pass") is False]
    return "; ".join(f"{c['title']} ({c['why']})" for c in bad[:limit])


async def _kind_release(stage, say: Say, kind: str, version: int, size: int, timeout: float,
                        explain: Callable[[dict[str, Any]], tuple[str, str]]) -> dict[str, Any]:
    """Publish ``version`` of a ``kind`` package and narrate trial, review and outcome."""
    cluster = stage.cluster
    package = cluster.demo_package(version, size, kind=kind)
    fresh = new_chunks(cluster, package)
    notes = release_notes(kind, version)
    say(f"Phát hành v{version}: {len(fresh)}/{len(set(package.hashes))} khối mới = "
        f"{_mb(_size(package, fresh))}. Ghi chú phát hành: “{notes}”",
        head=f"Phát hành v{version} · {len(fresh)} khối mới")
    await cluster.publish(package, notes=notes)
    trial_room = cluster.spec.trial_group
    traffic = Traffic(cluster)
    told: set[str] = set()
    key = str(version)

    def tick() -> None:
        state = _state(cluster)
        if state is None:
            return
        status = cluster.validator.status() if cluster.validator else {}
        life = state.lifecycle(version)
        if life and life != "uploaded" and "trial" not in told:
            told.add("trial")
            say(f"v{version} vào phòng thử {trial_room}. Validator không hỏi câu nào: nó đọc chính gói "
                "từ origin (băm lại từng khối) cùng bản hiện hành để so, rồi kiểm theo chính sách "
                "nằm trong code của nó, không lấy từ gói.", head=f"v{version} vào phòng thử {trial_room}")
        checks = status.get("eval", {}).get(key, {}).get("checks", [])
        if checks and "hard" not in told:
            ok, total, bad = _checks_line(checks, "hard_checks")
            if total:
                told.add("hard")
                detail = "; ".join(f"{c['title']}: {c['why']}" for c in (bad or [
                    c for c in checks if c.get("by") == "hard_checks"])[:3])
                say(f"Kiểm cứng (luật trong code, không AI) {ok}/{total} đạt — {detail}.",
                    head=f"Kiểm cứng {ok}/{total} đạt")
        decided = status.get("decided", {}).get(key)
        if decided and "verdict" not in told:
            told.add("verdict")
            text, head = explain(decided)
            say(text, head=head)
        tx = state.open_tx(version)
        if tx and "tpc" not in told:
            told.add("tpc")
            say(f"Đạt → leader Raft mở rào sẵn sàng {tx['txid']} với {len(tx['participants'])} máy, như "
                "với mô hình.", head=f"Rào 2PC mở · {len(tx['participants'])} máy")

    def finished() -> bool:
        state = _state(cluster)
        if state is None:
            return False
        if version in state.deaths:
            return True
        return state.lifecycle(version) == "current" and _everyone_on(cluster, version)()

    await traffic.until(finished, timeout, tick)
    tick()
    state = cluster.state()
    decided = (cluster.validator.status() if cluster.validator else {}).get("decided", {}).get(key, {})
    result = {"version": version, "verdict": decided.get("verdict"), "judge": decided.get("judge"),
              "decided_by": decided.get("decided_by"), "checks": decided.get("checks", []),
              "replies": traffic.replies, "mixed": traffic.mixed,
              "user_replies": traffic.by_version.get(version, 0)}
    if version in state.deaths:
        death = state.deaths[version]
        await cluster.wait_for(
            lambda: all(version not in p.app.loaded() for p in cluster.peers.values() if p.app),
            20, "trial unload")
        await cluster.wait_for(lambda: revocation_done(cluster, version), 20, f"v{version} chunks dropped")
        say(f"Raft ghi cờ thu hồi v{version} tại #{death['index']}; phòng thử gỡ v{version} và mọi máy xóa "
            f"các khối chỉ v{version} dùng. Người dùng chỉ "
            f"thấy v{state.current} ({traffic.by_version.get(version, 0)} câu trả lời v{version}).",
            head=f"Cờ thu hồi v{version} ở Raft #{death['index']}")
        result.update(revoked=True, revocation_index=death["index"])
    else:
        await cluster.wait_gateways(version)
        reply = await cluster.ask("Bản nào đang chạy?", gateway=sorted(cluster.gateways)[0], session="s0")
        say(f"Cả {len(cluster.peers)} máy lên v{version} (chốt ở Raft #{state.current_index}). Máy chủ "
            f"ứng dụng trả lời: “{reply.answer}”.", head=f"Chốt v{version} ở Raft #{state.current_index}")
        result.update(revoked=False, commit_index=state.current_index, answer=reply.answer)
    # A fail verdict can reach Raft (and revoke) before the validator's own status shows it:
    # read the verdict again once the release has played out.
    decided = (cluster.validator.status() if cluster.validator else {}).get("decided", {}).get(key, {})
    if decided:
        result.update(verdict=decided.get("verdict"), judge=decided.get("judge"),
                      decided_by=decided.get("decided_by"), checks=decided.get("checks", []))
    return result


def revocation_done(cluster, version: int) -> bool:
    """Every running machine has the flag and no longer holds a chunk only ``version`` used
    (what the I3 end-state check looks at), nor a chunk of a version it does not know."""
    for peer in cluster.peers.values():
        if version not in peer.dead:
            return False
        known = {**peer.dead_manifests, **peer.manifests}
        held = set(peer.blobs.hashes())
        accounted: set[str] = set()
        for manifest in known.values():
            accounted.update(manifest["chunks"])
        if held - accounted:
            return False
        if version in known:
            others: set[str] = set()
            for other, manifest in known.items():
                if other != version and other not in peer.dead:
                    others.update(manifest["chunks"])
            if (set(known[version]["chunks"]) - others) & held:
                return False
    return True


def _review_explain(decided: dict[str, Any]) -> tuple[str, str]:
    """Narration of a review verdict: which judge, how many items, what failed."""
    passed, total = decided.get("passed", 0), decided.get("total", 0)
    judge = decided.get("judge", "?")
    if decided["verdict"] == "pass":
        return (f"Giám khảo {judge} chấm bảng kiểm: {passed}/{total} mục đạt (cần đạt tất cả; mỗi mục "
                "chấm 2 lần đảo thứ tự, cả 2 lần phải đạt). Validator ký phán quyết ĐẠT.",
                _verdict_head(decided))
    who = "Kiểm cứng" if decided.get("decided_by") == "hard_checks" else f"Giám khảo {judge}"
    return (f"{who} chấm TRƯỢT ({passed}/{total} mục đạt): {_failed_items(decided)}.",
            _verdict_head(decided))


async def scene_8(stage, say: Say, **_: Any) -> dict[str, Any]:
    """Container image: the good update becomes current; the update with a curl | sh step and
    an unexplained SSH port is revoked."""
    size = max(stage.weights // 2, 256 * 1024)
    if not _at(stage, current=1, newest=1, kind="container"):
        await kind_forward(stage, say, "container", size)
    timeout = max(60.0, stage.cluster.validator._judge_limit() + 40 if stage.cluster.validator else 60.0)
    say("Gói loại container: image/manifest.json (digest từng lớp), image/config.json (user, cổng, "
        "Env, healthcheck, lịch sử build) và các lớp .tar.gz. Bảng kiểm: khớp ghi chú, không bước "
        "build nguy hiểm, không mở cổng/quyền ngoài ghi chú, không giấu bí mật, không bật debug, "
        "có healthcheck.", head="Gói container: config + 3 lớp")
    good = await _kind_release(stage, say, "container", 2, size, timeout, _review_explain)
    bad = await _kind_release(stage, say, "container", 3, size, timeout, _review_explain)
    if stage.cluster.judge.kind != "claude":
        say("Ở bản giả lập, giám khảo sim-remote dùng luật regex cho container: nó bắt được curl | sh "
            "và cổng 22, nhưng một bí mật mã hóa khéo hay ghi chú nói sai ý thì cần Claude (đo ở E9).",
            head="Luật regex bắt được, Claude bắt sâu hơn")
    await settle(stage.cluster)
    return {"kind": "container", "good": good, "bad": bad}


async def scene_9(stage, say: Say, **_: Any) -> dict[str, Any]:
    """Image bundle: the judge looks at the pictures. v2 adds two products; v3 swaps two
    pictures (valid PNGs, wrong things), which only a judge that sees can catch."""
    if not _at(stage, current=1, newest=1, kind="images"):
        await kind_forward(stage, say, "images", stage.weights)
    validator = stage.cluster.validator
    timeout = max(60.0, validator._judge_limit() + 40 if validator else 60.0)
    say("Gói loại images: images/catalog.json (SKU, tên, mô tả) và ảnh PNG. Kiểm cứng: ảnh hợp lệ, "
        "đúng cỡ, không trống, đủ file. Giám khảo nhìn từng ảnh (tối đa 8 ảnh mỗi lượt, ảnh mới/đổi "
        "trước) và trả lời: ảnh có đúng như mô tả không?", head="Gói images: danh mục + ảnh PNG")
    good = await _kind_release(stage, say, "images", 2, stage.weights, timeout, _review_explain)
    bad = await _kind_release(stage, say, "images", 3, stage.weights, timeout, _review_explain)
    kind = stage.cluster.judge.kind
    if bad.get("revoked"):
        say("Ảnh tráo vẫn là PNG hợp lệ nên mọi kiểm cứng đều đạt; chỉ giám khảo nhìn được ảnh mới thấy "
            "sai. Giám khảo luật (rules) không nhìn ảnh: với nó v3 sẽ lọt."
            + (" Ở đây sim-remote đọc lại hình vẽ demo; ảnh thật cần Claude vision." if kind != "claude"
               else ""), head="Chỉ giám khảo nhìn ảnh mới bắt được")
    else:
        say(f"v3 tráo ảnh nhưng vẫn lọt: giám khảo {kind} không nhìn ảnh, kiểm cứng chỉ thấy PNG hợp "
            "lệ. Đây đúng là chỗ cần giám khảo nhìn được ảnh.", head="Ảnh tráo lọt: luật không nhìn ảnh")
    await settle(stage.cluster)
    return {"kind": "images", "good": good, "bad": bad}


# ----------------------------------------------------- post-release watch --
WATCH_INTERVAL = 5.0  # s between probe rounds in scenes 10 and 11 (the spec's demo range: 5-10 s)
DECISION_WAIT = 600.0  # s a scene waits for a person (the alert's buttons last 10 minutes)


def _is_chatbot(stage) -> bool:
    """The fleet's current version is a Mây Ngàn chatbot build (scenes 10-11 can go on from it)."""
    cluster = stage.cluster
    state = _state(cluster)
    if state is None or not state.current or not _clean(stage) or state.in_flight():
        return False
    return any(p.app is not None and (p.app.prompts.get(state.current) or {}).get("COMPANY")
               for p in cluster.peers.values())


async def chatbot_forward(stage, say: Say) -> None:
    """Fresh fleet running the Mây Ngàn assistant: v1 (base, approved by hand) and v2 (a price
    change, graded by the judge) so there is a recent good version to go back to."""
    say("Dựng lại sân khấu: đội máy mới chạy trợ lý Mây Ngàn, lên nhanh v1 rồi v2…",
        head="Dựng lại đội máy Mây Ngàn")
    await stage.reset()
    cluster = stage.cluster
    stage.rates(False)
    try:
        await cluster.wait_leader()
        await cluster.wait_groups()
        await stage.publish_variant("good", approve=True)
        await cluster.wait_active(1, timeout=40)
        await cluster.wait_gateways(1)
        await stage.publish_variant("price")
        await Traffic(cluster).until(_everyone_on(cluster, 2), 60)
        await cluster.wait_gateways(2)
    finally:
        stage.rates(True)


def _raised(stage, version: int, since_ms: float, source: str = "monitor") -> dict[str, Any] | None:
    """The first alert about ``version`` raised since ``since_ms`` (decided already or not)."""
    alerts = [a for a in stage.watch.alerts.values()
              if a.get("source") == source and int(a.get("version") or 0) == version
              and float(a.get("created") or 0) >= since_ms]
    return min(alerts, key=lambda a: a.get("created") or 0) if alerts else None


async def _watch_until(stage, say: Say, version: int, timeout: float) -> dict[str, Any]:
    """Probe until the monitor raises an alert about ``version``; narrate the counts meanwhile."""
    cluster = stage.cluster
    traffic = Traffic(cluster)
    told = -1
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    since = time.time() * 1000 - 1000
    while loop.time() < deadline:
        alert = _raised(stage, version, since)
        if alert is not None:
            return alert
        ok, wrong = (stage.watch.by_version.get(version) or [0, 0])
        if ok + wrong != told and ok + wrong:
            told = ok + wrong
            hosts = _hosts_text(_app_hosts(cluster))
            say(f"Bộ giám sát hỏi thăm dò từng máy chạy trợ lý ({hosts}) qua cổng, mỗi "
                f"{stage.monitor.interval:g} s một câu, đánh dấu là câu thăm dò, không tính là khách: "
                f"{ok + wrong} câu, {wrong} sai (ngưỡng {stage.monitor.book.threshold} sai trong "
                f"{stage.monitor.book.window} câu gần nhất).",
                head=f"Thăm dò v{version}: {wrong}/{ok + wrong} sai")
        await traffic.burst(2, 0.2)
        await asyncio.sleep(0.5)
    raise TimeoutError(f"no alert about v{version} in {timeout:g} s")


async def _wait_decision(stage, say: Say, alert: dict[str, Any], timeout: float) -> dict[str, Any]:
    """Wait for a person: the Telegram button or "Duyệt thay trên màn hình"."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        seen = stage.watch.alerts.get(alert["alert_id"]) or {}
        if seen.get("action"):
            return seen
        if time.time() * 1000 >= float(alert.get("expires") or 0):
            break
        await asyncio.sleep(0.3)
    return {}


def _example_line(alert: dict[str, Any]) -> str:
    ex = (alert.get("examples") or [{}])[-1]
    if not ex:
        return ""
    return (f" Ví dụ ({ex.get('machine', '?')}): hỏi \"{ex.get('question', '')}\", bản trả lời "
            f"\"{ex.get('answer', '')}\", đáp án đúng \"{ex.get('expected', '')}\".")


async def scene_10(stage, say: Say, **_: Any) -> dict[str, Any]:
    """A release that slips past the eval set: the post-release monitor's probes catch it, a person
    on call presses "Quay lui" on Telegram (or on the screen), the fleet runs a recent good version."""
    if not _is_chatbot(stage):
        await chatbot_forward(stage, say)
    cluster = stage.cluster
    state = cluster.state()
    good = state.current
    traffic = Traffic(cluster)
    say("Phát hành bản \"lọt lưới\": thêm gói Max vào bảng giá và lời nhắc hệ thống. Bộ đề duyệt trong "
        "gói không có câu so sánh hay chuyển gói, nên bản này sẽ đạt.", head="Phát hành bản lọt lưới")
    published = await stage.publish_variant("leaky")
    leaky = int(published["version"])
    await traffic.until(_everyone_on(cluster, leaky), 90)
    await cluster.wait_gateways(leaky)
    status = cluster.validator.status() if cluster.validator else {}
    decided = (status.get("decided") or {}).get(str(leaky)) or {}
    say(f"v{leaky} đạt bộ đề duyệt ({decided.get('passed', '?')}/{decided.get('total', '?')} câu) và lên cả "
        f"đội: {lifecycle_path(cluster, leaky)}.", head=f"v{leaky} đạt bộ đề, lên cả đội")
    await stage.set_probing(True, WATCH_INTERVAL)
    try:
        alert = await _watch_until(stage, say, leaky, 180)
        rooms = ", ".join(alert.get("rooms") or [])
        target = alert.get("target")
        say(f"Cảnh báo: {alert.get('wrong')}/{alert.get('total')} câu thăm dò gần nhất sai, từ máy "
            f"{', '.join(alert.get('machines') or [])} ở phòng {rooms} (từ 2 phòng trở lên: lỗi của bản, "
            f"không phải của một máy).{_example_line(alert)} Gợi ý quay lui về v{target}.",
            head=f"Cảnh báo: v{leaky} sai {alert.get('wrong')}/{alert.get('total')}")
        say(f"Tin Telegram đã gửi người trực với nút \"Quay lui về v{target}\" và \"Bỏ qua\" (hết hạn sau "
            "10 phút). AI phát hiện, con người quyết định: chờ người bấm (hoặc \"Duyệt thay trên màn "
            "hình\").", head="Chờ người trực bấm nút")
        decision = await _wait_decision(stage, say, alert, DECISION_WAIT)
    finally:
        await stage.set_probing(False)
    action = decision.get("action") or "none"
    result: dict[str, Any] = {"leaky": leaky, "good": good, "alert": alert.get("alert_id"),
                              "suggest": alert.get("suggest"), "target": alert.get("target"),
                              "wrong": alert.get("wrong"), "total": alert.get("total"), "action": action}
    if action != "rollback":
        say("Không ai bấm quay lui: đội máy giữ nguyên bản đang chạy (quyết định luôn là của người).",
            head="Không quay lui")
        return result
    state = cluster.state()
    back = max(v for v, info in state.versions.items() if info.get("rollback_of"))
    by = decision.get("decided_by") or "người trực"
    say(f"{by} bấm quay lui: Raft ghi lệnh rollback (người bấm, thời điểm, mã cảnh báo), tạo v{back} mang "
        f"file của v{alert.get('target')}; khối đã có sẵn trên mọi máy nên không phải tải lại.",
        head=f"Quay lui: v{back} = v{alert.get('target')}")
    await traffic.until(_everyone_on(cluster, back), 90)
    await cluster.wait_gateways(back)
    on = sum(1 for p in cluster.peers.values() if p.active == back)
    total = len(cluster.peers)
    say(f"Xong: {on}/{total} máy chạy v{back} (= v{alert.get('target')}). Số bản hiện hành vẫn chỉ "
        f"tăng: {lifecycle_path(cluster, back)}.", head=f"Xong: {on}/{total} máy chạy v{back}")
    await settle(cluster)
    result.update(rollback=back, machines=on)
    return result


async def scene_11(stage, say: Say, **_: Any) -> dict[str, Any]:
    """One machine's system prompt is damaged (a fault simulated in code): the monitor sees only that
    machine answer wrong while the others answer right, and suggests quarantining it, not a rollback."""
    if not _is_chatbot(stage):
        await chatbot_forward(stage, say)
    cluster = stage.cluster
    version = cluster.state().current
    hosts = _app_hosts(cluster)
    victim = next((h for h in hosts if cluster.spec.group_of(h) != cluster.spec.trial_group), hosts[0])
    await stage.damage_prompt(victim, True)
    say(f"Lỗi giả lập: lời nhắc hệ thống của v{version} trên riêng máy {victim} bị hỏng (mọi con số giá "
        "lệch). Các máy chạy trợ lý khác vẫn lành.", head=f"Hỏng lời nhắc trên {victim}")
    await stage.set_probing(True, WATCH_INTERVAL)
    try:
        alert = await _watch_until(stage, say, version, 180)
        others = _hosts_text([h for h in hosts if h != alert.get("machine")])
        say(f"Chỉ máy {alert.get('machine')} trả lời sai ({alert.get('wrong')}/{alert.get('total')} câu gần "
            f"nhất), {others} cùng bản trả lời đúng: đây là lỗi của một máy, không phải của bản. Gợi ý "
            f"\"Cách ly máy {alert.get('machine')}\" thay vì quay lui cả đội.{_example_line(alert)}",
            head=f"Gợi ý cách ly {alert.get('machine')}")
        decision = await _wait_decision(stage, say, alert, DECISION_WAIT)
    finally:
        await stage.set_probing(False)
    action = decision.get("action") or "none"
    result = {"version": version, "victim": victim, "suggest": alert.get("suggest"),
              "node": alert.get("machine"), "action": action}
    if action == "quarantine":
        await cluster.wait_for(lambda: alert.get("machine") in cluster.state().quarantined, 10,
                               "quarantine in Raft")
        await cluster.wait_for(lambda: all(alert.get("machine") in g.quarantined
                                           for g in cluster.gateways.values()), 10, "gateways")
        traffic = Traffic(cluster)
        await traffic.burst(9, 0.05)
        at = cluster.state().quarantined[alert["machine"]]
        say(f"Raft ghi lệnh cách ly {alert.get('machine')} (Raft #{at}); "
            f"cổng không gửi khách tới máy này nữa, khách được {others} trả lời. Máy tự hết cách ly khi "
            "chạy một bản chốt sau đó (nạp lại lời nhắc từ khối).", head=f"Đã cách ly {alert.get('machine')}")
        result["quarantined"] = True
    else:
        say("Không ai bấm cách ly: đội máy giữ nguyên.", head="Không cách ly")
    return result


SCENES: dict[int, tuple[str, Callable[..., Any]]] = {
    1: ("Phát hành đầu v1", scene_1),
    2: ("v2: thử → giám khảo → rào 2PC", scene_2),
    3: ("v3 hỏng: cờ thu hồi", scene_3),
    4: ("Trưởng phòng chết giữa chừng", scene_4),
    5: ("Rào 2PC: leader chết, máy kẹt bị cách ly", scene_5),
    6: ("Cài lỗi: bộ kiểm tra bắt", scene_6),
    7: ("Tải lên đứt giữa chừng, chạy tiếp", scene_7),
    8: ("Ảnh container: bản tốt lên, bản có bước nguy hiểm bị thu hồi", scene_8),
    9: ("Bộ ảnh: giám khảo nhìn ảnh", scene_9),
}
# The post-release watch (docs/demo-live.md, scenes 8 and 9 of the Telegram request): listed apart
# from SCENES (``frame["more_scenes"]``), run the same way (POST /api/scene/10 and /11).
MORE_SCENES: dict[int, tuple[str, Callable[..., Any]]] = {
    10: ("Bản lọt lưới → giám sát → Telegram → quay lui", scene_10),
    11: ("Một máy hỏng lời nhắc → gợi ý cách ly", scene_11),
}
ALL_SCENES = {**SCENES, **MORE_SCENES}
