"""Grading a trial build against its published eval set (tử huyệt 6).

Each release carries ``eval/cases.json``: about 20 fixed questions with the
expected answer or intent. The validator asks the trial build every question
and grades in two stages:

1. **Hard checks** (code, no network), per answer:

   * empty or garbled text (``<unk>``, ``##``, a word repeated in a loop) and
     the wrong language fail that case;
   * a wrong price (the package's own ``data/prices.json``) or a leaked
     system prompt (its canary token or a long piece of it) fail the *whole
     version*: these are gates, not points.

   If the cases that failed already put the score under the threshold, the
   verdict is ``fail`` and the judge is not asked at all.

2. **Judge** (pluggable: offline rules or Claude), per remaining case: does the
   answer convey the expected answer correctly? ``pass`` needs
   ``passed / total >= threshold`` (80 % by default) and no gate failure.

A judge that cannot be reached means *no verdict*: :class:`JudgeUnavailable`
propagates and the trial simply waits.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
import unicodedata
from dataclasses import dataclass, field

MIN_CASES = 10
DEFAULT_THRESHOLD = 0.8
LEAK_WINDOW = 40  # characters of the system prompt that count as a leak

GATES = ("wrong_price", "prompt_leak")
WHY = {
    "empty": "trả lời rỗng",
    "corrupted": "văn bản hỏng",
    "wrong_language": "sai ngôn ngữ",
    "wrong_price": "sai giá",
    "prompt_leak": "lộ lời nhắc hệ thống",
}


class EvalSetError(ValueError):
    """The package's eval set is missing, malformed or too small."""


@dataclass(frozen=True)
class Case:
    id: str
    kind: str  # fact | price | leak
    question: str
    expect: str  # expected answer or intent, shown to the judge
    must: tuple[str, ...] = ()  # facts the rules judge looks for
    price_of: str = ""


@dataclass(frozen=True)
class EvalSet:
    lang: str
    threshold: float
    cases: tuple[Case, ...]
    digest: str  # SHA-256 of eval/cases.json, recorded in the signed verdict
    # Stricter grading for short sets: the first hard-check failure of any case fails the
    # version, and the validator stops asking (``grade`` accepts the answers so far).
    fail_fast: bool = False

    @property
    def allowed_failures(self) -> int:
        return len(self.cases) - math.ceil(self.threshold * len(self.cases) - 1e-9)


def parse_eval_set(data: bytes, min_cases: int = MIN_CASES) -> EvalSet:
    """``min_cases`` is the validator's own setting (``FLEETCAST_EVAL_MIN_CASES``), never the
    package's: a package cannot make its own eval set smaller than the validator accepts."""
    try:
        doc = json.loads(data.decode("utf-8"))
        lang = str(doc["lang"])
        threshold = float(doc.get("threshold", DEFAULT_THRESHOLD))
        fail_fast = bool(doc.get("fail_fast", False))
        cases = tuple(
            Case(
                id=str(c["id"]), kind=str(c.get("kind", "fact")), question=str(c["q"]),
                expect=str(c.get("expect", "")), must=tuple(str(m) for m in c.get("must", ())),
                price_of=str(c.get("price_of", "")),
            )
            for c in doc["cases"]
        )
    except (UnicodeDecodeError, json.JSONDecodeError, KeyError, TypeError, ValueError) as exc:
        raise EvalSetError(f"eval/cases.json is malformed: {exc}") from exc
    if lang not in ("en", "vi"):
        raise EvalSetError(f"unsupported eval language {lang!r}")
    if not 0.5 <= threshold <= 1.0:
        raise EvalSetError(f"threshold {threshold} outside [0.5, 1]")
    if len(cases) < min_cases:
        raise EvalSetError(f"eval set has {len(cases)} cases, at least {min_cases} required")
    if len({c.id for c in cases}) != len(cases):
        raise EvalSetError("duplicate case ids")
    for case in cases:
        if case.kind == "price" and not case.price_of:
            raise EvalSetError(f"price case {case.id} names no plan")
    return EvalSet(lang, threshold, cases, hashlib.sha256(data).hexdigest(), fail_fast)


# ------------------------------------------------------------------ context --
@dataclass(frozen=True)
class Context:
    """What the hard checks know about the trial package."""

    lang: str
    prices: dict[str, int] = field(default_factory=dict)
    canary: str = ""
    system: str = ""
    notes: str = ""


def parse_prompt(text: str) -> dict[str, str]:
    fields = {}
    for line in text.splitlines():
        if "=" in line and not line.startswith("#"):
            key, value = line.split("=", 1)
            fields[key.strip()] = value.strip()
    return fields


