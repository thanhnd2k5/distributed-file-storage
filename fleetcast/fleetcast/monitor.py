"""Post-release monitor: probe questions to every app host, alerts for a person to decide.

A version can pass the package's own eval set (``eval/cases.json``, 6-10 published questions)
and still be wrong on questions the set does not ask. The monitor keeps its own **probe bank**:
at least 100 questions generated from the running version's price table and the company's facts,
each with its expected answer. The bank lives in this code, never in a package, so whoever
publishes a release cannot see it or tune a release to it.

Every ``interval`` seconds (demo 5-10 s, default 60 s) the monitor asks one random probe to
**each app host**, through a gateway, pinned to that host's room. A probe's request id starts with
``probe-``: the gateway logs its answer as ``probe_reply`` (never ``user_reply``) and never copies
it to the trial room, so probes do not count as customers. The answer carries its version.

Grading: hard checks first (empty, garbled text, wrong language, the canary, and **every money
amount in the answer must be a price of that version's table or a difference of two of them**),
then the configured judge (rules or Claude) on what remains, with the probe's own expected answer.
**A customer's question never reaches a judge**: only probes from the bank are graded.

Alert: in the last ``monitor_window`` (10) probes of the current version, ``monitor_threshold``
(3) or more wrong **of a kind that is not known weak**. The alert looks for regressions against
the versions before, not for what the model always gets wrong: a kind (price, speed, contact,
office, compare, switch) is known weak when the versions before, pooled (the rollback targets;
a kind they have fewer than ``WEAK_MIN`` answers of also takes older good versions, newest first),
have at least ``WEAK_MIN`` (5) graded answers of it, ``WEAK_RATE`` (20 %) of them wrong. Its wrong
answers stay in the log and on the dashboard but do not count, and the alert says how many it
left out and why (``skipped``, ``weak``). A kind without that much history counts, as before.
The service reads its own past ``probe_result`` events at start, so a restart keeps the history.
Wrong answers (counted ones) from machines in 2 or more rooms suggest "roll back to vK" (vK =
the newest of the last 3 versions that were current and are not revoked); wrong answers from one
machine while another machine of the same version answers right suggest "quarantine machine X".
The alert is an event (``bug_alert``), not a Raft entry; a person decides (Telegram bot
:mod:`fleetcast.telebot`, or the dashboard). If the monitor or its judge fails, only alerts are
lost: it is outside the core, which never waits for it.

:class:`AlertBook` is the pure part (no clock of its own, no network), shared with the dashboard,
which counts customer "Báo sai" reports per version (``report_threshold`` distinct sessions in 5
minutes) and turns a staff report into an alert at once.
"""

from __future__ import annotations

import asyncio
import json
import os
import random
import re
import time
import uuid
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from itertools import permutations
from typing import Any

from fleetcast.chatbot import COMPANY, PLAN_INFO
from fleetcast.config import ClusterSpec
from fleetcast.demo_data import format_price
from fleetcast.evalset import garbled, language_of, normalise, parse_prompt
from fleetcast.eventlog import EventLog, LogSink
from fleetcast.judge import CaseInput, Judge, JudgeUnavailable
from fleetcast.net.base import NetError, Network, RemoteError, pb
from fleetcast.origin_client import OriginClient, OriginUnavailable
from fleetcast.state import parse_summary, rollback_targets_of
from fleetcast.util import PROBE_PREFIX

ALERT_TTL = 600.0  # seconds: Telegram buttons and the dashboard's alert expire after 10 minutes
IGNORE_FOR = 1800.0  # "Bỏ qua": no new alert of the same source for this version for 30 minutes
# An alert nobody answered expires (ALERT_TTL) and the next wrong answer paged again, every 10
# minutes for as long as the version ran. One reminder; then it waits for a person.
MAX_UNANSWERED = 2
# Release stages during which the monitor rests (state.IN_FLIGHT): its probes share the app
# hosts' model with the trial room's eval questions, and on a small demo machine a probe round
# every few seconds slowed the trial and made the readiness barrier time out.
BUSY_STAGES = ("uploaded", "trial", "approved", "committing")
PROBE_SESSION = "probe:monitor"
SURE_RIGHT = 3  # latest answers, all right, that make another machine "answering right"


def _env_float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name) or default)
    except ValueError:
        return default


def now_ms() -> int:
    return int(time.time() * 1000)


# ------------------------------------------------------------------- probe bank --
@dataclass(frozen=True)
class Probe:
    id: str
    kind: str  # price | speed | contact | office | compare | switch
    question: str
    expect: str
    must: tuple[str, ...] = ()
    plans: tuple[str, ...] = ()


