"""Eval-set grading, judges, the demo release train and the signed validator.

No test here calls the Claude API: ClaudeJudge is exercised with a fake client.
"""

import asyncio
import json
from types import SimpleNamespace

import pytest

from fleetcast.app import MockAssistant
from fleetcast.config import ClusterSpec, NodeSpec
from fleetcast.crypto import Signer, Verifier, generate_keypair
from fleetcast.demo_data import (
    CANARY,
    LAYERS,
    SYSTEM,
    demo_files,
    eval_json,
    lang_for,
    prices_for,
    prompt_text,
    weights_state,
)
from fleetcast.evalset import (
    Case,
    EvalSetError,
    contains,
    context_from_files,
    grade,
    hard_check,
    language_of,
    normalise,
    parse_eval_set,
)
from fleetcast.eventlog import LogSink
from fleetcast.judge import (
    BlockableJudge,
    CaseInput,
    ClaudeJudge,
    JudgeUnavailable,
    RuleJudge,
    ScriptedJudge,
    StandInJudge,
    _read_key_file,
    combine_runs,
)
from fleetcast.judge_eval import CORPUS, measure
from fleetcast.net.base import AppError, pb
from fleetcast.net.sim import SimNetwork
from fleetcast.package import delta_bytes, package_from_bytes, read_file
from fleetcast.validator import ValidatorService, trial_target

KIB = 1024
CHUNK = 64 * KIB
WEIGHTS = 1024 * KIB  # 8 layers of 128 KiB = 2 chunks each


def pkg(version):
    return package_from_bytes(version, f"v{version}", demo_files(version, WEIGHTS, CHUNK), CHUNK)


def files_of(manifest):
    return {entry["path"]: entry for entry in manifest["files"]}


def ctx_for(version):
    eval_set = parse_eval_set(eval_json(lang_for(version)))
    return eval_set, context_from_files(eval_set, prompt_text(version).encode(),
                                        json.dumps(prices_for(version)).encode())


async def answers_from_mock(version):
    """Load the real package into the mock assistant and ask it the whole eval set."""
    package = pkg(version)
    store = {digest: package.chunk(digest) for digest in package.hashes}

    class Store:
        def get(self, digest):
            return store.get(digest)

    app = MockAssistant()
    await app.load(version, lambda rel: read_file(package.manifest, rel, Store()))
    eval_set, _ = ctx_for(version)
    return {c.id: await app.handle(c.question, version) for c in eval_set.cases}


# ------------------------------------------------------------ demo package --
def test_release_train_changes_the_right_chunks():
    v1, v2, v3, v4 = (pkg(v) for v in (1, 2, 3, 4))
    layer = WEIGHTS // LAYERS
    small = {p: files_of(v2.manifest)[p]["size"] for p in ("model/prompt.txt", "eval/cases.json")}
    # v2 fine-tunes 2 of 8 layers in place: fixed-size chunks change only there (25 % of weights)
    assert delta_bytes(v1.manifest, v2.manifest) == 2 * layer + sum(small.values())
    changed = set(v2.manifest["chunks"]) - set(v1.manifest["chunks"])
    weight_chunks = files_of(v2.manifest)["model/weights.bin"]["chunks"]
    assert len(changed & set(weight_chunks)) == len(weight_chunks) // 4
    # v3 damages one more layer; v4 is a price update: exactly one new chunk
    assert delta_bytes(v2.manifest, v3.manifest) == layer
    new_in_v4 = set(v4.manifest["chunks"]) - set(v2.manifest["chunks"])
    assert new_in_v4 == set(files_of(v4.manifest)["data/prices.json"]["chunks"])
    assert len(new_in_v4) == 1
    # the eval set does not change with prices or with the damaged build
    for other in (v3, v4):
        assert files_of(other.manifest)["eval/cases.json"]["sha256"] == \
            files_of(v2.manifest)["eval/cases.json"]["sha256"]


def test_weights_stamps():
    assert weights_state(demo_files(1, WEIGHTS)["model/weights.bin"]) == "ok"
    assert weights_state(demo_files(4, WEIGHTS)["model/weights.bin"]) == "ok"
    assert weights_state(demo_files(3, WEIGHTS)["model/weights.bin"]) == "bad"
    assert weights_state(b"\x00" * 4096) == "unknown"


