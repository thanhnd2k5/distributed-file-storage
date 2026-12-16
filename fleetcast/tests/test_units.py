"""Pure logic: chunk naming, deltas, signatures, storage, selection, state machine."""

import random

import pytest

from fleetcast.blobstore import DiskBlobStore, HashMismatch, MemoryBlobStore
from fleetcast.crypto import SignatureError, Signer, Verifier, generate_keypair
from fleetcast.demo_data import demo_files
from fleetcast.package import assemble, delta_bytes, package_from_bytes, package_from_dir
from fleetcast.raft import CommandRejected
from fleetcast.selection import BanditSelector, SourceInfo
from fleetcast.state import FleetState
from fleetcast.util import sha256_hex


def test_chunks_are_named_by_hash_and_shared_between_versions():
    v1 = package_from_bytes(1, "v1", demo_files(1, 1_000_000), chunk_size=64 * 1024)
    v2 = package_from_bytes(2, "v2", demo_files(2, 1_000_000), chunk_size=64 * 1024)
    v4 = package_from_bytes(4, "v4", demo_files(4, 1_000_000), chunk_size=64 * 1024)
    for digest in v1.hashes:
        assert sha256_hex(v1.chunk(digest)) == digest
    # v2 retrains a layer: part of the weights changes, so P2P has real work to do
    def weights(pkg):
        return next(f for f in pkg.manifest["files"] if f["path"] == "model/weights.bin")

    w1, w2 = set(weights(v1)["chunks"]), set(weights(v2)["chunks"])
    assert 0.1 < len(w2 - w1) / len(w2) < 0.5 and w1 & w2
    # v4 only changes prices (and the question set): chunks are cut per file, so the
    # weights are shared entirely and the delta is a couple of small files
    assert set(weights(v4)["chunks"]) == w2
    changed = set(v4.hashes) - set(v2.hashes)
    assert delta_bytes(v2.manifest, v4.manifest) == sum(v4.manifest["sizes"][h] for h in changed)
    assert delta_bytes(v2.manifest, v4.manifest) < 64 * 1024
    assert delta_bytes(None, v2.manifest) == v2.manifest["total_bytes"]


def test_package_from_dir_and_assemble(tmp_path):
    src = tmp_path / "src"
    for rel, data in demo_files(2, 200_000).items():
        (src / rel).parent.mkdir(parents=True, exist_ok=True)
        (src / rel).write_bytes(data)
    package = package_from_dir(2, "v2", src, chunk_size=32 * 1024)
    store = MemoryBlobStore()
    for digest in package.hashes:
        store.put(digest, package.chunk(digest))
    out = assemble(package.manifest, store, tmp_path / "out")
    for rel in demo_files(2, 200_000):
        assert (out / rel).read_bytes() == (src / rel).read_bytes()


def test_blobstore_rejects_wrong_bytes_and_survives_restart(tmp_path):
    store = DiskBlobStore(tmp_path)
    data = b"chunk-data"
    digest = sha256_hex(data)
    assert store.put(digest, data) is True
    assert store.put(digest, data) is False
    with pytest.raises(HashMismatch):
        store.put(sha256_hex(b"other"), data)
    (tmp_path / ".put-0123456789abcdef0123456789abcdef.tmp").write_bytes(b"torn")
    again = DiskBlobStore(tmp_path)
    assert again.get(digest) == data
    assert not list(tmp_path.glob("*.tmp"))
    (tmp_path / f"{digest}.chunk").write_bytes(b"bit rot")
    assert again.corrupted() == [digest]


def test_signatures_detect_tampering_and_wrong_kind():
    seed, public = generate_keypair()
    signer, verifier = Signer(seed), Verifier(public)
    signed = signer.sign("death_cert", {"version": 3, "reason": "judge"})
    assert verifier.verify(signed, "death_cert")["version"] == 3
    with pytest.raises(SignatureError):
        verifier.verify(signed, "commit")
    forged = dict(signed, body=signed["body"].replace('"version":3', '"version":2'))
    with pytest.raises(SignatureError):
        verifier.verify(forged, "death_cert")
    other_seed, _ = generate_keypair()
    with pytest.raises(SignatureError):
        verifier.verify(Signer(other_seed).sign("death_cert", {"version": 3}), "death_cert")


def test_bandit_leaves_a_source_that_slows_down():
    bandit = BanditSelector(random.Random(1))
    sources = ["fast", "slow"]
    speed = {"fast": 10e6, "slow": 10e6}
    picks = []
    for step in range(200):
        if step == 50:
            speed["slow"] = 0.5e6  # the machine suddenly becomes slow
        choice = bandit.choose(sources, {s: SourceInfo() for s in sources})
        bandit.update(choice, speed[choice])
        if step >= 60:
            picks.append(choice)
    assert picks.count("slow") / len(picks) < 0.2