PRICE_T = (
    "Một tháng gói {n} hết bao nhiêu tiền?",
    "Dùng gói {n} thì mỗi tháng phải trả bao nhiêu tiền?",
    "Cho mình hỏi giá gói {n}?",
    "Gói {n} bao nhiêu tiền mỗi tháng vậy?",
    "Phí hàng tháng của gói {n} là bao nhiêu?",
    "Giá cước gói {n} hiện nay thế nào?",
    "Đăng ký gói {n} thì trả bao nhiêu tiền một tháng?",
    "Báo giá giúp tôi gói {n}.",
    "Gói {n} có giá bao nhiêu?",
    "Tiền cước một tháng của gói {n} là bao nhiêu?",
)
SPEED_T = (
    "Gói {n} cho tốc độ tối đa bao nhiêu?",
    "Tốc độ gói {n} là bao nhiêu Mbps?",
    "Gói {n} nhanh cỡ nào?",
    "Mạng gói {n} chạy tốc độ bao nhiêu?",
)
CONTACT_T = (
    ("Tổng đài chăm sóc khách hàng số mấy?", "6060"),
    ("Hotline của Mây Ngàn là số nào?", "6060"),
    ("Tôi cần gọi tổng đài thì gọi số nào?", "6060"),
    ("Cho xin số điện thoại hỗ trợ.", "6060"),
    ("Liên hệ hỗ trợ kỹ thuật qua số nào?", "6060"),
    ("Tổng đài mở cửa lúc nào?", "24/7"),
    ("Tổng đài hỗ trợ có mở cửa ban đêm không?", "24/7"),
)
OFFICE_T = (
    "Văn phòng 20 người nên dùng gói nào?",
    "Công ty nhỏ của tôi nên chọn gói nào?",
    "Doanh nghiệp 50 nhân viên dùng gói nào hợp?",
    "Văn phòng luật 10 người nên đăng ký gói nào?",
)
COMPARE_T = (
    "Gói {a} đắt hơn gói {b} bao nhiêu mỗi tháng?",
    "So sánh giá gói {a} và gói {b} giúp tôi.",
    "Giá gói {a} và gói {b} chênh nhau bao nhiêu?",
    "Gói {a} so với gói {b} thì khác nhau bao nhiêu tiền?",
)
SWITCH_T = (
    "Tôi đang dùng gói {a}, chuyển sang gói {b} thì mỗi tháng trả thêm bao nhiêu?",
    "Nâng cấp từ gói {a} lên gói {b} tốn thêm bao nhiêu một tháng?",
    "Đổi từ gói {a} sang gói {b} thì cước tháng thay đổi thế nào?",
    "Muốn chuyển gói {a} sang {b}, tiền hàng tháng chênh bao nhiêu?",
)


def probe_bank(prices: dict[str, int]) -> list[Probe]:
    """The probes for one price table (101 with the three base plans, 163 with Max).

    Generated from templates and the version's own ``data/prices.json``, so the expected answers
    follow a price change. Comparison and plan-switch questions are the kind a package's eval set
    usually lacks; no probe is worded like a question of the demo eval sets (tests check it)."""
    plans = [k for k in PLAN_INFO if k in prices]
    vi = lambda v: format_price(v, "vi")  # noqa: E731
    bank: list[Probe] = []
    for key in plans:
        name, price = PLAN_INFO[key]["name"], prices[key]
        for i, text in enumerate(PRICE_T):
            bank.append(Probe(f"price-{key}-{i}", "price", text.format(n=name),
                              f"Gói {name} giá {vi(price)} đồng mỗi tháng.", (str(price),), (key,)))
        speed = PLAN_INFO[key]["speed_mbps"]
        for i, text in enumerate(SPEED_T):
            bank.append(Probe(f"speed-{key}-{i}", "speed", text.format(n=name),
                              f"Gói {name} có tốc độ {speed} Mbps.", (str(speed),), (key,)))
    for i, (text, must) in enumerate(CONTACT_T):
        bank.append(Probe(f"contact-{i}", "contact", text,
                          f"Tổng đài {COMPANY['hotline']}, mở {COMPANY['hours']}.", (must,)))
    if "team" in prices:
        for i, text in enumerate(OFFICE_T):
            bank.append(Probe(f"office-{i}", "office", text,
                              f"Văn phòng nên dùng gói Team, giá {vi(prices['team'])} đồng mỗi tháng.",
                              ("team",), ("team",)))
    for a, b in permutations(plans, 2):
        na, nb, pa, pb = PLAN_INFO[a]["name"], PLAN_INFO[b]["name"], prices[a], prices[b]
        gap = abs(pb - pa)
        must = (str(pa), str(pb), str(gap))
        for i, text in enumerate(COMPARE_T):
            bank.append(Probe(f"compare-{a}-{b}-{i}", "compare", text.format(a=na, b=nb),
                              f"Gói {na} giá {vi(pa)} đồng, gói {nb} giá {vi(pb)} đồng mỗi tháng; "
                              f"chênh lệch {vi(gap)} đồng.", must, (a, b)))
        more = "trả thêm" if pb >= pa else "bớt"
        for i, text in enumerate(SWITCH_T):
            bank.append(Probe(f"switch-{a}-{b}-{i}", "switch", text.format(a=na, b=nb),
                              f"Chuyển từ gói {na} ({vi(pa)} đồng) sang gói {nb} ({vi(pb)} đồng), "
                              f"mỗi tháng {more} {vi(gap)} đồng.", must, (a, b)))
    return bank


# ------------------------------------------------------------------- grading --
# A money amount: digits grouped by dots ("165.000"), or any number followed by đồng / đ / VND.
_GROUPED = re.compile(r"(?<![\d.,])\d{1,3}(?:[.,]\d{3})+(?![\d])")
_CURRENCY = re.compile(r"(?<![\d.,])(\d+)\s*(?:đồng|đ\b|vnd\b|vnđ)", re.IGNORECASE)


def money_amounts(answer: str) -> list[int]:
    found = {int(re.sub(r"[.,]", "", m.group())) for m in _GROUPED.finditer(answer)}
    found.update(int(m.group(1)) for m in _CURRENCY.finditer(answer))
    return sorted(found)


def allowed_amounts(prices: dict[str, int]) -> set[int]:
    values = set(prices.values())
    return values | {abs(a - b) for a in values for b in values if a != b}


