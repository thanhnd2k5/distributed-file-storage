"""Post-release watch (fleetcast/monitor.py) on a simulated fleet running the Mây Ngàn assistant.

* the probe bank: 100+ generated questions with answers, comparison and plan-switch ones among
  them, none of them in the package's own eval set;
* a "lọt lưới" release passes the eval set, then the probes catch it: a rollback suggestion; a
  person's rollback (rollback key) runs once, the current version only increases, invariants pass;
* a good version probed for 5 simulated minutes: no alert;
* one machine with a damaged prompt: a quarantine suggestion for exactly that machine;
* no customer question reaches a judge (validator or monitor);
* customer "Báo sai": below the threshold nothing, distinct sessions at the threshold one alert,
  one session clicking many times counts once; a staff report alerts at once.
"""

import asyncio
import json
import time

import pytest

from fleetcast import chatbot
from fleetcast.checker import check
from fleetcast.cluster import SimCluster
from fleetcast.config import demo_spec
from fleetcast.evalset import parse_prompt
from fleetcast.judge import Judge, RuleJudge
from fleetcast.monitor import AlertBook, Monitor, Probe, alert_text, grade_probe, probe_bank, staff_alert
from fleetcast.package import package_from_bytes
from fleetcast.publisher import signed_quarantine, signed_rollback
from fleetcast.state import rollback_targets_of
from fleetcast.telebot import keyboard


class RecordingJudge(Judge):
    """The rules judge, remembering every question it was shown."""

    name = "rules"

    def __init__(self):
        self.inner = RuleJudge()
        self.questions: list[str] = []

    async def grade(self, items, notes=""):
        self.questions += [item.question for item in items]
        return await self.inner.grade(items, notes)


def _spec():
    return demo_spec(timing="fast", chunk_size=64 * 1024)


class Fleet:
    """A SimCluster and the Mây Ngàn releases built like the console's "bản dựng sẵn"."""

    def __init__(self, judge=None):
        self.cluster = SimCluster(_spec(), judge=judge)
        self.files: dict[int, dict[str, bytes]] = {}

    async def start(self):
        await self.cluster.start()
        await self.cluster.wait_leader()
        await self.cluster.wait_groups()
        return self

    def build(self, variant: str, version: int) -> dict[str, bytes]:
        before = self.files.get(version - 1)
        state = chatbot.state_from_files(before["model/prompt.txt"], before["data/prices.json"],
                                         before["model/layers.json"]) if before else \
            chatbot.state_from_files(None, None, None)
        files, _, _ = chatbot.build_release(variant, version, state, 64 * 1024,
                                            self.cluster.spec.chunk_size, "full")
        self.files[version] = files
        return files

    async def release(self, variant: str, version: int, approve: bool = False, timeout: float = 60):
        files = self.build(variant, version)
        package = package_from_bytes(version, f"v{version}", files, self.cluster.spec.chunk_size)
        await self.cluster.publish(package, approve=approve)
        await self.cluster.wait_for(lambda: self.cluster.state().lifecycle(version) in ("current", "dead"),
                                    timeout, f"v{version} decided")
        assert self.cluster.state().lifecycle(version) == "current", self.cluster.state().deaths
        await self.cluster.wait_active(version, timeout=timeout)
        await self.cluster.wait_gateways(version)

    def monitor(self, judge=None, **kw) -> Monitor:
        kw.setdefault("seed", 7)
        return Monitor(self.cluster.spec, "_monitor", self.cluster.net, self.cluster.sink,
                       judge or RuleJudge(), interval=1.0, probing=False, **kw)


async def _rounds_until_alert(monitor: Monitor, rounds: int = 40) -> dict | None:
    before = len(monitor.book.alerts)
    for _ in range(rounds):
        await monitor.probe_round()
        if len(monitor.book.alerts) > before:
            return list(monitor.book.alerts.values())[-1]
    return None


def test_probe_bank_is_large_answered_and_apart_from_the_eval_set():
    bank = probe_bank(dict(chatbot.START_PRICES))
    assert len(bank) >= 100 and len({p.id for p in bank}) == len(bank)
    assert all(p.expect for p in bank)
    kinds = {p.kind for p in bank}
    assert {"price", "speed", "contact", "compare", "switch"} <= kinds
    with_max = {p.question for p in probe_bank({**chatbot.START_PRICES, "max": chatbot.MAX_PRICE})}
    for profile in chatbot.PROFILES:
        files, _, _ = chatbot.build_release("good", 1, chatbot.state_from_files(None, None, None), 1024,
                                            65536, profile)
        assert not _eval_questions(files) & with_max  # the bank is not the package's eval set
        assert not any("probe" in path or "monitor" in path for path in files)  # nor in the package
    # the expected answers follow the version's own price table
    bank2 = probe_bank({**chatbot.START_PRICES, "pro": 180_000})
    pro = next(p for p in bank2 if p.id == "price-pro-0")
    assert "180.000" in pro.expect and "180000" in pro.must
    with pytest.raises(TypeError):  # only probes are ever graded
        asyncio.run(grade_probe("Gói Pro giá bao nhiêu?", "200.000", {}, None))  # type: ignore[arg-type]