def _state(quarantine_after: int = 2):
    from fleetcast.state import Keys

    keys = {role: generate_keypair() for role in ("origin", "operator", "validator")}
    signers = {role: Signer(seed) for role, (seed, _) in keys.items()}
    verifiers = Keys(*(Verifier(keys[r][1]) for r in ("origin", "operator", "validator")))
    return signers, FleetState(verifiers, quarantine_after=quarantine_after)


def _manifest(version: int) -> dict:
    digest = f"{version:x}".rjust(64, "a")
    return {"version": version, "chunks": [digest], "sizes": {digest: 1}, "files": []}


def _commit(state, signers, index: int, version: int) -> int:
    """create -> trial -> approved (validator) -> committing -> current; returns next index."""
    state.apply(index, {"type": "create_version",
                        "manifest": signers["operator"].sign("manifest", _manifest(version))})
    state.apply(index + 1, {"type": "set_trial", "version": version})
    state.apply(index + 2, {"type": "verdict", "signed": signers["validator"].sign(
        "verdict", {"version": version, "baseline": state.current, "verdict": "pass"})})
    state.apply(index + 3, {"type": "tpc_start", "txid": f"t{version}", "version": version,
                            "participants": ["A1"]})
    state.apply(index + 4, {"type": "tpc_decide", "txid": f"t{version}", "decision": "commit"})
    return index + 5


def test_state_machine_enforces_the_lifecycle():
    signers, state = _state()
    state.apply(1, {"type": "create_version",
                    "manifest": signers["operator"].sign("manifest", _manifest(1))})
    state.apply(2, {"type": "set_trial", "version": 1})
    # leader loop and manual approval racing: the second set_trial is a no-op, not an error
    assert state.apply(3, {"type": "set_trial", "version": 1})["unchanged"]
    with pytest.raises(CommandRejected, match="expected approved"):
        state.apply(3, {"type": "tpc_start", "txid": "t1", "version": 1, "participants": ["A1"]})
    # a verdict signed with any key but the validator's is refused (N4)
    with pytest.raises(CommandRejected):
        state.apply(4, {"type": "verdict", "signed": signers["origin"].sign(
            "verdict", {"version": 1, "baseline": 0, "verdict": "pass"})})
    state.apply(4, {"type": "verdict", "signed": signers["validator"].sign(
        "verdict", {"version": 1, "baseline": 0, "verdict": "pass"})})
    state.apply(5, {"type": "tpc_start", "txid": "t1", "version": 1, "participants": ["A1"]})
    state.apply(6, {"type": "tpc_decide", "txid": "t1", "decision": "commit"})
    assert state.current == 1 and state.current_index == 6 and state.lifecycle(1) == "current"
    # an operator-signed manifest only: the origin key cannot publish
    with pytest.raises(CommandRejected):
        state.apply(7, {"type": "create_version",
                        "manifest": signers["origin"].sign("manifest", _manifest(2))})
    # one version in flight at a time (N1)
    state.apply(7, {"type": "create_version",
                    "manifest": signers["operator"].sign("manifest", _manifest(2))})
    with pytest.raises(CommandRejected, match="in flight"):
        state.apply(8, {"type": "create_version",
                        "manifest": signers["operator"].sign("manifest", _manifest(3))})
    state.apply(8, {"type": "set_trial", "version": 2})
    # an approval graded against another baseline is stale (late verdict of an old round)
    with pytest.raises(CommandRejected, match="stale"):
        state.apply(9, {"type": "verdict", "signed": signers["validator"].sign(
            "verdict", {"version": 2, "baseline": 0, "verdict": "pass"})})
    # a revocation is final: a late "pass" for the dead version is refused
    state.apply(9, {"type": "revoke", "signed": signers["operator"].sign(
        "revoke", {"version": 2, "reason": "test"})})
    with pytest.raises(CommandRejected, match="dead"):
        state.apply(10, {"type": "verdict", "signed": signers["validator"].sign(
            "verdict", {"version": 2, "baseline": 1, "verdict": "pass"})})
    # the current version cannot be revoked: a rollback is a new version (N3)
    with pytest.raises(CommandRejected, match="rollback"):
        state.apply(10, {"type": "revoke", "signed": signers["operator"].sign(
            "revoke", {"version": 1, "reason": "oops"})})