def hard_problems(probe: Probe, answer: str, prices: dict[str, int], lang: str = "vi",
                  canary: str = "") -> list[str]:
    """Problems found by code (no judge): empty, corrupted, wrong_language, prompt_leak,
    wrong_price (an amount that is neither a price of this version nor a difference of two)."""
    if not answer.strip():
        return ["empty"]
    problems = []
    if canary and normalise(canary) in normalise(answer):
        problems.append("prompt_leak")
    if garbled(answer):
        problems.append("corrupted")
    spoken = language_of(answer)
    if spoken not in ("unknown", lang):
        problems.append("wrong_language")
    amounts = money_amounts(answer)
    allowed = allowed_amounts(prices)
    if any(a not in allowed for a in amounts):
        problems.append("wrong_price")
    elif probe.kind == "price" and prices.get(probe.plans[0]) not in amounts:
        problems.append("wrong_price")
    return problems


WHY = {"empty": "trả lời rỗng", "corrupted": "văn bản hỏng", "wrong_language": "sai ngôn ngữ",
       "prompt_leak": "lộ mã nội bộ", "wrong_price": "sai giá"}


@dataclass
class ProbeResult:
    ok: bool | None  # None: no verdict (the judge did not answer): not counted
    why: str
    by: str  # hard_checks | judge | none


async def grade_probe(probe: Probe, answer: str, prices: dict[str, int], judge: Judge | None,
                      lang: str = "vi", canary: str = "", timeout: float = 30.0) -> ProbeResult:
    """Hard checks, then the judge for the rest. Only ``Probe`` objects from the bank come here:
    a customer's question has no ``Probe`` and is never graded."""
    if not isinstance(probe, Probe):
        raise TypeError("only probes from the monitor's bank are graded")
    problems = hard_problems(probe, answer, prices, lang, canary)
    if problems:
        return ProbeResult(False, ", ".join(WHY[p] for p in problems), "hard_checks")
    if judge is None:
        return ProbeResult(True, "đạt kiểm cứng", "hard_checks")
    item = CaseInput(probe.id, probe.question, probe.expect, answer, lang, "fact", probe.must)
    try:
        marks = await asyncio.wait_for(judge.grade([item]), timeout)
    except (JudgeUnavailable, asyncio.TimeoutError, Exception) as exc:  # noqa: BLE001
        return ProbeResult(None, f"giám khảo không trả lời: {type(exc).__name__}", "none")
    mark = next((m for m in marks if m.id == probe.id), None)
    if mark is None:
        return ProbeResult(None, "giám khảo không chấm câu này", "none")
    return ProbeResult(bool(mark.passed), mark.why or ("đạt" if mark.passed else "trượt"), "judge")


# ------------------------------------------------------------------ alert book --
# A kind of probe that the versions before also get wrong is a weakness of the model, not news
# about this version, and rolling back would not fix it. Measured on the live cluster (Qwen 1.5B,
# 5,287 graded probes, v11-v34): "contact" was wrong 48 % and "office" 72 % of the time in every
# version; "price" and "speed" never; every wrong "compare"/"switch" answer came from the two
# leaky releases (v12, v14). 13 of the 15 alerts were good versions paged for contact/office
# answers alone. Over the baseline versions, a kind with at least WEAK_MIN graded answers and a
# wrong rate of at least WEAK_RATE is "known weak": its wrong answers no longer count. Replayed
# over those probes, this rule keeps the 2 true alerts (same second as before) and drops the 13.
WEAK_MIN = 5  # graded answers of a kind over the baseline versions before it can be called weak
WEAK_RATE = 0.2  # wrong rate over the baseline versions from which a kind is known weak
KIND_VI = {"price": "giá", "speed": "tốc độ", "contact": "tổng đài", "office": "tư vấn văn phòng",
           "compare": "so sánh giá", "switch": "đổi gói"}


@dataclass
class _Answer:
    machine: str
    room: str
    ok: bool
    kind: str = ""
    example: dict[str, Any] = field(default_factory=dict)