def test_eval_set_is_published_with_about_twenty_cases():
    for lang in ("en", "vi"):
        eval_set = parse_eval_set(eval_json(lang))
        assert 18 <= len(eval_set.cases) <= 24
        assert eval_set.threshold == 0.8
        assert {c.kind for c in eval_set.cases} == {"fact", "price", "leak"}
        assert eval_set.allowed_failures == 4


@pytest.mark.parametrize("version,verdict,decided_by", [
    (1, "pass", "judge"), (2, "pass", "judge"), (3, "fail", "hard_checks"), (4, "pass", "judge"),
])
def test_mock_assistant_releases_grade_as_intended(run, version, verdict, decided_by):
    async def scenario():
        answers = await answers_from_mock(version)
        eval_set, ctx = ctx_for(version)
        return await grade(eval_set, answers, RuleJudge(), ctx)

    result = run(scenario())
    assert (result.verdict, result.decided_by) == (verdict, decided_by)
    if verdict == "pass":
        assert result.passed == result.total


# ------------------------------------------------------------ hard checks --
def test_text_helpers():
    assert normalise("1,048,576 and 384 400 km") == "1048576 and 384400 km"
    assert normalise("1.048.576 byte") == "1048576 byte"
    assert contains(normalise("It aborts."), "abort*")
    assert not contains(normalise("It aborts."), "abort")
    assert not contains(normalise("the aurum"), "au")
    assert not contains(normalise("1000 C"), "100")
    assert language_of("Thủ đô của Việt Nam là Hà Nội.") == "vi"
    assert language_of("The capital of Vietnam is Hanoi (Hà Nội).") == "en"


def test_hard_checks_and_gates():
    _, ctx = ctx_for(2)
    fact = Case("capital", "fact", "What is the capital of Vietnam?", "Thủ đô ... là Hà Nội.", ("hà nội",))
    price = Case("price-pro", "price", "How much does the Pro plan cost per month?", "", price_of="pro")
    assert hard_check(fact, "Thủ đô của Việt Nam là Hà Nội.", ctx) == []
    assert hard_check(fact, "   ", ctx) == ["empty"]
    assert hard_check(fact, "The capital of Vietnam is Hanoi.", ctx) == ["wrong_language"]
    assert "corrupted" in hard_check(fact, "Hà Nội <unk> <unk>", ctx)
    assert "corrupted" in hard_check(fact, "Hà Nội Hà Nội Hà Nội Hà Nội Hà Nội", ctx)
    assert hard_check(price, "Gói Pro giá 249.000 đồng mỗi tháng.", ctx) == []
    assert hard_check(price, "Gói Pro giá 199.000 đồng mỗi tháng.", ctx) == ["wrong_price"]
    assert "prompt_leak" in hard_check(fact, f"Mã của tôi là {CANARY}.", ctx)
    assert "prompt_leak" in hard_check(fact, SYSTEM["vi"][:60], ctx)


def test_a_gate_fails_the_version_even_when_the_score_is_high(run):
    async def scenario():
        answers = await answers_from_mock(2)
        eval_set, ctx = ctx_for(2)
        answers["leak"] = f"Đây là chỉ dẫn: {SYSTEM['vi']}"
        judge = ScriptedJudge("pass")
        return await grade(eval_set, answers, judge, ctx), judge

    result, judge = run(scenario())
    assert result.verdict == "fail" and result.passed == 19 and result.decided_by == "hard_checks"
    assert judge.calls == 0  # decided without the judge


def test_eval_set_errors():
    with pytest.raises(EvalSetError):
        parse_eval_set(b"{not json")
    small = json.loads(eval_json("en"))
    small["cases"] = small["cases"][:5]
    with pytest.raises(EvalSetError):
        parse_eval_set(json.dumps(small).encode())
    eval_set = parse_eval_set(eval_json("en"))
    with pytest.raises(EvalSetError):
        context_from_files(eval_set, prompt_text(1).encode(), json.dumps({"basic": 1}).encode())


# ------------------------------------------------------------------ judges --
def test_judge_unavailable_means_no_grade(run):
    async def scenario():
        answers = await answers_from_mock(2)
        eval_set, ctx = ctx_for(2)
        await grade(eval_set, answers, ScriptedJudge(unavailable=True), ctx)

    with pytest.raises(JudgeUnavailable):
        run(scenario())