def test_leaky_release_passes_its_eval_set_then_probes_suggest_a_rollback(run):
    """The leaky release passes the validator, the monitor raises a rollback alert, a person's
    rollback (rollback key, pressed twice) makes one new version with the good files."""

    async def scenario():
        fleet = await Fleet().start()
        cluster = fleet.cluster
        try:
            await fleet.release("good", 1, approve=True)
            await fleet.release("price", 2)  # graded by the validator
            await fleet.release("leaky", 3, timeout=90)  # passes the package's eval set
            decided = cluster.validator.status()["decided"]["3"]
            assert decided["verdict"] == "pass", decided
            monitor = fleet.monitor()
            alert = await _rounds_until_alert(monitor)
            assert alert is not None and alert["suggest"] == "rollback" and alert["version"] == 3
            assert alert["target"] == 2 and len(alert["rooms"]) >= 2 and alert["wrong"] >= 3
            assert 1 <= len(alert["examples"]) <= 3
            assert all(ex["question"] and ex["answer"] and ex["expected"] for ex in alert["examples"])
            text = alert_text(alert)
            assert "Quay lui" in text or "quay lui" in text
            wrong = [e for e in cluster.events() if e["ev"] == "probe_result" and e.get("ok") is False]
            assert {e["kind"] for e in wrong} <= {"compare", "switch"}  # only what the eval set lacks
            # probes are not customers: the gateway logs them apart
            assert not any(e["ev"] == "user_reply" and str(e.get("request_id", "")).startswith("probe-")
                           for e in cluster.events())
            assert any(e["ev"] == "probe_reply" for e in cluster.events())

            # a person decides: two presses (Telegram twice, or Telegram and the screen) -> one rollback
            client = cluster._client()
            view = cluster.state().summary()
            assert rollback_targets_of(view) == [2, 1]
            first = await signed_rollback(client, cluster.rollback_signer, 3, 2, alert["alert_id"],
                                          by=111, name="Người trực", expires=alert["expires"])
            second = await signed_rollback(client, cluster.rollback_signer, 3, 2, alert["alert_id"],
                                           by=222, name="Người khác", expires=alert["expires"])
            assert first["version"] == 4 and second.get("duplicate") and second["version"] == 4
            entry = cluster.state().versions[4]
            assert entry["rollback"]["by"] == 111 and entry["rollback"]["alert_id"] == alert["alert_id"]
            await cluster.wait_active(4, timeout=60)
            await cluster.wait_gateways(4)
            reply = await cluster.ask("Gói Pro đắt hơn gói Basic bao nhiêu mỗi tháng?", session="k")
            assert reply.version == 4 and "35.000" in reply.answer and "185.000" not in reply.answer
            state = cluster.state()
            assert state.history == [1, 2, 3, 4] and state.current == 4 and state.latest_version() == 4
            # an expired button never reaches Raft
            stale = await _submit_error(signed_rollback(client, cluster.rollback_signer, 4, 2, "al-old",
                                                        expires=int(time.time() * 1000) - 1))
            assert "expired" in stale
            # nor may the bot's key go back to the version people just left
            again = await _submit_error(signed_rollback(client, cluster.rollback_signer, 4, 3, "al-x"))
            assert "last 3" in again
            await asyncio.sleep(1.0)
            await cluster.snapshot_all()
            report = check(cluster.events(), cluster.spec.trial_group)
            assert report.ok(), report.text()
        finally:
            await cluster.stop()

    run(scenario(), timeout=300)


async def _submit_error(coro) -> str:
    try:
        await coro
    except Exception as exc:  # noqa: BLE001 - the leader's refusal
        return str(exc)
    raise AssertionError("the leader accepted it")


def test_good_version_for_five_simulated_minutes_raises_no_alert(run):
    async def scenario():
        judge = RecordingJudge()
        fleet = await Fleet(judge=judge).start()
        cluster = fleet.cluster
        try:
            await fleet.release("good", 1, approve=True)
            await fleet.release("good", 2)
            monitor = fleet.monitor(judge)
            customer = "Nhà tôi ở hẻm 42 Lê Lợi, gói Pro có lắp được không?"
            # 5 minutes at the demo pace (10 s a round): 30 rounds, one probe to each app host
            for i in range(30):
                await monitor.probe_round()
                if i % 5 == 0:  # customers keep asking meanwhile
                    await cluster.ask(customer, session=f"c{i}")
            results = [e for e in cluster.events() if e["ev"] == "probe_result"]
            assert len(results) == 90 and all(e["ok"] for e in results)
            assert monitor.book.alerts == {}
            # no customer question ever reaches a judge: neither the validator's nor the monitor's
            assert customer not in judge.questions
            bank = {p.question for p in probe_bank(dict(chatbot.START_PRICES))}
            monitor_questions = [q for q in judge.questions if q in bank]
            assert len(monitor_questions) == 90
            assert set(judge.questions) <= bank | _eval_questions(fleet.files[2])
            ids = {p.id for p in probe_bank(dict(chatbot.START_PRICES))}
            assert len(monitor.graded) == 90 and set(monitor.graded) <= ids
            user_replies = [e for e in cluster.events() if e["ev"] == "user_reply"]
            assert len(user_replies) == 6  # the probes are not counted as customers
        finally:
            await cluster.stop()

    run(scenario(), timeout=240)