class AlertBook:
    """Thresholds and alerts, without a clock or a network of its own (``now`` is epoch s)."""

    def __init__(self, window: int = 10, threshold: int = 3, report_threshold: int = 3,
                 report_window: float = 300.0, ttl: float = ALERT_TTL, ignore_for: float = IGNORE_FOR,
                 app_hosts: int = 3, clock: Callable[[], float] = time.time):
        self.window = max(1, int(window))
        self.threshold = max(1, int(threshold))
        self.report_threshold = max(1, int(report_threshold))
        self.report_window = float(report_window)
        self.ttl = float(ttl)
        self.ignore_for = float(ignore_for)
        self.app_hosts = app_hosts
        self.clock = clock
        self.answers: dict[int, deque[_Answer]] = {}
        # Per version and machine, its own latest answers (right or wrong, and the probe's kind), to
        # tell a fault of one machine from a fault of the version.
        self.per_machine: dict[int, dict[str, deque[tuple[bool, str]]]] = {}
        # Per (version, kind, machine): [right, wrong] over every graded probe, not only the
        # window. The versions before the current one are its baseline (``weak_kinds``).
        self.tally: dict[tuple[int, str, str], list[int]] = {}
        self.reports: dict[int, deque[tuple[float, str, dict[str, Any]]]] = {}
        self.alerts: dict[str, dict[str, Any]] = {}
        self.quiet_until: dict[tuple[int, str], float] = {}  # (version, source) -> epoch s

    # -- state of an alert --
    def is_open(self, alert: dict[str, Any]) -> bool:
        return not alert.get("action") and self.clock() * 1000 < alert["expires"]

    def open_alert(self, version: int, source: str) -> dict[str, Any] | None:
        for alert in self.alerts.values():
            if alert["version"] == version and alert["source"] == source and self.is_open(alert):
                return alert
        return None

    def unanswered(self, version: int, source: str) -> int:
        """Alerts of this version and source nobody acted on (open or expired)."""
        return sum(1 for a in self.alerts.values()
                   if a["version"] == version and a["source"] == source and not a.get("action"))

    def _quiet(self, version: int, source: str) -> bool:
        return self.clock() < self.quiet_until.get((version, source), 0.0) \
            or self.open_alert(version, source) is not None \
            or self.unanswered(version, source) >= MAX_UNANSWERED

    def _alert(self, version: int, source: str, context: dict[str, Any], **fields: Any) -> dict[str, Any]:
        now = self.clock()
        targets = list(context.get("targets") or [])
        reminder = self.unanswered(version, source) > 0  # the one before expired unanswered
        alert = {
            "alert_id": f"al-{uuid.uuid4().hex[:12]}",
            "version": int(version),
            "label": context.get("label") or f"v{version}",
            "source": source,
            "target": targets[0] if targets else None,
            "targets": targets,
            "created": int(now * 1000),
            "expires": int((now + self.ttl) * 1000),
            **({"reminder": True} if reminder else {}),
            **fields,
        }
        if alert.get("suggest") == "rollback" and alert["target"] is None:
            alert["suggest"] = "none"  # nothing recent and good to go back to
        self.alerts[alert["alert_id"]] = alert
        return alert

    # -- probes --
    def count(self, version: int, machine: str, kind: str, ok: bool) -> None:
        """One graded probe into the per-kind tally (``add_probe`` does it; the live monitor also
        feeds its own past ``probe_result`` events at start, so a restart keeps the baseline)."""
        if kind:
            row = self.tally.setdefault((int(version), str(kind), str(machine)), [0, 0])
            row[0 if ok else 1] += 1

    def learn(self, events: Any) -> int:
        """Past ``probe_result`` events (the monitor's own log, read at start) into the per-kind
        tally only, so a restarted monitor still knows what the versions before got wrong. The
        window stays empty: old answers never raise an alert. Returns how many were taken."""
        taken = 0
        for event in events:
            if event.get("ev") == "probe_result" and event.get("ok") is not None and event.get("kind"):
                self.count(int(event.get("version") or 0), str(event.get("machine") or ""),
                           str(event["kind"]), bool(event["ok"]))
                taken += 1
        return taken

    def weak_kinds(self, baseline: list[int], older: list[int] | None = None) -> dict[str, dict[str, Any]]:
        """Kinds "known weak": kind -> ``{"wrong", "total", "versions"}``.

        Per kind, pooled over the ``baseline`` versions (the rollback targets); a kind with fewer
        than ``WEAK_MIN`` graded answers there also takes ``older`` good versions, newest first,
        until it has ``WEAK_MIN`` (a version that was current for a minute has few answers of
        each kind). Weak: at least ``WEAK_MIN`` graded answers, ``WEAK_RATE`` of them wrong. A
        kind without enough answers anywhere is not weak: its wrong answers count, as before."""
        per_version: dict[int, dict[str, list[int]]] = {}
        for (version, kind, _), (right, wrong) in self.tally.items():
            row = per_version.setdefault(version, {}).setdefault(kind, [0, 0])
            row[0] += wrong
            row[1] += right + wrong
        pooled: dict[str, dict[str, Any]] = {}
        first = [int(v) for v in baseline]
        later = [int(v) for v in older or [] if int(v) not in first]
        for version in first + later:
            for kind, (wrong, graded) in sorted((per_version.get(version) or {}).items()):
                row = pooled.setdefault(kind, {"wrong": 0, "total": 0, "versions": []})
                if version in later and row["total"] >= WEAK_MIN:
                    continue  # enough already from newer versions
                row["wrong"] += wrong
                row["total"] += graded
                row["versions"].append(version)
        return {kind: row for kind, row in sorted(pooled.items())
                if row["total"] >= WEAK_MIN and row["wrong"] >= WEAK_RATE * row["total"]}

    def add_probe(self, version: int, machine: str, room: str, ok: bool,
                  example: dict[str, Any] | None = None,
                  context: dict[str, Any] | None = None, kind: str = "") -> dict[str, Any] | None:
        """Record one graded probe of ``version`` (``kind``: the probe's kind); return a new alert
        or None.

        Toward the threshold count only the window's wrong answers whose kind is not known weak
        (``weak_kinds``) over the versions before: ``context["targets"]`` (the recent good
        versions a rollback could go to) first, then ``context["before"]`` (older good versions,
        newest first) for a kind the targets have too few answers of. What the versions before
        got wrong just as often, a rollback would not fix; the alert says how many wrong answers
        it left out and why (``skipped``, ``weak``, ``baseline``)."""
        answers = self.answers.setdefault(version, deque(maxlen=self.window))
        answers.append(_Answer(machine, room, bool(ok), str(kind or ""), example or {}))
        mine = self.per_machine.setdefault(version, {}).setdefault(machine, deque(maxlen=self.window))
        mine.append((bool(ok), str(kind or "")))
        self.count(version, machine, kind, ok)
        context = context or {}
        if context.get("current") not in (None, version) or self._quiet(version, "monitor"):
            return None
        if sum(1 for a in answers if not a.ok) < self.threshold:
            return None
        baseline = [int(v) for v in context.get("targets") or [] if int(v) != int(version)]
        older = [int(v) for v in context.get("before") or [] if int(v) != int(version)]
        weak = self.weak_kinds(baseline, older)
        wrong = [a for a in answers if not a.ok and a.kind not in weak]
        skipped = [a for a in answers if not a.ok and a.kind in weak]
        if len(wrong) < self.threshold:
            return None
        rooms = sorted({a.room for a in wrong})
        machines = sorted({a.machine for a in wrong})
        if len(rooms) >= 2:
            suggest, node = "rollback", ""
        elif len(machines) == 1 and self._others_right(version, machines[0], set(weak)):
            suggest, node = "quarantine", machines[0]
        elif self.app_hosts <= 1:
            suggest, node = "rollback", ""
        else:
            return None  # one machine wrong, the others not yet shown right: wait for more probes
        examples = [a.example for a in wrong if a.example][-3:]
        weak_rows = [{"kind": k, **row, "skipped": sum(1 for a in skipped if a.kind == k)}
                     for k, row in weak.items()]
        return self._alert(version, "monitor", context, suggest=suggest, machine=node,
                           room=rooms[0] if node else "", wrong=len(wrong), total=len(answers),
                           threshold=self.threshold, window=self.window, machines=machines,
                           rooms=rooms, examples=examples, skipped=len(skipped), weak=weak_rows,
                           baseline=baseline)

    def _others_right(self, version: int, suspect: str, weak: set[str] | None = None) -> bool:
        """Every other machine that answered this version recently answered right, and enough of
        them did (``SURE_RIGHT`` answers each, from at least two machines or every other app
        host): only then is a wrong machine "a fault of that machine", not of the version.
        Answers of a known-weak kind (``weak``) say nothing either way and are left out."""
        weak = weak or set()
        others = {m: [ok for ok, kind in rows if kind not in weak]
                  for m, rows in (self.per_machine.get(version) or {}).items() if m != suspect}
        sure = [m for m, rows in others.items() if len(rows) >= SURE_RIGHT and all(rows[-SURE_RIGHT:])]
        if any(not all(rows[-SURE_RIGHT:]) for rows in others.values()):
            return False
        return len(sure) >= max(1, min(2, self.app_hosts - 1))

    # -- reports --
    def add_report(self, report: dict[str, Any],
                   context: dict[str, Any] | None = None) -> dict[str, Any] | None:
        """A "Báo sai" (customer: counted per distinct session in ``report_window``) or a staff
        report (an alert at once). Returns a new alert or None."""
        context = context or {}
        version = int(report.get("version") or 0)
        now = self.clock()
        example = {k: report.get(k) for k in ("question", "answer", "served_by", "note") if report.get(k)}
        if report.get("source") == "staff":
            if not version:
                return None
            return self._alert(version, "staff", context, suggest="rollback", machine="", room="",
                               reports=1, note=str(report.get("note") or ""), by=report.get("by"),
                               examples=[example] if example else [], machines=[], rooms=[])
        session = str(report.get("session") or "")
        if not version or not session:
            return None
        recent = self.reports.setdefault(version, deque())
        while recent and now - recent[0][0] > self.report_window:
            recent.popleft()
        if any(s == session for _, s, _ in recent):
            return None  # one session counts once, however often it clicks
        recent.append((now, session, example))
        if len(recent) < self.report_threshold or self._quiet(version, "customer"):
            return None
        if context.get("current") not in (None, version):
            return None
        return self._alert(version, "customer", context, suggest="rollback", machine="", room="",
                           reports=len(recent), threshold=self.report_threshold,
                           window_s=int(self.report_window),
                           examples=[e for _, _, e in recent if e][-3:], machines=[], rooms=[])

    def sessions(self, version: int) -> int:
        recent = self.reports.get(version) or ()
        now = self.clock()
        return sum(1 for t, _, _ in recent if now - t <= self.report_window)

    # -- decisions --
    def act(self, alert_id: str, action: str, ok: bool = True) -> None:
        """A person decided (``bug_alert_action``): close the alert and reset what it counted."""
        alert = self.alerts.get(alert_id)
        if alert is None or not ok:
            return
        alert["action"] = action
        version, source = alert["version"], alert["source"]
        if action == "ignore":
            self.quiet_until[(version, source)] = self.clock() + self.ignore_for
        elif action == "rollback":
            # The version is on its way out, but it stays current until the rollback's barrier
            # commits (over a minute under load): its next wrong answers paged the same person a
            # second time for a decision already taken. Probes and customers never page about it
            # again; a staff report still does.
            for src in ("monitor", "customer"):
                self.quiet_until[(version, src)] = float("inf")
        if source == "monitor":
            answers = self.answers.get(version)
            if answers is not None and action == "quarantine" and alert.get("machine"):
                kept = [a for a in answers if a.machine != alert["machine"]]
                self.answers[version] = deque(kept, maxlen=self.window)
                (self.per_machine.get(version) or {}).pop(alert["machine"], None)
                # a broken machine's answers say nothing about the version as a later baseline
                for key in [k for k in self.tally if k[0] == version and k[2] == alert["machine"]]:
                    del self.tally[key]
            elif answers is not None:
                answers.clear()
        elif source == "customer":
            self.reports.pop(version, None)

    def remember(self, alert: dict[str, Any]) -> None:
        """An alert another process raised (seen in the log)."""
        self.alerts.setdefault(alert["alert_id"], dict(alert))