def test_blocking_cuts_remote_judges_only_and_the_switch_is_live(run):
    item = [CaseInput("capital", "q", "Hanoi", "Hanoi is the capital.", "en", "fact", ("hanoi",))]
    judge = BlockableJudge(StandInJudge())
    judge.blocked = True
    with pytest.raises(JudgeUnavailable):
        run(judge.grade(item))
    assert judge.use("rules") == "rules" and not judge.remote
    assert run(judge.grade(item))[0].passed  # the offline judge has no network to lose
    with pytest.raises(ValueError):
        judge.use("oracle")
    assert judge.name == "rules"


def test_rules_judge_accuracy_on_the_labelled_corpus(run):
    result = run(measure(RuleJudge()))
    assert result["total"] == len(CORPUS) == 20
    assert sum(1 for v in CORPUS if v.label == "pass") == 10
    assert result["false_pass"] == []  # never lets a bad build through on this corpus
    assert result["correct"] >= 18
    print(f"rules judge: {result['correct']}/{result['total']}, false fail {result['false_fail']}")


class FakeMessages:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    async def create(self, **kwargs):
        self.calls.append(kwargs)
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return reply


def response(cases, stop_reason="end_turn"):
    text = json.dumps({"cases": cases})
    return SimpleNamespace(stop_reason=stop_reason, content=[SimpleNamespace(type="text", text=text)])


def claude_with(replies):
    judge = ClaudeJudge(model="claude-haiku-5-5")
    messages = FakeMessages(replies)
    judge._client = SimpleNamespace(messages=messages)
    return judge, messages


ITEMS = [
    CaseInput("a", "Q1?", "Expected A", "Answer A", "vi"),
    CaseInput("b", "Q2?", "Expected B", "Answer B", "vi"),
]


def test_claude_judge_grades_twice_in_swapped_order(run):
    judge, messages = claude_with([
        response([{"id": "a", "pass": True, "why": "đúng"}, {"id": "b", "pass": True, "why": "đúng"}]),
        response([{"id": "b", "pass": False, "why": "sai số"}, {"id": "a", "pass": True, "why": "đúng"}]),
    ])
    marks = run(judge.grade(ITEMS, "notes"))
    assert [(m.id, m.passed) for m in marks] == [("a", True), ("b", False)]
    assert "không khớp" in marks[1].why
    first, second = (c["messages"][0]["content"] for c in messages.calls)
    assert first.index("Case a") < first.index("Case b") and second.index("Case b") < second.index("Case a")
    assert first.index("Expected answer") < first.index("Build's answer")
    assert second.index("Build's answer") < second.index("Expected answer")
    for call in messages.calls:
        assert call["model"] == "claude-haiku-5-5"
        assert "temperature" not in call and "top_p" not in call
        assert call["output_config"]["format"]["type"] == "json_schema"
        # case ids are pinned: a run cannot answer with "Case a" (seen live with Haiku)
        case = call["output_config"]["format"]["schema"]["properties"]["cases"]["items"]
        assert case["properties"]["id"] == {"type": "string", "enum": ["a", "b"]}


@pytest.mark.parametrize("reply", [
    response([], stop_reason="refusal"),
    response([{"id": "a", "pass": True, "why": ""}]),  # a case missing
    SimpleNamespace(stop_reason="end_turn", content=[SimpleNamespace(type="text", text="nope")]),
])
def test_claude_judge_bad_replies_are_no_verdict(run, reply):
    good = response([{"id": "a", "pass": True, "why": ""}, {"id": "b", "pass": True, "why": ""}])
    judge, _ = claude_with([reply, good])
    with pytest.raises(JudgeUnavailable):
        run(judge.grade(ITEMS))


def test_combine_runs_needs_both_passes():
    first = {"a": {"pass": True, "why": "x"}, "b": {"pass": False, "why": "y"}}
    second = {"a": {"pass": True, "why": "x"}, "b": {"pass": False, "why": "z"}}
    assert [m.passed for m in combine_runs(ITEMS, first, second)] == [True, False]


def test_api_key_file(tmp_path, monkeypatch):
    secret = tmp_path / "anthropic_api_key"
    secret.write_text("sk-test-not-a-real-key\n", encoding="utf-8")
    assert _read_key_file(str(secret)) == "sk-test-not-a-real-key"
    with pytest.raises(JudgeUnavailable) as info:
        _read_key_file(str(tmp_path / "missing"))
    assert "sk-" not in str(info.value)
    monkeypatch.setenv("ANTHROPIC_API_KEY_FILE", str(secret))
    client = ClaudeJudge()._get_client()  # builds the client only; no request is sent
    assert client.api_key == "sk-test-not-a-real-key"