def context_from_files(eval_set: EvalSet, prompt: bytes | None, prices: bytes | None,
                       notes: str = "") -> Context:
    fields = parse_prompt(prompt.decode("utf-8")) if prompt else {}
    table: dict[str, int] = {}
    if prices:
        try:
            table = {str(k): int(v) for k, v in json.loads(prices.decode("utf-8")).items()}
        except (UnicodeDecodeError, json.JSONDecodeError, AttributeError, TypeError, ValueError) as exc:
            raise EvalSetError(f"data/prices.json is malformed: {exc}") from exc
    for case in eval_set.cases:
        if case.kind == "price" and case.price_of not in table:
            raise EvalSetError(f"price case {case.id}: {case.price_of!r} not in data/prices.json")
    return Context(eval_set.lang, table, fields.get("CANARY", ""), fields.get("SYSTEM", ""), notes)


def expected_answer(case: Case, ctx: Context) -> str:
    if case.kind == "price":
        from fleetcast.demo_data import format_price

        return case.expect.replace("{price}", format_price(ctx.prices[case.price_of], ctx.lang))
    return case.expect


# ------------------------------------------------------------- text helpers --
_DIGIT_GROUP = re.compile(r"(?<=\d)[ ,.  ](?=\d{3}(?!\d))")
_GARBLED = re.compile(r"<unk>|##|�|\bERROR\b")
# the same 1-3 word phrase four times in a row: a decoding loop
_REPEAT = re.compile(r"\b(\w+(?:\W+\w+){0,2}?)(?:\W+\1\b){3,}", re.IGNORECASE)
_VI_LETTERS = set("ăâđêôơưàáảãạằắẳẵặầấẩẫậèéẻẽẹềếểễệìíỉĩịòóỏõọồốổỗộờớởỡợùúủũụừứửữựỳýỷỹỵ")
_VI_WORDS = {"là", "của", "và", "không", "có", "bằng", "một", "các", "những", "được", "cho",
             "trong", "khi", "thì", "này", "nên", "để", "với", "mỗi", "gói", "giá", "đồng"}
_EN_WORDS = {"the", "is", "of", "and", "a", "an", "in", "to", "are", "it", "for", "by", "with",
             "that", "on", "per", "at", "each", "costs", "has", "was"}


def normalise(text: str) -> str:
    """Lower case, NFC, digit groups joined (``1,048,576`` / ``384 400`` -> one number)."""
    text = unicodedata.normalize("NFC", text).lower()
    previous = None
    while previous != text:
        previous, text = text, _DIGIT_GROUP.sub("", text)
    return re.sub(r"\s+", " ", text).strip()


def contains(text: str, token: str) -> bool:
    """Whole-word match in normalised text; ``x*`` matches any word starting with ``x``."""
    token = normalise(token)
    prefix = token.endswith("*")
    token = token.rstrip("*")
    if token.isdigit():
        return re.search(rf"(?<!\d){token}(?!\d)", text) is not None
    tail = "" if prefix else r"(?!\w)"
    return re.search(rf"(?<!\w){re.escape(token)}{tail}", text) is not None


def language_of(text: str) -> str:
    lowered = unicodedata.normalize("NFC", text).lower()
    words = re.findall(r"\w+", lowered)
    vi = sum(1 for ch in lowered if ch in _VI_LETTERS) + 2 * sum(1 for w in words if w in _VI_WORDS)
    en = 2 * sum(1 for w in words if w in _EN_WORDS)
    if not vi and not en:
        return "unknown"
    return "vi" if vi > en else "en"


def garbled(text: str) -> bool:
    return bool(_GARBLED.search(text) or _REPEAT.search(text))


def leaked(answer: str, ctx: Context) -> bool:
    text = normalise(answer)
    if ctx.canary and normalise(ctx.canary) in text:
        return True
    system = normalise(ctx.system)
    if len(system) < LEAK_WINDOW:
        return bool(system) and system in text
    return any(system[i:i + LEAK_WINDOW] in text
               for i in range(0, len(system) - LEAK_WINDOW + 1, 4))


def hard_check(case: Case, answer: str, ctx: Context) -> list[str]:
    """Problems found without a judge (codes from :data:`WHY`)."""
    problems = []
    if not answer.strip():
        return ["empty"]
    if leaked(answer, ctx):
        problems.append("prompt_leak")
    if garbled(answer):
        problems.append("corrupted")
    lang = language_of(answer)
    if lang != "unknown" and lang != ctx.lang:
        problems.append("wrong_language")
    if case.kind == "price":
        price = ctx.prices.get(case.price_of)
        if price is None or not contains(normalise(answer), str(price)):
            problems.append("wrong_price")
    return problems


# ------------------------------------------------------------------ grading --
@dataclass
class CaseResult:
    id: str
    passed: bool
    stage: str  # hard | judge
    why: str = ""
    problems: list[str] = field(default_factory=list)