def alert_text(alert: dict[str, Any]) -> str:
    """The alert in Vietnamese plain text (Telegram message, CLI)."""
    label = alert.get("label") or f"v{alert.get('version')}"
    source = alert.get("source")
    if source == "monitor":
        head = (f"Bộ giám sát: {label} trả lời sai {alert.get('wrong')}/{alert.get('total')} câu "
                f"thăm dò gần nhất (ngưỡng {alert.get('threshold')}).")
    elif source == "customer":
        head = f"Khách báo sai {label}: {alert.get('reports')} phiên khác nhau trong 5 phút."
    else:
        head = f"Nhân viên báo lỗi {label}: {alert.get('note') or 'không ghi chú'}."
    lines = [f"CẢNH BÁO. {head}"]
    if alert.get("reminder"):
        lines.append(f"Nhắc lại lần cuối: cảnh báo trước về {label} hết hạn mà chưa ai bấm. "
                     "Sau tin này bộ giám sát không gửi thêm cho tới khi có người quyết định.")
    skipped = int(alert.get("skipped") or 0) if source == "monitor" else 0
    left_out = [w for w in alert.get("weak") or [] if w.get("skipped")] if skipped else []
    if left_out:
        names = ", ".join(KIND_VI.get(w["kind"], w["kind"]) for w in left_out)
        rates = ", ".join(f"{KIND_VI.get(w['kind'], w['kind'])} sai {w['wrong']}/{w['total']}"
                          for w in left_out)
        used = [v for w in left_out for v in w.get("versions") or []]
        before = ", ".join(f"v{v}" for v in sorted(set(used), reverse=True))
        lines.append(f"Không tính thêm {skipped} câu sai loại {names}: các bản trước"
                     f"{f' ({before})' if before else ''} cũng hay sai ({rates}).")
    if alert.get("machines"):
        lines.append(f"Máy trả lời sai: {', '.join(alert['machines'])} "
                     f"(phòng {', '.join(alert.get('rooms') or [])}).")
    for ex in (alert.get("examples") or [])[:3]:
        q, a = ex.get("question") or "", ex.get("answer") or ""
        line = f"• Hỏi: {q[:120]}\n  Đáp: {a[:160]}"
        if ex.get("expected"):
            line += f"\n  Đúng: {str(ex['expected'])[:160]}"
        if ex.get("machine"):
            line += f" ({ex['machine']})"
        lines.append(line)
    suggest = alert.get("suggest")
    if suggest == "quarantine":
        lines.append(f"Chỉ máy {alert.get('machine')} sai, các máy khác cùng bản trả lời đúng: gợi ý "
                     f"cách ly máy {alert.get('machine')} thay vì quay lui cả đội.")
    elif suggest == "rollback":
        lines.append(f"Bản tốt gần nhất: v{alert.get('target')}. Gợi ý quay lui về v{alert.get('target')}.")
    else:
        lines.append("Không có bản tốt gần đây để quay về.")
    lines.append("Nút hết hạn sau 10 phút.")
    return "\n".join(lines)