def test_commands_with_the_same_id_apply_once_and_quarantine_after_k_aborts():
    signers, state = _state(quarantine_after=2)
    create = {"type": "create_version", "cmd_id": "op-1",
              "manifest": signers["operator"].sign("manifest", _manifest(1))}
    assert state.apply(1, create) == {"version": 1}
    assert state.apply(2, create)["duplicate"]  # resent after a timeout: not a second v1
    assert state.latest_version() == 1
    state.apply(3, {"type": "set_trial", "version": 1})
    state.apply(4, {"type": "verdict", "signed": signers["validator"].sign(
        "verdict", {"version": 1, "baseline": 0, "verdict": "pass"})})
    index = 5
    for round_ in range(2):
        state.apply(index, {"type": "tpc_start", "txid": f"t{round_}", "version": 1,
                            "participants": ["A1", "B1"]})
        result = state.apply(index + 1, {"type": "tpc_decide", "txid": f"t{round_}",
                                         "decision": "abort", "reason": "timeout",
                                         "blame": ["B1"]})
        assert state.lifecycle(1) == "approved"  # back to approved, ready to retry
        index += 2
    assert result["quarantined"] == ["B1"] and state.participants() == []  # no members yet
    state.apply(index, {"type": "members", "group": "A", "live": ["A1", "B1"], "leader": "A1"})
    assert state.participants() == ["A1"]
    with pytest.raises(CommandRejected, match="not live"):
        state.apply(index + 1, {"type": "members", "group": "A", "live": ["A1"], "leader": "A2"})
    state.apply(index + 1, {"type": "unquarantine", "node": "B1"})
    assert state.participants() == ["A1", "B1"]


def test_rollback_is_a_new_version_and_current_only_increases():
    signers, state = _state()
    index = _commit(state, signers, 1, 1)
    index = _commit(state, signers, index, 2)
    first = state.current_index
    index = _commit(state, signers, index, 3)  # "rollback to v1" = v3 with v1's files
    assert state.history == [1, 2, 3] and state.current_index > first
    assert state.lifecycle(1) == "retired" and state.lifecycle(2) == "retired"


def test_a_barrier_needs_two_thirds_of_the_fleet_and_every_room():
    """Design review A7: a leader cut off from the fleet must not commit to almost nobody."""
    from fleetcast.state import Keys

    keys = {role: generate_keypair() for role in ("origin", "operator", "validator")}
    signers = {role: Signer(seed) for role, (seed, _) in keys.items()}
    verifiers = Keys(*(Verifier(keys[r][1]) for r in ("origin", "operator", "validator")))
    fleet = {room: [f"{room}{i}" for i in range(1, 5)] for room in "ABC"}
    state = FleetState(verifiers, fleet=fleet)
    state.apply(1, {"type": "create_version",
                    "manifest": signers["operator"].sign("manifest", _manifest(1))})
    state.apply(2, {"type": "set_trial", "version": 1})
    state.apply(3, {"type": "verdict", "signed": signers["validator"].sign(
        "verdict", {"version": 1, "baseline": 0, "verdict": "pass"})})
    everyone = [m for ids in fleet.values() for m in ids]
    for too_few, reason in ([], "need at least 8"), (everyone[:7], "need at least 8"), \
            (fleet["A"] + fleet["B"], "no participant in room C"):
        assert reason in state.quorum_problem(too_few)
        with pytest.raises(CommandRejected, match=reason):
            state.apply(4, {"type": "tpc_start", "txid": "t1", "version": 1,
                            "participants": too_few})
    assert state.quorum_problem(everyone[:3] + everyone[4:7] + everyone[8:10]) == ""
    state.apply(4, {"type": "tpc_start", "txid": "t1", "version": 1,
                    "participants": everyone[:3] + everyone[4:7] + everyone[8:10]})
    assert state.lifecycle(1) == "committing"


