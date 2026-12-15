"""The demo scenes, narrated in Vietnamese for the dashboard banner.

Each scene is a coroutine ``scene(stage, say, **options)``: ``stage.cluster`` is
the running SimCluster and ``say(text)`` updates the narration. A scene checks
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
from fleetcast.demo_data import QUESTIONS
from fleetcast.net.base import NetError, RemoteError
from fleetcast.peer import ORIGIN
from fleetcast.publisher import upload_chunks

Say = Callable[[str], None]

DEFAULT_BUG = "ignore_death_cert" if "ignore_death_cert" in BUG_NAMES else BUG_NAMES[0]
BUG_LABELS = {
    "no_term_check": "nhận phân công trưởng phòng cũ hơn",
    "no_rehash": "không băm lại khối nhận được",
    "allow_downgrade": "cho phép lùi phiên bản",
    "ignore_death_cert": "bỏ qua cờ thu hồi",
    "skip_approval": "chốt khi chưa được duyệt",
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


def _at(stage, current: int, newest: int) -> bool:
    state = _state(stage.cluster)
    if state is None or not _clean(stage):
        return False
    return (state.current == current and state.latest_version() == newest
            and not state.in_flight())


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
    say(f"Dựng lại sân khấu: đội máy mới, đưa nhanh lên v{current}…")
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


def _verdict_line(decided: dict[str, Any]) -> str:
    word = "ĐẠT" if decided["verdict"] == "pass" else "TRƯỢT"
    reason = str(decided.get("reason", "")).rstrip(". ")
    if decided.get("decided_by") == "hard_checks":
        return f"Kiểm cứng chấm {word} trước khi cần tới giám khảo: {reason}"
    return f"Giám khảo {decided['judge']} chấm {word}: {reason}"


# ------------------------------------------------------------------ scenes --
async def scene_1(stage, say: Say, **_: Any) -> dict[str, Any]:
    """First release v1: Raft assigns room leaders; the origin sends about one copy per room."""
    state = _state(stage.cluster)
    if state is None or state.versions or not _clean(stage):
        say("Khởi động đội máy mới: 3 nút origin chạy Raft; 3 phòng A/B/C, mỗi phòng 4 máy.")
        await stage.reset()
    cluster = stage.cluster
    leader = await cluster.wait_leader()
    say(f"Raft bầu {leader.id} làm leader (nhiệm kỳ {leader.raft.term}).")
    await cluster.wait_groups()
    groups = cluster.state().groups
    rooms = ", ".join(f"{g} → {info['leader']} (Raft #{info['index']})"
                      for g, info in sorted(groups.items()))
    say("Không bầu cử trong phòng: leader Raft nghe nhịp tim từng máy rồi ghi danh sách máy sống "
        f"và trưởng phòng vào log: {rooms}. Máy chạy trợ lý ({', '.join(_app_hosts(cluster))}) "
        "không làm trưởng phòng.")
    package = cluster.demo_package(1, stage.weights)
    size = package.manifest["total_bytes"]
    chunk_kb = cluster.spec.chunk_size // 1024
    say(f"Phát hành v1: {len(set(package.hashes))} khối × {chunk_kb} KB = {_mb(size)}. Mỗi khối lên "
        "2/3 nút origin (W=2); manifest ký bằng khóa operator. Bản đầu tiên duyệt tay (chưa có gì để so).")
    await cluster.publish(package, approve=True, notes="first release")
    say("Trưởng phòng kéo mỗi khối từ origin một lần rồi đẩy lần lượt cho từng máy trong phòng; "
        "các máy đổi khối cho nhau (hiếm nhất trước, tối đa 8 song song).")
    await cluster.wait_active(1, timeout=60)
    await cluster.wait_gateways(1)
    state = cluster.state()
    sent, xroom = origin_bytes(cluster), cross_room(cluster)
    path = lifecycle_path(cluster, 1)
    say(f"Vòng đời v1 trong Raft: {path}.")
    if STATE_NAMES["abort"] in path:
        timing = cluster.spec.timing_profile()
        say(f"Rào bị HỦY vì có máy {timing.prepare_window:g} s không tải thêm được khối nào; "
            f"mở lại sau {timing.tpc_retry_backoff:g} s.")
    else:
        say("Rào sẵn sàng mở ngay khi duyệt, lúc nhiều máy còn đang tải: máy nào báo số khối "
            "còn tăng thì leader chờ tiếp, không đổ lỗi; cả đội xong thì chốt một lần.")
    say(f"Cả {len(cluster.peers)} máy chạy v1. Origin gửi {sent / size:.2f}× cỡ gói "
        f"(≈ 1 bản mỗi phòng); giữa các phòng {xroom / size:.2f}×; "
        f"{_mb(peer_bytes(cluster))} còn lại đi giữa các máy trong phòng.")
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
        f"khối mới = {_mb(fresh_bytes)}. Raft chỉ cho một phiên bản đang bay mỗi lúc.")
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
                "người dùng không được gửi cho giám khảo.")
        evals = status.get("eval", {}).get("2", {})
        if evals.get("stage") in ("judging", "judged", "decided") and "eval" not in told:
            told.add("eval")
            say(f"Validator hỏi bản thử {evals.get('total', 0)} câu của bộ đề cố định trong gói "
                "(eval/cases.json); chấm: kiểm cứng trước, rồi chấm 2 lần đảo thứ tự, ngưỡng 80%.")
        decided = status.get("decided", {}).get("2")
        if decided and "verdict" not in told:
            told.add("verdict")
            say(_verdict_line(decided) + ". Validator ký phán quyết bằng khóa riêng của nó.")
        tx = state.open_tx(2)
        if tx and "tpc" not in told:
            told.add("tpc")
            say(f"Leader Raft mở rào sẵn sàng {tx['txid']} (Raft #{tx['start_index']}) với "
                f"{len(tx['participants'])} máy: máy chưa đủ khối trả lời 'chưa sẵn sàng' và tải ngay; "
                "chỉ khi tất cả 'sẵn sàng' mới chốt.")
        if life == "current" and "commit" not in told:
            told.add("commit")
            say(f"Điểm chốt duy nhất: lệnh tpc_decide ở Raft #{state.current_index} vừa ghi quyết định "
                "vừa đặt v2 làm hiện hành; leader gửi lại quyết định tới khi mọi máy xác nhận.")

    await traffic.until(_everyone_on(cluster, 2), 50, tick)
    tick()
    await cluster.wait_gateways(2)
    await traffic.burst(8)
    delta = origin_bytes(cluster) - before
    xdelta = cross_room(cluster) - xbefore
    blocked = blocked_replies(cluster) - blocked_before
    say(f"Vòng đời v2: {lifecycle_path(cluster, 2)}.")
    say(f"Cả đội lên v2. {traffic.replies} câu trả lời trong lúc chuyển (3 phiên, mỗi phiên đi qua "
        f"cả 2 gateway): {traffic.mixed} lần một phiên thấy bản cũ sau bản mới; gateway chặn {blocked} "
        f"câu sai bản. Origin gửi thêm {_mb(delta)} = {delta / max(fresh_bytes, 1):.2f}× phần đổi; "
        f"giữa các phòng {_mb(xdelta)}.")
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
    say(f"Tắt máy {off}: nó sẽ lỡ toàn bộ v3.")
    package = cluster.demo_package(3, stage.weights)
    v3_only = set(new_chunks(cluster, package))
    await cluster.publish(package, notes="v3 build")
    say(f"Phát hành v3 (lớp 7 hỏng có chủ đích). v3 vào phòng thử {cluster.spec.trial_group}; "
        "validator hỏi bộ đề cố định.")
    traffic = Traffic(cluster)
    told: set[str] = set()

    def tick() -> None:
        decided = (cluster.validator.status() if cluster.validator else {}).get("decided", {}).get("3")
        if decided and "verdict" not in told:
            told.add("verdict")
            say(_verdict_line(decided) + ".")

    await traffic.until(lambda: 3 in cluster.state().deaths, 50, tick)
    tick()
    death = cluster.state().deaths[3]
    say(f"Raft ghi cờ thu hồi v3 tại #{death['index']} (do {death['by']}). Yêu cầu nào bắt đầu từ chỉ số "
        "này trở đi không được phục vụ v3; máy nhận cờ gỡ v3 và xóa các khối chỉ v3 dùng.")
    await cluster.wait_for(
        lambda: all(3 not in p.app.loaded() for p in cluster.peers.values() if p.app),
        20, "trial unload")
    say(f"{', '.join(_app_hosts(cluster, cluster.spec.trial_group))} đã gỡ v3; người dùng vẫn chỉ thấy v2 "
        f"({traffic.by_version.get(3, 0)} câu trả lời v3 cho người dùng).")
    mark = len(cluster.events())
    await cluster.restart(off)
    say(f"{off} bật lại và hỏi leader Raft (anti-entropy)…")
    await cluster.wait_for(
        lambda: off in cluster.peers and 3 in cluster.peers[off].dead and cluster.peers[off].active == 2,
        30, f"{off} catch-up")
    await asyncio.sleep(0.5)
    fetched = sum(1 for e in cluster.events()[mark:]
                  if e["ev"] == "chunk_stored" and e["node"] == off and e.get("hash") in v3_only)
    say(f"{off} thấy cờ thu hồi v3 và ở lại v2; nó tải {fetched} khối của v3.")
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
    say(f"Đội máy mới; phát hành v1 rồi tắt trưởng phòng {room} giữa lúc đang tải.")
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
    say(f"{old} (trưởng phòng {room}, giao ở Raft #{old_index}) bị tắt khi mới có {pct}% của v1.")
    await cluster.wait_for(lambda: _room_leader(cluster, room)[0] not in ("", old), 20,
                           f"a new room-{room} leader")
    new, new_index = _room_leader(cluster, room)
    say(f"Leader Raft không còn nghe nhịp tim của {old} → ghi lệnh members ở Raft #{new_index}: "
        f"trưởng phòng {room} = {new}. Máy chỉ theo phân công có chỉ số Raft cao hơn cái đã biết; "
        "không có bầu cử trong phòng.")
    await cluster.wait_active(1, timeout=60)
    say(f"Phòng {room} tải xong v1 mà không cần {old}.")
    await cluster.restart(old)
    say(f"{old} bật lại với ổ đĩa cũ (nhớ phân công #{old_index} và {pct}% v1)…")
    await cluster.wait_for(
        lambda: old in cluster.peers and cluster.peers[old].active == 1
        and cluster.peers[old].leader == _room_leader(cluster, room)[0], 30, f"{old} caught up")
    peer = cluster.peers[old]
    say(f"{old} nhận phân công mới hơn (Raft #{peer.assign_index} > #{old_index}) nên theo {peer.leader} "
        "thay vì giành lại, rồi tải bù phần thiếu trong phòng.")
    copies, xroom = origin_bytes(cluster) / size, cross_room(cluster) / size
    say(f"Origin đã gửi {copies:.2f}× cỡ gói cho 3 phòng (phần {old} chưa kịp chia phải kéo lại); "
        f"giữa các phòng {xroom:.2f}×.")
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
        "(lỗi đĩa giả lập trong code).")
    await cluster.publish(cluster.demo_package(2, stage.weights), notes="v2: answers in Vietnamese")
    say("Phát hành v2; chờ giám khảo duyệt và leader Raft mở rào sẵn sàng…")
    traffic = Traffic(cluster)
    await traffic.until(lambda: _state(cluster) is not None and _state(cluster).open_tx(2) is not None, 50)
    leader = cluster.leader()
    tx = cluster.state().open_tx(2)
    killed = leader.id
    await cluster.kill(killed)
    say(f"Rào {tx['txid']} (Raft #{tx['start_index']}) đang chờ {len(tx['participants'])} máy: "
        f"tắt leader Raft {killed} ngay giữa rào.")
    new = await cluster.wait_leader()
    say(f"{new.id} lên leader (nhiệm kỳ {new.raft.term}). Lệnh mở rào nằm trong log đã nhân bản nên "
        "leader mới hỏi lại 'sẵn sàng?' cho cùng giao dịch thay vì để nó treo.")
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
                else:
                    line += f"; thử lại sau {timing.tpc_retry_backoff:g} s."
                say(line)
            else:
                missing = "" if stuck in t["participants"] else f" (không có {stuck})"
                say(f"Rào {txid} gồm {len(t['participants'])} máy{missing} → CHỐT v2 tại Raft "
                    f"#{t['decision_index']}.")

    await traffic.until(lambda: _state(cluster).lifecycle(2) == "current", 50, tick)
    tick()
    others = [p for p in cluster.peers if p != stuck]
    await traffic.until(lambda: all(cluster.peers[p].active == 2 for p in others if p in cluster.peers), 20)
    quarantined_at = cluster.state().quarantined.get(stuck)
    stall(cluster, stuck, False)
    say(f"Gỡ kẹt {stuck}: nó tải bù v2 trong phòng {cluster.spec.group_of(stuck)}…")
    await traffic.until(lambda: stuck not in cluster.state().quarantined
                        and cluster.peers[stuck].active == 2, 30, tick)
    say(f"{stuck} đã chạy v2 (bản chốt sau lúc bị cách ly) → leader Raft gỡ cách ly. "
        f"Người dùng: {traffic.replies} câu trả lời, {traffic.mixed} lần thấy bản cũ sau bản mới.")
    await cluster.restart(killed)
    say(f"{killed} bật lại làm follower và bắt kịp log Raft.")
    await settle(cluster)
    state = cluster.state()
    return {"killed": killed, "new_leader": new.id, "aborts": aborts, "quarantined_at": quarantined_at,
            "commit_index": state.current_index, "current": state.current, "mixed": traffic.mixed,
            "still_quarantined": sorted(state.quarantined)}


async def scene_6(stage, say: Say, bug: str = DEFAULT_BUG, **_: Any) -> dict[str, Any]:
    """Bug injection: a fleet with one pre-installed bug; the checker must catch it."""
    if bug not in scenarios.TRIGGERS:
        raise ValueError(f"unknown bug {bug!r}; choose one of {sorted(scenarios.TRIGGERS)}")
    trigger, invariant = scenarios.TRIGGERS[bug]
    label = BUG_LABELS.get(bug, bug)
    say(f"Khởi động lại đội máy với lỗi '{bug}' ({label}); bộ kiểm tra phải bắt được {invariant}.")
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
            "chấm trên những gì đã xảy ra.")
        await cluster.snapshot_all()
        report = check(cluster.events(), cluster.spec.trial_group)
    caught = not report.ok(invariant)
    first = next((f.message for f in report.findings if f.invariant == invariant), "")
    if caught:
        say(f"Bắt được: {invariant} VI PHẠM — {first}")
    else:
        say(f"KHÔNG bắt được lỗi {bug} qua {invariant}.")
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
        "mỗi khối 2 bản (W=2).")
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
            f"(bản mới nhất vẫn là v{latest}).")
        say("Chạy lại lệnh phát hành: trước hết hỏi từng nút origin 'đã có khối nào?' (HasChunks)…")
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
        f"Raft ghi v2 tại #{result.raft_index}.")
    say("Gói đầy đủ đi tiếp như mọi bản: phòng thử → giám khảo → rào sẵn sàng → chốt.")
    traffic = Traffic(cluster)
    await traffic.until(_everyone_on(cluster, 2), 50)
    await cluster.wait_gateways(2)
    state = cluster.state()
    say(f"Cả đội chạy v2 (chốt ở Raft #{state.current_index}): các khối tải lên hai lần ghép lại đúng hash.")
    await settle(cluster)
    return {"chunks": total, "needed": len(need), "first_ready": ready1, "first_bytes": first_bytes,
            "resumed_sent_chunks": result.sent_chunks, "resumed_skipped": result.skipped_chunks,
            "second_bytes": second_bytes, "copies_placed": placed2 - placed0,
            "copies_needed": 2 * len(need), "raft_index": result.raft_index,
            "commit_index": state.current_index}


SCENES: dict[int, tuple[str, Callable[..., Any]]] = {
    1: ("Phát hành đầu v1", scene_1),
    2: ("v2: thử → giám khảo → rào 2PC", scene_2),
    3: ("v3 hỏng: cờ thu hồi", scene_3),
    4: ("Trưởng phòng chết giữa chừng", scene_4),
    5: ("Rào 2PC: leader chết, máy kẹt bị cách ly", scene_5),
    6: ("Cài lỗi: bộ kiểm tra bắt", scene_6),
    7: ("Tải lên đứt giữa chừng, chạy tiếp", scene_7),
}