def _eval_questions(files: dict[str, bytes]) -> set[str]:
    return {case["q"] for case in json.loads(files["eval/cases.json"])["cases"]}


def test_one_damaged_machine_gets_a_quarantine_suggestion_for_exactly_it(run):
    async def scenario():
        fleet = await Fleet().start()
        cluster = fleet.cluster
        try:
            await fleet.release("good", 1, approve=True)
            await fleet.release("price", 2)
            victim = "B4"
            assert 2 in cluster.peers[victim].app.damage_prompt(True)
            monitor = fleet.monitor()
            alert = await _rounds_until_alert(monitor)
            assert alert is not None and alert["suggest"] == "quarantine", alert
            assert alert["machine"] == victim and alert["machines"] == [victim] and alert["rooms"] == ["B"]
            assert "cách ly máy B4" in alert_text(alert)
            buttons = [b["text"] for b in keyboard(alert)["inline_keyboard"][0]]
            assert buttons == ["Cách ly máy B4", "Bỏ qua"]
            # the bot's key takes that one machine out of service; the gateways stop sending to it
            client = cluster._client()
            result = await signed_quarantine(client, cluster.rollback_signer, victim,
                                             f"{alert['alert_id']}:q", by=111, alert_id=alert["alert_id"],
                                             expires=alert["expires"])
            assert result["node"] == victim and result["signed_by"] == "rollback"
            refused = await _submit_error(signed_quarantine(client, cluster.rollback_signer, "C4", "q-2"))
            assert "already holds" in refused
            await cluster.wait_for(lambda: all(victim in g.quarantined for g in cluster.gateways.values()),
                                   10, "gateways learn the quarantine")
            served = {(await cluster.ask("Gói Pro giá bao nhiêu một tháng?", session=f"s{i}")).served_by
                      for i in range(9)}
            assert victim not in served
        finally:
            await cluster.stop()

    run(scenario(), timeout=240)


def test_customer_reports_need_distinct_sessions_staff_reports_alert_at_once():
    now = [1000.0]
    book = AlertBook(report_threshold=3, report_window=300, clock=lambda: now[0])
    ctx = {"current": 5, "label": "v5", "targets": [4, 3]}

    def report(session, version=5):
        return book.add_report({"source": "customer", "session": session, "version": version,
                                "question": "Đổi từ Basic sang Pro thêm bao nhiêu?", "answer": "50.000"}, ctx)

    assert report("s1") is None and report("s2") is None
    for _ in range(10):  # one session clicking many times counts once
        assert report("s2") is None
    assert book.sessions(5) == 2
    now[0] += 400  # older than 5 minutes: forgotten
    assert report("s3") is None and book.sessions(5) == 1
    assert report("s4") is None
    alert = report("s5")
    assert alert is not None and alert["source"] == "customer" and alert["reports"] == 3
    assert alert["suggest"] == "rollback" and alert["target"] == 4
    assert report("s6") is None and report("s7") is None  # exactly one alert while it is open
    assert len(book.alerts) == 1
    # a report about an older version (not current) pages nobody
    other = AlertBook(report_threshold=1, clock=lambda: now[0])
    assert other.add_report({"source": "customer", "session": "x", "version": 4}, ctx) is None
    # staff: at once, no threshold
    view = {"current": 5, "history": [3, 4, 5], "versions": {"3": {}, "4": {}, "5": {}}}
    staff = staff_alert(AlertBook(), view, 5, "báo sai giá khi đổi gói", "CSKH")
    assert staff["source"] == "staff" and staff["target"] == 4 and staff["note"] == "báo sai giá khi đổi gói"
    # a decision closes the alert and resets the count
    book.act(alert["alert_id"], "ignore")
    assert book.open_alert(5, "customer") is None


def test_monitor_failure_only_loses_alerts():
    class Broken(Judge):
        name = "broken"

        async def grade(self, items, notes=""):
            raise RuntimeError("judge down")

    probe = Probe("speed-pro-0", "speed", "Gói Pro có tốc độ bao nhiêu?", "300 Mbps", ("300",), ("pro",))
    prices = dict(chatbot.START_PRICES)
    result = asyncio.run(grade_probe(probe, "Gói Pro có tốc độ 300 Mbps.", prices, Broken()))
    assert result.ok is None and result.by == "none"  # no verdict: not counted, no alert
    wrong = asyncio.run(grade_probe(probe, "Gói Pro giá 999.000 đồng.", dict(chatbot.START_PRICES), Broken()))
    assert wrong.ok is False and wrong.by == "hard_checks"
    prompt = parse_prompt(chatbot.prompt_text("gon"))
    assert prompt["COMPANY"] == "Mây Ngàn"