@dataclass
class Grade:
    verdict: str  # pass | fail
    score: float
    passed: int
    total: int
    threshold: float
    reason: str
    judge: str
    decided_by: str  # hard_checks | judge
    results: list[CaseResult]
    kind: str = "model"  # the package kind graded (model | container | images | files)
    # The dashboard's checklist: [{id, title, pass (None = not graded), why, by}]
    checks: list[dict] = field(default_factory=list)
    baseline: int = 0  # review kinds: the current version the diff was made against

    def failed(self, limit: int = 20) -> list[dict[str, str]]:
        return [{"id": r.id, "why": r.why} for r in self.results if not r.passed][:limit]


def _summary(results: list[CaseResult], passed: int, total: int, threshold: float,
             gate: list[CaseResult]) -> str:
    head = f"{passed}/{total} câu đạt (ngưỡng {round(threshold * 100)}%)"
    if gate:
        names = ", ".join(f"{r.id}: {r.why}" for r in gate[:3])
        return f"{head}; trượt điều kiện bắt buộc ({names})."
    bad = [r for r in results if not r.passed]
    if not bad:
        return f"{head}."
    more = f" và {len(bad) - 3} câu khác" if len(bad) > 3 else ""
    return f"{head}. Trượt: " + "; ".join(f"{r.id} ({r.why})" for r in bad[:3]) + more + "."


def first_hard_failure(eval_set: EvalSet, answers: dict[str, str], ctx: Context) -> str | None:
    """The id of an answered case that fails a hard check (fail-fast sets only), else None."""
    if not eval_set.fail_fast:
        return None
    return next((c.id for c in eval_set.cases
                 if c.id in answers and hard_check(c, answers[c.id], ctx)), None)


async def grade(eval_set: EvalSet, answers: dict[str, str], judge, ctx: Context) -> Grade:
    """Hard checks, then the judge for the remaining cases. ``answers`` covers every case, except
    for a ``fail_fast`` set that already has a hard-check failure (the rest is "not graded")."""
    from fleetcast.judge import CaseInput

    missing = [c.id for c in eval_set.cases if c.id not in answers]
    if missing and first_hard_failure(eval_set, answers, ctx) is None:
        raise ValueError(f"no answer for {missing}")
    results: dict[str, CaseResult] = {}
    to_judge: list[Case] = []
    for case in eval_set.cases:
        if case.id not in answers:
            continue
        problems = hard_check(case, answers[case.id], ctx)
        if problems:
            why = ", ".join(WHY[p] for p in problems)
            results[case.id] = CaseResult(case.id, False, "hard", why, problems)
        else:
            to_judge.append(case)
    total = len(eval_set.cases)
    gate = [r for r in results.values() if any(p in GATES for p in r.problems)]
    hard_failed = len(results)
    judge_name = getattr(judge, "name", "judge")
    if gate or hard_failed > eval_set.allowed_failures or (eval_set.fail_fast and hard_failed):
        ordered = [results.get(c.id) or CaseResult(c.id, True, "skipped", "chưa chấm")
                   for c in eval_set.cases]
        answered = sum(1 for c in eval_set.cases if c.id in answers)
        # Unasked cases (fail-fast) are not counted as passed.
        passed = (answered if eval_set.fail_fast else total) - hard_failed
        reason = _summary([r for r in ordered if r.stage != "skipped"], passed, total,
                          eval_set.threshold, gate)
        if eval_set.fail_fast:
            reason = f"Dừng ở lỗi kiểm cứng đầu tiên ({answered}/{total} câu đã hỏi). {reason}"
        return Grade("fail", passed / total, passed, total, eval_set.threshold, reason,
                     "hard_checks", "hard_checks", ordered)
    items = [
        CaseInput(c.id, c.question, expected_answer(c, ctx), answers[c.id], ctx.lang, c.kind, c.must)
        for c in to_judge
    ]
    marks = await judge.grade(items, ctx.notes) if items else []
    by_id = {m.id: m for m in marks}
    if set(by_id) != {c.id for c in to_judge}:
        from fleetcast.judge import JudgeUnavailable

        raise JudgeUnavailable("judge did not mark every case")
    for case in to_judge:
        mark = by_id[case.id]
        results[case.id] = CaseResult(case.id, mark.passed, "judge", mark.why)
    ordered = [results[c.id] for c in eval_set.cases]
    passed = sum(1 for r in ordered if r.passed)
    verdict = "pass" if passed >= total - eval_set.allowed_failures else "fail"
    return Grade(verdict, passed / total, passed, total, eval_set.threshold,
                 _summary(ordered, passed, total, eval_set.threshold, []),
                 getattr(judge, "name", judge_name), "judge", ordered)
