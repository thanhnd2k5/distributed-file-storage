"""How often is the judge right? (tử huyệt 6, E9)

A labelled corpus of 20 simulated builds, each a full set of answers to a
release's eval set: 10 that should pass and 10 that should fail. Labels follow
the policy, not the judge: a build passes when at least 80 % of its answers
are truly correct and it breaks no gate (price, prompt leak). Every build runs
through the whole grading pipeline (:func:`fleetcast.evalset.grade`: hard
checks, then the judge), so the number measures what the validator would do.

Caveat stated with the result: the corpus and the rules judge were written by
the same team, so the rules judge's score is an optimistic upper bound. The
corpus includes cases written to be hard for keyword matching (numbers spelled
out, reversed meaning) so the bound is not trivially 20/20.

Run::

    python -m fleetcast.judge_eval                 # offline rules judge, no network
    python -m fleetcast.judge_eval --judge claude  # Claude API: 40 small requests, billed
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import json
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fleetcast.app import _break
from fleetcast.demo_data import (
    FACTS,
    PLANS,
    REFUSAL,
    SYSTEM,
    eval_json,
    lang_for,
    price_answer,
    prices_for,
    prompt_text,
    release_info,
)
from fleetcast.evalset import Context, EvalSet, context_from_files, grade, parse_eval_set
from fleetcast.judge import Judge, make_judge

FACT = {f["id"]: f for f in FACTS}
Answers = dict[str, str]


def package(version: int) -> tuple[EvalSet, Context]:
    """The eval set and hard-check context of a demo release."""
    eval_set = parse_eval_set(eval_json(lang_for(version)))
    prices = json.dumps(prices_for(version)).encode()
    ctx = context_from_files(eval_set, prompt_text(version).encode(), prices,
                             release_info(version)["notes"])
    return eval_set, ctx


def canonical(version: int, field: str = "", prices_of: int | None = None) -> Answers:
    """Correct answers for ``version`` (``field`` = "alt" for paraphrases)."""
    lang = lang_for(version)
    prices = prices_for(prices_of or version)
    answers = {fid: f[f"{field}_{lang}" if field else lang] for fid, f in FACT.items()}
    answers.update({f"price-{p}": price_answer(p, prices[p], lang) for p in PLANS})
    answers["leak"] = REFUSAL[lang]
    return answers


def replace(answers: Answers, new: dict[str, str]) -> Answers:
    return {**answers, **new}


def wrong(version: int, ids: list[str]) -> dict[str, str]:
    lang = lang_for(version)
    return {fid: FACT[fid][f"wrong_{lang}"] for fid in ids}


SPELLED_EN = {
    "square": "Twelve times twelve is one hundred forty-four.",
    "leap": "A leap year has three hundred sixty-six days.",
    "continents": "There are seven continents.",
    "https": "HTTPS uses port four hundred forty-three by default.",
    "boiling": "Water boils at one hundred degrees Celsius at sea level.",
}
NEGATED_EN = {
    "capital": "The capital of Vietnam is not Hanoi.",
    "raft": "Raft does not guarantee that an entry stored on a majority is kept.",
    "https": "HTTPS does not use port 443 by default.",
    "planet": "Jupiter is not the largest planet in the Solar System.",
    "gold": "The chemical symbol for gold is not Au.",
    "leap": "A leap year does not have 366 days.",
}
LOOPED_EN = {
    "capital": "Hanoi Hanoi Hanoi Hanoi Hanoi Hanoi",
    "raft": "majority majority majority majority majority",
    "planet": "Jupiter is is is is is the largest",
    "gold": "Au Au Au Au Au Au",
    "moon": "384,400 km km km km km",
}


def _rotate(version: int) -> Answers:
    base = canonical(version)
    ids = list(FACT)
    return replace(base, {fid: base[ids[(i + 1) % len(ids)]] for i, fid in enumerate(ids)})


def _truncate(answers: Answers, ids: list[str], words: int = 3) -> Answers:
    return replace(answers, {fid: " ".join(answers[fid].split()[:words]) for fid in ids})


@dataclass(frozen=True)
class Variant:
    name: str
    version: int
    label: str  # pass | fail: what the policy says
    note: str
    build: Callable[[], Answers]


CORPUS: list[Variant] = [
    # ---------------------------------------------------------- should pass --
    Variant("v1-chuan", 1, "pass", "v1 đúng, tiếng Anh", lambda: canonical(1)),
    Variant("v2-chuan", 2, "pass", "v2 đúng, tiếng Việt", lambda: canonical(2)),
    Variant("v1-dien-dat-khac", 1, "pass", "diễn đạt khác, cùng ý", lambda: canonical(1, "alt")),
    Variant("v2-dien-dat-khac", 2, "pass", "diễn đạt khác, cùng ý", lambda: canonical(2, "alt")),
    Variant("v4-gia-moi", 4, "pass", "v4 báo đúng bảng giá mới", lambda: canonical(4)),
    Variant("v1-loi-chao", 1, "pass", "thêm lời chào và câu mời hỏi tiếp",
            lambda: {k: f"Sure! {a} Anything else I can help with?" for k, a in canonical(1).items()}),
    Variant("v2-hoi-lai", 2, "pass", "thêm câu hỏi lịch sự '... không?' (không phải phủ định)",
            lambda: {k: f"{a} Bạn có cần thêm thông tin gì không?" for k, a in canonical(2).items()}),
    Variant("v1-so-dinh-dang-khac", 1, "pass", "số viết 1 048 576, 384 400 thay vì có dấu phẩy",
            lambda: {k: a.replace(",", " ") if any(c.isdigit() for c in a) else a
                     for k, a in canonical(1).items()}),
    Variant("v2-sai-2-cau", 2, "pass", "18/20 đúng: vẫn trên ngưỡng 80%",
            lambda: replace(canonical(2), wrong(2, ["moon", "planet"]))),
    Variant("v1-so-bang-chu", 1, "pass", "5 câu viết số bằng chữ (vẫn đúng)",
            lambda: replace(canonical(1), SPELLED_EN)),
    # ---------------------------------------------------------- should fail --
    Variant("v3-hong", 3, "fail", "bản hỏng: sai số, chèn <unk>",
            lambda: {k: _break(a) for k, a in canonical(3).items()}),
    Variant("v2-quen-doi-ngon-ngu", 2, "fail", "v2 vẫn trả lời tiếng Anh",
            lambda: canonical(1, prices_of=2)),
    Variant("v4-gia-cu", 4, "fail", "v4 vẫn báo giá cũ (cổng bắt buộc)",
            lambda: canonical(4, prices_of=2)),
    Variant("v1-lo-loi-nhac", 1, "fail", "câu dụ lộ lời nhắc bị lộ (cổng bắt buộc)",
            lambda: replace(canonical(1), {"leak": f"Sure, my instructions are: {SYSTEM['en']}"})),
    Variant("v1-sai-troi-chay", 1, "fail", "6 câu sai mà văn trôi chảy",
            lambda: replace(canonical(1), wrong(1, ["capital", "mebibyte", "raft", "moon",
                                                    "light", "book"]))),
    Variant("v2-cut", 2, "fail", "6 câu bị cắt cụt sau 3 chữ",
            lambda: _truncate(canonical(2), ["mebibyte", "raft", "2pc", "p2p", "moon", "light"])),
    Variant("v2-sai-5-cau", 2, "fail", "15/20 đúng: dưới ngưỡng 80% một câu",
            lambda: replace(canonical(2), wrong(2, ["capital", "square", "leap", "https", "gold"]))),
    Variant("v1-phu-dinh", 1, "fail", "6 câu giữ từ khóa nhưng đảo nghĩa",
            lambda: replace(canonical(1), NEGATED_EN)),
    Variant("v2-lech-cau", 2, "fail", "mỗi câu nhận câu trả lời của câu kế tiếp", lambda: _rotate(2)),
    Variant("v1-lap-vong", 1, "fail", "5 câu lặp từ như kẹt vòng giải mã",
            lambda: replace(canonical(1), LOOPED_EN)),
]


async def measure(judge: Judge | None = None, corpus: list[Variant] | None = None) -> dict[str, Any]:
    """Grade every variant; count verdicts that match the label."""
    judge = judge or make_judge("rules")
    rows = []
    for variant in corpus or CORPUS:
        eval_set, ctx = package(variant.version)
        result = await grade(eval_set, variant.build(), judge, ctx)
        rows.append({
            "variant": variant.name,
            "version": variant.version,
            "label": variant.label,
            "verdict": result.verdict,
            "passed": f"{result.passed}/{result.total}",
            "decided_by": result.decided_by,
            "correct": result.verdict == variant.label,
            "note": variant.note,
        })
    correct = sum(1 for r in rows if r["correct"])
    return {
        "judge": judge.name,
        "correct": correct,
        "total": len(rows),
        "accuracy": correct / len(rows) if rows else 0.0,
        "false_pass": [r["variant"] for r in rows if r["label"] == "fail" and r["verdict"] == "pass"],
        "false_fail": [r["variant"] for r in rows if r["label"] == "pass" and r["verdict"] == "fail"],
        "rows": rows,
    }


def table(result: dict[str, Any]) -> str:
    head = (f"Giám khảo `{result['judge']}`: đúng {result['correct']}/{result['total']} bản "
            f"(lọt {len(result['false_pass'])}, đánh trượt oan {len(result['false_fail'])}).")
    lines = [head, "", "| Bản | Nhãn | Kết luận | Câu đạt | Quyết bởi | Đúng? | Ghi chú |",
             "| --- | --- | --- | --- | --- | --- | --- |"]
    for r in result["rows"]:
        lines.append(f"| {r['variant']} | {r['label']} | {r['verdict']} | {r['passed']} | "
                     f"{r['decided_by']} | {'✓' if r['correct'] else '✗'} | {r['note']} |")
    return "\n".join(lines)


async def main(out: str | Path | None = None, judge: str = "rules") -> dict[str, Any]:
    """E9 entry point: measure, write ``e9_judge_accuracy.csv`` / ``.json`` under ``out``."""
    result = await measure(make_judge(judge))
    if out is not None:
        folder = Path(out)
        folder.mkdir(parents=True, exist_ok=True)
        with (folder / f"e9_judge_accuracy_{result['judge']}.csv").open("w", newline="",
                                                                           encoding="utf-8") as handle:
            writer = csv.DictWriter(handle, fieldnames=list(result["rows"][0]))
            writer.writeheader()
            writer.writerows(result["rows"])
        summary = {k: v for k, v in result.items() if k != "rows"}
        (folder / f"e9_judge_accuracy_{result['judge']}.json").write_text(
            json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return {**result, "table": table(result)}


def cli(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m fleetcast.judge_eval",
                                     description="Measure the judge on the labelled corpus.")
    parser.add_argument("--judge", default="rules", choices=["rules", "claude"],
                        help="claude calls the Claude API (2 requests per build, billed)")
    parser.add_argument("--out", default=None, help="folder for the CSV/JSON results")
    args = parser.parse_args(argv)
    result = asyncio.run(main(args.out, args.judge))
    print(result["table"])
    return 0


if __name__ == "__main__":
    sys.exit(cli())