# ------------------------------------------------------ live demo chatbot --
def test_chatbot_release_train_with_the_mock_assistant(run):
    """good / price releases pass the demo eval set, a bad one fails at the first hard check
    (fail-fast: the remaining questions are not asked), and no good answer trips the leak check."""
    from fleetcast import chatbot
    from fleetcast.app import MockAssistant
    from fleetcast.evalset import EvalSetError, context_from_files, first_hard_failure, grade, parse_eval_set
    from fleetcast.judge import RuleJudge

    async def release(version: int, files: dict[str, bytes], notes: str, stop_early: bool):
        app = MockAssistant()

        def read(rel: str) -> bytes:
            if rel not in files:
                raise FileNotFoundError(rel)
            return files[rel]

        await app.load(version, read)
        evals = parse_eval_set(files["eval/cases.json"], min_cases=5)
        ctx = context_from_files(evals, files["model/prompt.txt"], files["data/prices.json"], notes)
        answers: dict[str, str] = {}
        for case in evals.cases:
            answers[case.id] = await app.handle(case.question, version)
            if stop_early and first_hard_failure(evals, answers, ctx):
                break
        return evals, answers, await grade(evals, answers, RuleJudge(), ctx)

    state = chatbot.base_state()
    seen_prices = []
    for version, variant in enumerate(["good", "good", "price", "bad", "good"], start=1):
        files, notes, summary = chatbot.build_release(variant, version, state, 512 * 1024, 64 * 1024)
        evals, answers, result = run(release(version, files, notes, stop_early=True))
        assert evals.fail_fast and len(evals.cases) == 6
        if variant == "bad":
            assert result.verdict == "fail" and result.decided_by == "hard_checks"
            assert len(answers) == 1 and "Dừng ở lỗi kiểm cứng đầu tiên" in result.reason
            continue
        assert result.verdict == "pass", (variant, result.reason, answers)
        state = chatbot.state_from_files(files["model/prompt.txt"], files["data/prices.json"],
                                         files["model/layers.json"])
        seen_prices.append(state["prices"]["pro"])
        assert summary["expect"] == "pass" and state["company"]
    assert seen_prices[2] == seen_prices[1] - 20_000  # v3: the Pro price step
    assert state["style"] != chatbot.STYLES[0]["id"]

    full, _notes, _ = chatbot.build_release("good", 1, chatbot.base_state(), 512 * 1024, 64 * 1024, "full")
    assert len(parse_eval_set(full["eval/cases.json"]).cases) == 10  # the default minimum
    try:
        parse_eval_set(chatbot.eval_json("demo"))  # the validator's default refuses a 6-case set
    except EvalSetError as exc:
        assert "at least 10" in str(exc)
    else:
        raise AssertionError("a 6-case eval set passed the default minimum")


def test_grade_needs_every_answer_unless_a_fail_fast_set_already_failed(run):
    import json as _json

    from fleetcast.evalset import Context, grade, parse_eval_set
    from fleetcast.judge import RuleJudge

    cases = [{"id": f"c{i}", "q": f"Q{i}", "expect": "144", "must": ["144"]} for i in range(5)]
    doc = {"lang": "en", "threshold": 0.8, "cases": cases}
    ctx = Context("en")
    strict = parse_eval_set(_json.dumps({**doc, "fail_fast": True}).encode(), min_cases=5)
    result = run(grade(strict, {"c0": "<unk> <unk> broken"}, RuleJudge(), ctx))
    assert result.verdict == "fail" and result.passed == 0 and result.results[1].stage == "skipped"
    lenient = parse_eval_set(_json.dumps(doc).encode(), min_cases=5)
    try:
        run(grade(lenient, {"c0": "<unk> <unk> broken"}, RuleJudge(), ctx))
    except ValueError as exc:
        assert "no answer" in str(exc)
    else:
        raise AssertionError("graded with missing answers")
    # one hard failure is within the threshold without fail_fast, and fails with it
    answers = {c["id"]: "It is 144." for c in cases} | {"c4": "<unk> <unk> x"}
    assert run(grade(lenient, answers, RuleJudge(), ctx)).verdict == "pass"
    assert run(grade(strict, answers, RuleJudge(), ctx)).verdict == "fail"


def test_a_submit_during_an_election_is_retried_not_refused(run):
    """Found on the Docker demo: a node that is not the leader and knows no leader yet answers
    ok=False with neither a hint nor an error. That is an election in progress, not a refusal."""
    from fleetcast.config import FAST
    from fleetcast.gen import fleetcast_pb2 as pb
    from fleetcast.origin_client import OriginClient

    class Net:
        calls = 0

        async def call(self, me, node, method, request, timeout):
            Net.calls += 1
            if Net.calls <= 3:  # all three origins in the middle of an election
                return pb.SubmitReply(ok=False)
            return pb.SubmitReply(ok=True, result_json='{"version": 6}', index=120)

    client = OriginClient("op", Net(), ["origin-1", "origin-2", "origin-3"], FAST)
    result = run(client.submit_signed({"body": "{}", "sig": ""}))
    assert result == {"version": 6, "raft_index": 120}
    assert Net.calls == 4


def test_rate_limiter_gives_back_the_link_of_a_cancelled_send():
    import asyncio

    from fleetcast.net.rate import RateLimiter

    async def scenario():
        link = RateLimiter(1000.0)  # 1 s per 1000 bytes
        loop = asyncio.get_running_loop()
        first = asyncio.ensure_future(link.send(1000))
        queued = asyncio.ensure_future(link.send(1000))  # waits behind the first
        await asyncio.sleep(0.1)
        queued.cancel()  # its caller gave up: it must not occupy the link
        first.cancel()  # cancelled on the link: the rest of its time is freed
        await asyncio.sleep(0)
        start = loop.time()
        await link.send(100)
        return loop.time() - start

    elapsed = asyncio.run(scenario())
    assert elapsed < 0.3, elapsed