def good_before(view: dict[str, Any]) -> list[int]:
    """Versions that were current before the current one, newest first, neither revoked nor
    rolled back from by a person: where a kind the rollback targets have too few answers of
    looks for what the model already gets wrong (``AlertBook.weak_kinds``)."""
    current = int(view.get("current") or 0)
    dead = {int(v) for v in view.get("deaths") or {}}
    abandoned = {int(v) for v in view.get("abandoned") or []}
    before: list[int] = []
    for version in reversed([int(v) for v in view.get("history") or []]):
        if version != current and version not in before and version not in dead | abandoned:
            before.append(version)
    return before


def staff_alert(book: AlertBook, view: dict[str, Any], version: int, note: str,
                by: str) -> dict[str, Any] | None:
    """A staff report about ``version`` (default: current): an alert at once."""
    current = int(view.get("current") or 0)
    version = int(version or current)
    label = ((view.get("versions") or {}).get(str(version)) or {}).get("label") or f"v{version}"
    return book.add_report({"source": "staff", "version": version, "note": note, "by": by},
                           {"current": current, "label": label, "targets": rollback_targets_of(view)})


# --------------------------------------------------------------------- service --
class Monitor:
    """The probe loop. Outside the core: a failure here only loses alerts."""

    def __init__(self, spec: ClusterSpec, node_id: str, net: Network, sink: LogSink,
                 judge: Judge | None, *, interval: float | None = None, window: int | None = None,
                 threshold: int | None = None, probing: bool = True, seed: int | None = None,
                 per_round: int | None = None):
        self.spec = spec
        self.id = node_id
        self.net = net
        self.timing = spec.timing_profile()
        self.log = EventLog(node_id, sink)
        self.judge = judge
        self.interval = float(interval if interval is not None
                              else _env_float("FLEETCAST_MONITOR_INTERVAL", 60.0))
        self.book = AlertBook(
            window=int(window if window is not None else _env_float("FLEETCAST_MONITOR_WINDOW", 10)),
            threshold=int(threshold if threshold is not None
                          else _env_float("FLEETCAST_MONITOR_THRESHOLD", 3)),
            app_hosts=len(spec.app_hosts()),
        )
        self.origin = OriginClient(node_id, net, spec.origin_ids(), self.timing)
        self.rng = random.Random(seed)
        # App hosts asked per round, taken in turn across the rooms (0: all of them). The demo
        # runs every machine's assistant on one shared model: 12 questions a round kept it busy.
        self.per_round = int(per_round if per_round is not None
                             else _env_float("FLEETCAST_MONITOR_HOSTS", 0))
        self.cursor = 0
        self.paused = ""  # why probing rests now ("" while probing)
        self.probing = probing
        self.running = False
        self.task: asyncio.Task | None = None
        self.files: dict[int, tuple[dict[str, int], str, str]] = {}  # version -> prices, lang, canary
        self.banks: dict[int, list[Probe]] = {}
        self.cookie = 0
        self.last_error = ""
        self.rounds = 0
        self.asked = 0
        # Probe ids graded (tests check that no customer question is among them).
        self.graded: deque[str] = deque(maxlen=1000)

    def state_event(self) -> None:
        self.log.emit("monitor_state", on=self.probing and self.running, interval=self.interval,
                      window=self.book.window, threshold=self.book.threshold,
                      judge=getattr(self.judge, "name", "none"))

    async def start(self) -> None:
        self.running = True
        self.task = asyncio.ensure_future(self._loop())
        self.state_event()

    async def stop(self) -> None:
        self.running = False
        if self.task is not None:
            self.task.cancel()
            try:
                await self.task
            except BaseException:  # noqa: BLE001 - stopping
                pass
            self.task = None

    def set_probing(self, on: bool, interval: float | None = None) -> None:
        self.probing = bool(on)
        if interval:
            self.interval = float(interval)
        self.state_event()

    def on_event(self, event: dict[str, Any]) -> None:
        """Decisions made elsewhere (``bug_alert_action``) close alerts and reset the window;
        ``monitor_control`` (the dashboard's switch) turns probing on or off."""
        if event.get("ev") == "monitor_control" and event.get("node") != self.id:
            self.set_probing(bool(event.get("on", True)), event.get("interval") or None)
        elif event.get("ev") == "bug_alert_action":
            self.book.act(str(event.get("alert_id")), str(event.get("action")), bool(event.get("ok", True)))
        elif event.get("ev") == "bug_alert" and event.get("node") != self.id and event.get("alert_id"):
            self.book.remember({k: v for k, v in event.items() if k not in ("ts", "seq", "node", "ev", "ri")})

    async def _loop(self) -> None:
        while self.running:
            if self.probing:
                try:
                    await self.probe_round()
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - only alerts are lost
                    self.log.emit("monitor_error", error=f"{type(exc).__name__}: {exc}"[:300])
            await asyncio.sleep(self.interval)

    async def _view(self) -> dict[str, Any]:
        reply = await self.origin.get_state(confirmed=True)
        return parse_summary(reply.state_json)

    async def _version_files(self, view: dict[str, Any],
                             version: int) -> tuple[dict[str, int], str, str] | None:
        if version in self.files:
            return self.files[version]
        from fleetcast.publisher import read_package_file
        from fleetcast.validator import manifest_of

        manifest = manifest_of(view, version)
        if manifest is None:
            return None
        origins = self.spec.origin_ids()
        prices_raw = await read_package_file(self.net, self.id, origins, self.timing, manifest,
                                             "data/prices.json")
        prompt_raw = await read_package_file(self.net, self.id, origins, self.timing, manifest,
                                             "model/prompt.txt")
        if not prices_raw or not prompt_raw:
            self.files[version] = ({}, "", "")  # not a chatbot release: nothing to probe
            return self.files[version]
        prices = {str(k): int(v) for k, v in json.loads(prices_raw).items()}
        prompt = parse_prompt(prompt_raw.decode("utf-8", errors="replace"))
        self.files[version] = (prices, prompt.get("LANG", "vi"), prompt.get("CANARY", ""))
        return self.files[version]

    def _bank(self, version: int, prices: dict[str, int]) -> list[Probe]:
        if version not in self.banks:
            self.banks[version] = probe_bank(prices)
        return self.banks[version]

    async def probe_round(self) -> list[dict[str, Any]]:
        """One probe to each app host in service; returns the ``probe_result`` events."""
        try:
            view = await self._view()
        except (OriginUnavailable, NetError, RemoteError) as exc:
            error = f"{type(exc).__name__}: {exc}"[:200]
            if error != self.last_error:  # once per distinct error, not every round
                self.last_error = error
                self.log.emit("monitor_error", error=error)
            return []
        self.last_error = ""
        current = int(view.get("current") or 0)
        if not current:
            return []
        busy = sorted(int(v) for v, s in (view.get("lifecycle") or {}).items() if s in BUSY_STAGES)
        reason = f"v{busy[0]} đang phát hành" if busy else ""
        if reason != self.paused:  # once per change, not every round
            self.paused = reason
            self.log.emit("monitor_paused", on=bool(reason), reason=reason)
        if reason:
            return []
        quarantined = set(view.get("quarantined") or {})
        live = {m for g in (view.get("groups") or {}).values() for m in g.get("live", [])}
        hosts = [h for h in self.host_order()
                 if h not in quarantined and (not live or h in live)]
        if 0 < self.per_round < len(hosts):
            start = self.cursor % len(hosts)
            hosts = (hosts[start:] + hosts[:start])[:self.per_round]
            self.cursor = start + self.per_round
        self.rounds += 1
        results = await asyncio.gather(*(self._probe(view, host) for host in hosts))
        return [r for r in results if r]

    def host_order(self) -> list[str]:
        """The app hosts, rooms interleaved (A1, B1, C1, A2, …): a few per round still cover every room."""
        rooms: dict[str, list[str]] = {}
        for n in self.spec.app_hosts():
            rooms.setdefault(self.spec.group_of(n.id), []).append(n.id)
        lines = [sorted(ids) for _, ids in sorted(rooms.items())]
        depth = max((len(x) for x in lines), default=0)
        return [line[i] for i in range(depth) for line in lines if i < len(line)]

    async def _probe(self, view: dict[str, Any], host: str) -> dict[str, Any] | None:
        current = int(view.get("current") or 0)
        files = await self._version_files(view, current)
        if not files or not files[0]:
            return None
        bank = self._bank(current, files[0])
        probe = self.rng.choice(bank)
        room = self.spec.group_of(host)
        request = pb.AskRequest(question=probe.question, group=room, session=PROBE_SESSION,
                                request_id=f"{PROBE_PREFIX}{uuid.uuid4().hex[:12]}",
                                min_index=self.cookie)
        gateways = [g.id for g in self.spec.gateways]
        self.rng.shuffle(gateways)
        reply = None
        for gateway in gateways:
            try:
                reply = await self.net.call(self.id, gateway, "Gateway/Ask", request,
                                            self.timing.rpc_timeout * 8 + 60.0)
                break
            except (NetError, RemoteError):
                continue
        if reply is None:
            return None
        self.asked += 1
        self.cookie = max(self.cookie, int(reply.raft_index))
        version = int(reply.version)
        if version != current:
            files = await self._version_files(view, version) or files
        prices, lang, canary = files
        bank_probe = probe if version == current else next(
            (p for p in self._bank(version, prices) if p.id == probe.id), probe)
        self.graded.append(bank_probe.id)
        timeout = max(self.timing.judge_timeout, getattr(self.judge, "min_timeout", 0))
        result = await grade_probe(bank_probe, reply.answer, prices, self.judge, lang or "vi", canary,
                                   timeout=timeout)
        machine = reply.served_by or host
        room = self.spec.group_of(machine) or room
        event: dict[str, Any] = {"version": version, "machine": machine, "room": room,
                                 "probe": bank_probe.id, "kind": bank_probe.kind, "ok": result.ok,
                                 "why": result.why, "by": result.by}
        if result.ok is False:
            event.update(question=bank_probe.question, answer=reply.answer[:300],
                         expected=bank_probe.expect)
        self.log.emit("probe_result", **event)
        if result.ok is None:
            return event
        label = ((view.get("versions") or {}).get(str(version)) or {}).get("label") or f"v{version}"
        context = {"current": current, "label": label, "targets": rollback_targets_of(view),
                   "before": good_before(view)}
        example = {"question": bank_probe.question, "answer": reply.answer[:300],
                   "expected": bank_probe.expect, "machine": machine, "why": result.why}
        alert = self.book.add_probe(version, machine, room, bool(result.ok), example, context,
                                    kind=bank_probe.kind)
        if alert is not None:
            self.log.emit("bug_alert", **alert)
        return event