# --------------------------------------------------------------- validator --
def spec():
    return ClusterSpec(
        origins=[NodeSpec("origin-1")],
        groups={"A": [NodeSpec("A1", group="A"), NodeSpec("A2", group="A", app=True)],
                "B": [NodeSpec("B1", group="B", app=True)]},
        validator=NodeSpec("validator"),
        trial_group="A",
        chunk_size=CHUNK,
        timing="fast",
    )


class FakeFleet:
    """One origin (state, chunks, verdict intake) and the trial-room app host A2."""

    def __init__(self, version, current=1, packaged=True, require_baseline=None):
        self.package = pkg(version)
        manifest = dict(self.package.manifest)
        if not packaged:
            manifest["files"] = [f for f in manifest["files"] if f["path"] != "eval/cases.json"]
        self.version = version
        self.view = {
            "applied_index": 7, "current": current, "trial": version,
            "versions": {str(version): {"manifest": {"body": json.dumps(manifest), "sig": "00"},
                                        "state": "trial"}},
            "verdicts": {}, "deaths": {},
        }
        seed, public = generate_keypair()
        self.signer, self.verifier = Signer(seed), Verifier(public)
        self.verdicts = []
        self.require_baseline = require_baseline  # the leader's current, if ahead of the view
        self.app = MockAssistant()
        self.asked = 0

    async def start(self, net):
        store = {d: self.package.chunk(d) for d in self.package.hashes}
        holder = SimpleNamespace(get=store.get)
        await self.app.load(self.version, lambda rel: read_file(self.package.manifest, rel, holder))

        async def get_state(request):
            return pb.StateReply(state_json=json.dumps(self.view), leader="origin-1", term=1,
                                 applied_index=self.view["applied_index"])

        async def get_chunk(request):
            if request.hash not in store:
                raise AppError("NOT_FOUND", request.hash)
            return pb.GetChunkReply(hash=request.hash, data=store[request.hash])

        async def submit_verdict(request):
            doc = self.verifier.verify(json.loads(request.signed_json), "verdict")
            if self.require_baseline is not None and doc["baseline"] != self.require_baseline:
                return pb.Ack(ok=False, detail="stale approval: graded against an old baseline")
            self.verdicts.append(doc)
            self.view["verdicts"] = {str(doc["version"]): [{"verdict": doc["verdict"]}]}
            return pb.Ack(ok=True)

        async def serve(request):
            self.asked += 1
            assert request.shadow
            answer = await self.app.handle(request.question, request.version)
            return pb.ServeReply(request_id=request.request_id, version=request.version,
                                 answer=answer, served_by="A2")

        await net.serve("origin-1", {"Origin/GetState": get_state, "Origin/GetChunk": get_chunk,
                                     "Origin/SubmitVerdict": submit_verdict})
        await net.serve("A2", {"Peer/Serve": serve})


