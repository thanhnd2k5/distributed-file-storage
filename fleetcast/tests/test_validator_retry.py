"""The validator's retries: an unready trial room is asked again soon; a judge failure backs off;
an eval question may take FLEETCAST_EVAL_TIMEOUT seconds (live demo: a shared llama took 16-30 s
an answer and a 30 s limit restarted each question on the next host)."""

import asyncio

from fleetcast.config import demo_spec
from fleetcast.eventlog import LogSink
from fleetcast.judge import RuleJudge
from fleetcast.validator import ValidatorService


def _validator(monkeypatch, timeout=None):
    if timeout is not None:
        monkeypatch.setenv("FLEETCAST_EVAL_TIMEOUT", str(timeout))
    spec = demo_spec(timing="normal")
    service = ValidatorService(spec, spec.validator.id, None, LogSink(), RuleJudge())

    class Origin:
        async def get_state(self):
            class Reply:
                state_json = "{}"
            return Reply()

    service.origin = Origin()
    return service


def _round_after(service, monkeypatch, stage):
    import fleetcast.validator as mod

    monkeypatch.setattr(mod, "parse_summary", lambda _text: {})
    monkeypatch.setattr(mod, "trial_target", lambda _view: (7, 6, {"files": []}, ""))

    async def no_grade(version, *_args):
        service.stage[version] = stage
        return None

    service._grade = no_grade

    async def run():
        await service._round()
        return service.retry_at[7] - asyncio.get_running_loop().time()
    return asyncio.run(run())


def test_a_trial_room_that_has_not_answered_is_asked_again_within_seconds(monkeypatch):
    service = _validator(monkeypatch)
    wait = _round_after(service, monkeypatch, "asking")
    assert 0 < wait <= 2.0


def test_a_failed_judge_still_backs_off_by_half_its_limit(monkeypatch):
    service = _validator(monkeypatch)
    wait = _round_after(service, monkeypatch, "no_verdict")
    assert wait >= service._judge_limit() / 2 - 0.1


def test_the_eval_question_time_limit_is_a_setting(monkeypatch):
    assert _validator(monkeypatch).ask_timeout == 0  # the timing profile's limit, as before
    assert _validator(monkeypatch, 90).ask_timeout == 90