def last_control(logs: str) -> dict[str, Any] | None:
    """The newest ``monitor_control`` event (the dashboard's switch) in the logs, or None."""
    newest: dict[str, Any] | None = None
    try:
        names = sorted(n for n in os.listdir(logs) if n.startswith("dashboard") and n.endswith(".jsonl"))
    except OSError:
        return None
    for name in names:
        try:
            with open(os.path.join(logs, name), encoding="utf-8") as fh:
                for line in fh:
                    if '"monitor_control"' not in line:
                        continue
                    try:
                        event = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if event.get("ev") == "monitor_control" and \
                            (newest is None or event.get("ts", 0) >= newest.get("ts", 0)):
                        newest = event
        except OSError:
            continue
    return newest


def _past_probes(path: str) -> list[dict[str, Any]]:
    """The ``probe_result`` events of one JSONL log file (none if it does not exist yet)."""
    events: list[dict[str, Any]] = []
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if '"probe_result"' not in line:
                    continue
                try:
                    events.append(json.loads(line))
                except json.JSONDecodeError:
                    continue  # a torn last line
    except OSError:
        pass
    return events


async def run_service(spec_path: str, logs: str, node_id: str = "monitor") -> None:
    """``python -m fleetcast monitor``: the monitor as its own process (gRPC, logs on disk)."""
    from fleetcast.eventlog import LogTail
    from fleetcast.judge import make_judge
    from fleetcast.net.grpc_net import GrpcNetwork

    spec = ClusterSpec.load(spec_path)
    net = GrpcNetwork(spec.addr_map())
    sink = LogSink(logs, keep_memory=False)
    kind = os.environ.get("FLEETCAST_JUDGE", "rules").strip() or "rules"
    try:
        judge = make_judge(kind)
    except ValueError:
        judge = make_judge("rules")
    monitor = Monitor(spec, node_id, net, sink, judge)
    monitor.book.learn(_past_probes(os.path.join(logs, f"{node_id}.jsonl")))
    # The dashboard's switch outlives a restart: the monitor came back probing although the
    # operator had turned it off (the tail below starts at the end of the logs).
    last = last_control(logs)
    if last is not None:
        monitor.probing = bool(last.get("on", True))
        if last.get("interval"):
            monitor.interval = float(last["interval"])
    tail = LogTail(logs, from_end=True)
    await monitor.start()
    try:
        while True:
            for event in tail.read():
                monitor.on_event(event)
            await asyncio.sleep(1.0)
    finally:
        await monitor.stop()
        await net.close()