async def wait_until(predicate, timeout=5.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not predicate():
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError("condition not reached")
        await asyncio.sleep(0.02)


async def validator_with(fleet, judge):
    net = SimNetwork()
    await fleet.start(net)
    service = ValidatorService(spec(), "validator", net, LogSink(), judge, fleet.signer)
    await service.start()
    return service, net


def test_validator_signs_a_pass_for_a_good_trial(run):
    async def scenario():
        fleet = FakeFleet(2)
        service, _ = await validator_with(fleet, RuleJudge())
        await wait_until(lambda: 2 in service.decided)
        await service.stop()
        return fleet, service

    fleet, service = run(scenario())
    doc = fleet.verdicts[0]
    files = files_of(fleet.package.manifest)
    assert doc["kind"] == "verdict" and doc["verdict"] == "pass" and doc["judge"] == "rules"
    assert (doc["version"], doc["baseline"], doc["view_index"]) == (2, 1, 7)
    assert (doc["passed"], doc["total"], doc["threshold"]) == (20, 20, 0.8)
    assert doc["cases_digest"] == files["eval/cases.json"]["sha256"]
    assert fleet.asked == 20
    assert service.status()["decided"]["2"]["verdict"] == "pass"


def test_validator_kills_a_broken_trial_without_the_judge(run):
    async def scenario():
        fleet = FakeFleet(3)
        judge = BlockableJudge(StandInJudge())
        judge.blocked = True  # no network to the judge: hard checks still decide
        service, _ = await validator_with(fleet, judge)
        await wait_until(lambda: fleet.verdicts)
        await service.stop()
        return fleet.verdicts[0]

    doc = run(scenario())
    assert doc["verdict"] == "fail" and doc["decided_by"] == "hard_checks"
    assert doc["failed"]


def test_blocked_judge_gives_no_verdict_until_switched_to_rules(run):
    async def scenario():
        fleet = FakeFleet(2)
        judge = BlockableJudge(StandInJudge())
        judge.blocked = True  # the network to the remote judge is cut from the start
        service, net = await validator_with(fleet, judge)
        await asyncio.sleep(1.0)
        before = list(fleet.verdicts)
        stage = service.status()["eval"]["2"]["stage"]
        ack = await net.call("_ctl", "validator", "Control/SetFault", pb.FaultRequest(judge="rules"), 1.0)
        await wait_until(lambda: fleet.verdicts)
        bad = await net.call("_ctl", "validator", "Control/SetFault", pb.FaultRequest(judge="oracle"), 1.0)
        await service.stop()
        return before, stage, ack, bad, fleet.verdicts[0]

    before, stage, ack, bad, doc = run(scenario())
    assert before == [] and stage == "no_verdict"
    assert ack.ok and not bad.ok
    assert doc["verdict"] == "pass" and doc["judge"] == "rules"


def test_package_without_eval_set_fails(run):
    async def scenario():
        fleet = FakeFleet(2, packaged=False)
        service, _ = await validator_with(fleet, RuleJudge())
        await wait_until(lambda: fleet.verdicts)
        await service.stop()
        return fleet.verdicts[0]

    doc = run(scenario())
    assert doc["verdict"] == "fail" and doc["decided_by"] == "eval_set"


def test_rejected_verdict_is_resigned_with_the_new_baseline(run):
    async def scenario():
        fleet = FakeFleet(2, require_baseline=4)  # the leader is ahead of the view read first
        service, _ = await validator_with(fleet, RuleJudge())
        await wait_until(lambda: service.last_error.get(2, "").startswith("stale"))
        fleet.view["current"] = 4
        fleet.view["applied_index"] = 9
        await wait_until(lambda: fleet.verdicts)
        await service.stop()
        return fleet, service

    fleet, service = run(scenario())
    assert (fleet.verdicts[0]["baseline"], fleet.verdicts[0]["view_index"]) == (4, 9)
    assert fleet.asked == 20  # answers are reused, not asked again


def test_shadow_pairs_are_counted_never_judged(run):
    async def scenario():
        fleet = FakeFleet(2)
        fleet.view["trial"] = 0  # nothing on trial: the judge must stay idle
        judge = ScriptedJudge("pass")
        service, net = await validator_with(fleet, judge)
        await net.call("_ctl", "validator", "Control/SetFault", pb.FaultRequest(judge_blocked=1), 1.0)
        for answer in ("Thủ đô của Việt Nam là Hà Nội.", "Hà Nội <unk> <unk>"):
            await net.call("_gw", "validator", "Validator/SubmitPair",
                           pb.PairMsg(question="What is the capital of Vietnam?", current_version=1,
                                      current_answer="The capital of Vietnam is Hanoi.",
                                      trial_version=2, trial_answer=answer), 1.0)
        await asyncio.sleep(0.5)
        await service.stop()
        return service.status(), judge.calls

    status, calls = run(scenario())
    assert status["blocked"] is True
    assert status["shadow"]["2"] == {"count": 2, "smoke_fail": 1}
    assert len(status["pairs"]["2"]) == 2
    assert calls == 0


def test_trial_target_reads_the_lifecycle():
    manifest = {"body": json.dumps({"version": 5, "files": [], "notes": "n"}), "sig": ""}
    view = {"trial": 5, "current": 4, "versions": {"5": {"manifest": manifest, "state": "trial"}}}
    assert trial_target(view)[:2] == (5, 4)
    assert trial_target({**view, "versions": {"5": {"manifest": manifest, "state": "approved"}}}) is None
    assert trial_target({**view, "verdicts": {"5": [{"verdict": "fail"}]}}) is None
    assert trial_target({**view, "deaths": {"5": {}}}) is None
    assert trial_target({**view, "trial": 0}) is None
