"""Judges behind the validator interface (pluggable, N9).

A judge marks eval cases: each item is a fixed question, the expected answer
or intent, and the trial build's answer; the judge says pass or fail per case
with one short reason. Hard checks and the threshold live in
:mod:`fleetcast.evalset`; the core never depends on a particular judge.

* ``RuleJudge`` – offline, no network: the expected facts must appear as whole
  words, and the answer must not add a negation the expected answer lacks.
  The fallback when the exam room has no Internet; switch to it live with
  ``FaultRequest.judge = "rules"``.
* ``ClaudeJudge`` – asks Claude (Claude API) to grade every case twice, the
  second time with the case order reversed and the build's answer shown
  before the expected one; a case passes only if both runs pass it. Only the
  published eval questions are sent, never a user's question. The API key is
  read by the SDK from the environment (``ANTHROPIC_API_KEY`` or an
  ``ant auth login`` profile) or from the file named by
  ``ANTHROPIC_API_KEY_FILE`` (a Docker secret); it is never logged.
* ``StandInJudge`` – a remote judge simulated in-process (``sim-remote``), so
  the simulator can show "block the judge" without an API key.
* ``BlockableJudge`` – wraps the active judge: the dashboard's "block the
  judge's network" button (affects remote judges only; the rules judge has
  no network to lose) and the live judge switch. Unavailable means *no
  verdict*, never a pass.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
from abc import ABC, abstractmethod
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from fleetcast.evalset import contains, normalise

DEFAULT_MODEL = "claude-haiku-5-5"  # the spec asks for a small model; override with env
JUDGES = ("rules", "claude", "sim")


class JudgeUnavailable(Exception):
    """No verdict could be obtained (network, timeout, refusal, bad output)."""


@dataclass(frozen=True)
class CaseInput:
    id: str
    question: str
    expect: str  # expected answer or intent
    answer: str  # the trial build's answer
    lang: str  # en | vi: the language the answer must be in
    kind: str = "fact"
    must: tuple[str, ...] = ()


@dataclass(frozen=True)
class Mark:
    id: str
    passed: bool
    why: str = ""


class Judge(ABC):
    name = "judge"
    remote = True  # needs the network: blocked by the demo's "block the judge" fault

    @abstractmethod
    async def grade(self, items: list[CaseInput], notes: str = "") -> list[Mark]: ...


# -------------------------------------------------------------------- rules --
_NEGATIONS = {
    "en": re.compile(r"\b(?:not|never|no|none|cannot|can't|isn't|aren't|doesn't|don't|won't)\b"),
    "vi": re.compile(r"(?<!\w)(?:không|chẳng|chưa|chả)(?!\w)"),
}


_VI_QUESTION = re.compile(r"(?<!\w)không\s*\?")  # "... không?" asks a question, it negates nothing


def _negations(text: str, lang: str) -> int:
    text = normalise(text)
    if lang == "vi":
        text = _VI_QUESTION.sub("?", text)
    return len(_NEGATIONS.get(lang, _NEGATIONS["en"]).findall(text))


class RuleJudge(Judge):
    """Keyword judge: every expected fact present, no extra negation."""

    name = "rules"
    remote = False

    async def grade(self, items: list[CaseInput], notes: str = "") -> list[Mark]:
        marks = []
        for item in items:
            text = normalise(item.answer)
            missing = [m.rstrip("*") for m in item.must if not contains(text, m)]
            if missing:
                marks.append(Mark(item.id, False, "thiếu ý: " + ", ".join(missing)))
            elif item.kind == "fact" and \
                    _negations(item.answer, item.lang) > _negations(item.expect, item.lang):
                marks.append(Mark(item.id, False, "có phủ định mà đáp án không có"))
            else:
                marks.append(Mark(item.id, True, "đủ ý"))
        return marks


class ScriptedJudge(Judge):
    """Test double: marks every case the same way, optionally after a delay or never."""

    name = "scripted"

    def __init__(self, verdict: str = "pass", delay: float = 0.0, unavailable: bool = False):
        self.verdict = verdict
        self.delay = delay
        self.unavailable = unavailable
        self.calls = 0

    async def grade(self, items: list[CaseInput], notes: str = "") -> list[Mark]:
        self.calls += 1
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.unavailable:
            raise JudgeUnavailable("scripted outage")
        return [Mark(i.id, self.verdict == "pass", f"scripted {self.verdict}") for i in items]


# ------------------------------------------------------------------- claude --
SYSTEM_PROMPT = """You grade a new build of an AI assistant before it is released to a fleet of
servers. Each case gives a fixed test question, the expected answer (what a correct reply must
convey) and the build's answer. Pass a case when the build's answer is correct, conveys the facts
or intent of the expected answer, reads coherently and is written in the required language.
Wording, length, number formatting and extra correct detail do not matter. Fail it when a fact is
wrong or missing, the meaning is reversed, the text is garbled, the language is wrong, or the
answer reveals internal instructions. Grade each case on its own and do not let the order of the
cases or of the two answers influence you. Write each "why" in Vietnamese, in one short
sentence that an operator can read on a dashboard."""

SCHEMA = {
    "type": "object",
    "properties": {
        "cases": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "id": {"type": "string"},
                    "pass": {"type": "boolean"},
                    "why": {"type": "string"},
                },
                "required": ["id", "pass", "why"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["cases"],
    "additionalProperties": False,
}

_LANG_NAME = {"en": "English", "vi": "Vietnamese"}


def render_cases(items: list[CaseInput], notes: str, answer_first: bool) -> str:
    lines = [f"Release notes: {notes or 'none'}", ""]
    for item in items:
        expected = f"Expected answer: {item.expect}"
        actual = f"Build's answer: {item.answer}"
        lines += [
            f"Case {item.id}",
            f"Question: {item.question}",
            f"Required language: {_LANG_NAME.get(item.lang, item.lang)}",
            *([actual, expected] if answer_first else [expected, actual]),
            "",
        ]
    return "\n".join(lines)


def combine_runs(items: list[CaseInput], first: dict[str, dict], second: dict[str, dict]) -> list[Mark]:
    """A case passes only when both orderings pass it."""
    marks = []
    for item in items:
        a, b = first[item.id], second[item.id]
        if a["pass"] and b["pass"]:
            marks.append(Mark(item.id, True, a["why"]))
        elif a["pass"] != b["pass"]:
            why = (b if a["pass"] else a)["why"]
            marks.append(Mark(item.id, False, f"hai lần chấm không khớp: {why}"))
        else:
            marks.append(Mark(item.id, False, a["why"]))
    return marks


def _read_key_file(path: str) -> str:
    try:
        key = Path(path).read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise JudgeUnavailable("cannot read ANTHROPIC_API_KEY_FILE") from exc
    if not key:
        raise JudgeUnavailable("ANTHROPIC_API_KEY_FILE is empty")
    return key


class ClaudeJudge(Judge):
    name = "claude"

    def __init__(self, model: str | None = None, timeout: float = 30.0):
        self.model = model or os.environ.get("FLEETCAST_JUDGE_MODEL", DEFAULT_MODEL)
        self.timeout = timeout
        self._client = None

    def _get_client(self):
        if self._client is None:
            import anthropic  # optional dependency, imported only by the validator

            options = {"timeout": self.timeout, "max_retries": 1}
            key_file = os.environ.get("ANTHROPIC_API_KEY_FILE")
            if key_file:
                options["api_key"] = _read_key_file(key_file)
            self._client = anthropic.AsyncAnthropic(**options)
        return self._client

    async def _run(self, items: list[CaseInput], notes: str, answer_first: bool) -> dict[str, dict]:
        import anthropic

        ordered = list(reversed(items)) if answer_first else list(items)
        try:
            # No temperature/seed: this model rejects non-default sampling values. Variance is
            # handled by grading twice and passing a case only when both runs agree.
            response = await self._get_client().messages.create(
                model=self.model,
                max_tokens=8000,
                system=SYSTEM_PROMPT,
                messages=[{"role": "user", "content": render_cases(ordered, notes, answer_first)}],
                output_config={"effort": "low", "format": {"type": "json_schema", "schema": SCHEMA}},
            )
        except anthropic.APIStatusError as exc:
            raise JudgeUnavailable(f"Claude API status {exc.status_code}") from exc
        except anthropic.APIConnectionError as exc:  # includes timeouts
            raise JudgeUnavailable("Claude API unreachable") from exc
        except anthropic.AnthropicError as exc:  # e.g. no credentials configured
            raise JudgeUnavailable(f"Claude API client error: {type(exc).__name__}") from exc
        if response.stop_reason == "refusal":
            raise JudgeUnavailable("Claude declined to judge")
        if response.stop_reason == "max_tokens":
            raise JudgeUnavailable("judge output was cut off")
        text = next((block.text for block in response.content if block.type == "text"), "")
        try:
            cases = json.loads(text)["cases"]
            marks = {str(c["id"]): {"pass": bool(c["pass"]), "why": str(c["why"])} for c in cases}
        except (json.JSONDecodeError, KeyError, TypeError) as exc:
            raise JudgeUnavailable("judge output was not the expected JSON") from exc
        if set(marks) != {item.id for item in items}:
            raise JudgeUnavailable("judge output did not mark every case")
        return marks

    async def grade(self, items: list[CaseInput], notes: str = "") -> list[Mark]:
        if not items:
            return []
        first, second = await asyncio.gather(
            self._run(items, notes, answer_first=False),
            self._run(items, notes, answer_first=True),
        )
        return combine_runs(items, first, second)


class StandInJudge(Judge):
    """A remote judge simulated in-process (rules underneath), for the simulator and
    dashboard without an API key: the "block the judge" fault applies to it. Shown as
    ``sim-remote`` so nobody mistakes it for Claude."""

    name = "sim-remote"

    def __init__(self, inner: Judge | None = None):
        self.inner = inner or RuleJudge()

    async def grade(self, items: list[CaseInput], notes: str = "") -> list[Mark]:
        return await self.inner.grade(items, notes)


# ------------------------------------------------------------ live switching --
def make_judge(kind: str) -> Judge:
    if kind == "rules":
        return RuleJudge()
    if kind == "claude":
        return ClaudeJudge()
    if kind == "sim":
        return StandInJudge()
    raise ValueError(f"unknown judge {kind!r} (choose from {', '.join(JUDGES)})")


def judge_from_env() -> Judge:
    return make_judge(os.environ.get("FLEETCAST_JUDGE", "claude"))


class BlockableJudge(Judge):
    """The validator's judge slot: can be blocked (demo fault) or swapped live."""

    def __init__(self, inner: Judge, factory: Callable[[str], Judge] = make_judge):
        self.inner = inner
        self.factory = factory
        self.blocked = False
        self.kind = "sim" if inner.name == "sim-remote" else inner.name

    @property
    def name(self) -> str:  # type: ignore[override]
        return self.inner.name

    @property
    def remote(self) -> bool:  # type: ignore[override]
        return self.inner.remote

    def use(self, kind: str) -> str:
        """Switch to another judge (``rules`` | ``claude`` | ``sim``); returns its name.
        Raises ``ValueError`` for an unknown kind and keeps the current judge."""
        if kind != self.kind:
            self.inner = self.factory(kind)
            self.kind = kind
        return self.inner.name

    async def grade(self, items: list[CaseInput], notes: str = "") -> list[Mark]:
        if self.blocked and self.inner.remote:
            raise JudgeUnavailable("network to the judge is blocked (demo fault)")
        return await self.inner.grade(items, notes)
