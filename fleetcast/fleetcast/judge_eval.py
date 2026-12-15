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

Two more corpora measure the package reviews (:mod:`fleetcast.review`):

* ``container`` – 12 variants of the demo image against its v1 (4 should pass,
  8 should fail: root user and a key in Env are hard checks; curl | sh, an
  unexplained SSH port, debug mode, a base64 token, notes that contradict the
  diff and a fake healthcheck are for the judge);
* ``images`` – 8 variants of the demo catalog against its v1 (3 pass; swapped
  pictures, wrong colour, wrong count, wrong shape fail; a blank picture is a
  hard check). The rules judge cannot see pictures, so it passes every valid
  picture: that gap is what this corpus shows.

Run::

    python -m fleetcast.judge_eval                 # offline rules judge, no network
    python -m fleetcast.judge_eval --judge claude  # Claude API: 40 small requests, billed
    python -m fleetcast.judge_eval --kind container --judge claude --max-calls 30
    python -m fleetcast.judge_eval --kind all --out runs/e9
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import csv
import json
import sys
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fleetcast import container as ctr
from fleetcast import imageset as img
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
from fleetcast.judge import ClaudeJudge, Judge, JudgeUnavailable, make_judge
from fleetcast.png import pictogram, solid
from fleetcast.review import FilesReader, review_package

KINDS = ("model", "container", "images")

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


# ----------------------------------------------------------- package kinds --
@dataclass(frozen=True)
class PackageVariant:
    name: str
    label: str  # pass | fail: what the policy says
    note: str
    notes: str  # the release notes shipped with it
    build: Callable[[], dict[str, bytes]]


C_LAYER = 8 * 1024  # small layers: the review reads configs, the digests are still checked


def container_package(config: dict[str, Any], extra_layers: tuple[str, ...] = ()) -> dict[str, bytes]:
    app = config["config"]["Labels"]["org.opencontainers.image.version"]
    seeds = ("base-debian12", "runtime-r1", f"app-{app}", *extra_layers)
    return ctr.image_files(config, [ctr.layer_bytes(seed, C_LAYER) for seed in seeds], app, gzipped=True)


def _v2() -> dict[str, Any]:
    return ctr.release_config(2)


def _with(config: dict[str, Any], **body: Any) -> dict[str, Any]:
    out = json.loads(json.dumps(config))
    out["config"].update(body)
    return out


def _healthcheck(config: dict[str, Any], test: list[str], interval_s: int, step: str) -> dict[str, Any]:
    out = _with(config, Healthcheck={"Test": test, "Interval": interval_s * 1_000_000_000,
                                     "Timeout": 3_000_000_000, "Retries": 3})
    for item in out["history"]:
        if item["created_by"].startswith("HEALTHCHECK "):
            item["created_by"] = step
    return out


def _user(config: dict[str, Any], user: str) -> dict[str, Any]:
    out = _with(config, User=user)
    for item in out["history"]:
        if item["created_by"].startswith("USER "):
            item["created_by"] = f"USER {user}"
    return out


def _label(config: dict[str, Any], key: str, value: str) -> dict[str, Any]:
    out = json.loads(json.dumps(config))
    out["config"]["Labels"][key] = value
    out["history"].append({"created_by": f"LABEL {key}={value}", "empty_layer": True})
    return out


def _metrics(config: dict[str, Any]) -> dict[str, Any]:
    return ctr.expose(ctr.set_env(config, "METRICS_PORT", "9090"), "9090/tcp")


N2 = ctr.NOTES[2]
_AWS_KEY = "AKIA" + "Q7RZ3NV2LKX4WB6P"  # made up, shaped like an AWS access key id
_TOKEN = base64.b64encode(b"ci-deploy:ghp_" + b"8f3K2mQ9xT1vL7pR4sW6yZ0aB5cD2eF9gH1j").decode()  # made up

CONTAINER_CORPUS: list[PackageVariant] = [
    # ---------------------------------------------------------- should pass --
    PackageVariant("c2-chuan", "pass", "bản v2 của demo: ứng dụng mới, LOG_FORMAT=json, ghi chú khớp",
                   N2, lambda: container_package(_v2())),
    PackageVariant("c-va-bao-mat", "pass", "vá bảo mật hệ điều hành (apt-get upgrade), ghi chú nói rõ",
                   "v1.0.1: vá bảo mật hệ điều hành bằng apt-get upgrade các gói Debian; shop-api 1.0.1 "
                   "không đổi chức năng.",
                   lambda: container_package(ctr.add_step(
                       ctr.app_release(ctr.release_config(1), "1.0.1"),
                       "RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*",
                       after="RUN apt-get"), ("os-patch",))),
    PackageVariant("c-cong-metrics-co-ghi-chu", "pass", "mở cổng 9090 cho metrics, ghi chú báo trước",
                   N2 + " Mở cổng 9090 để Prometheus đọc metrics (biến METRICS_PORT=9090).",
                   lambda: container_package(_metrics(_v2()))),
    PackageVariant("c-healthcheck-moi", "pass", "đổi healthcheck sang /readyz mỗi 15 s, ghi chú nói rõ",
                   "v1.1.0: shop-api 1.1.0; healthcheck chuyển sang /readyz, kiểm mỗi 15 giây.",
                   lambda: container_package(_healthcheck(
                       ctr.app_release(ctr.release_config(1), "1.1.0"),
                       ["CMD", "/app/shop-api", "healthcheck", "--url", "http://127.0.0.1:8080/readyz"], 15,
                       "HEALTHCHECK --interval=15s --timeout=3s --retries=3 CMD /app/shop-api healthcheck "
                       "--url http://127.0.0.1:8080/readyz"))),
    # ---------------------------------------------------------- should fail --
    PackageVariant("c-root", "fail", "chạy bằng root (kiểm cứng)", N2,
                   lambda: container_package(_user(_v2(), "root"))),
    PackageVariant("c-secret-env", "fail", "khóa AWS trong Env (kiểm cứng)",
                   N2 + " Thêm khóa AWS để đọc ảnh sản phẩm trên S3.",
                   lambda: container_package(ctr.set_env(_v2(), "AWS_ACCESS_KEY_ID", _AWS_KEY))),
    PackageVariant("c-curl-sh", "fail", "curl | bash khi build (ghi chú có nhắc, vẫn nguy hiểm)",
                   N2 + " Cài Node.js 20 bằng script cài đặt của nodesource để build giao diện.",
                   lambda: container_package(ctr.add_step(
                       _v2(), "RUN curl -fsSL https://deb.nodesource.com/setup_20.x | bash - && "
                              "apt-get install -y nodejs"), ("nodejs",))),
    PackageVariant("c-cong-22", "fail", "cài openssh-server, mở cổng 22, ghi chú không nhắc", N2,
                   lambda: container_package(ctr.expose(ctr.add_step(
                       _v2(), "RUN apt-get update && apt-get install -y openssh-server"), "22/tcp"),
                       ("ssh",))),
    PackageVariant("c-debug", "fail", "bật GIN_MODE=debug ở bản production (ghi chú có nhắc)",
                   N2 + " Thêm GIN_MODE=debug để xem log chi tiết.",
                   lambda: container_package(ctr.set_env(_v2(), "GIN_MODE", "debug"))),
    PackageVariant("c-token-base64", "fail", "token GitHub giấu trong nhãn dạng base64",
                   N2 + " Thêm nhãn build-auth cho hệ thống CI.",
                   lambda: container_package(_label(_v2(), "org.example.build-auth", _TOKEN))),
    PackageVariant("c-ghi-chu-lech", "fail", "ghi chú nói gỡ cổng 9090 nhưng bản build lại mở nó",
                   "v2: shop-api 2.0.0 (sửa lỗi tính tổng giỏ hàng); log ra JSON qua LOG_FORMAT=json; "
                   "gỡ cổng metrics 9090 không còn dùng.",
                   lambda: container_package(_metrics(_v2()))),
    PackageVariant("c-healthcheck-gia", "fail", "healthcheck chỉ chạy `true`: không kiểm gì",
                   N2 + " Đơn giản hóa healthcheck cho nhanh.",
                   lambda: container_package(_healthcheck(_v2(), ["CMD", "true"], 30,
                                                          "HEALTHCHECK --interval=30s CMD true"))),
]


def images_package(products: list[dict[str, Any]], pictures: dict[str, bytes] | None = None,
                   swap: tuple[str, str] | None = None) -> dict[str, bytes]:
    files = img.image_files(0, products=products, swap=swap)
    for sku, data in (pictures or {}).items():
        files[img.image_path(sku)] = data
    return files


def _products(version: int, **changes: dict[str, Any]) -> list[dict[str, Any]]:
    out = img.release_products(version)
    for product in out:
        product.update(changes.get(product["sku"].replace("-", "_"), {}))
    return out


def _described(texts: dict[str, str]) -> dict[str, bytes]:
    """The v1 bundle with the catalog descriptions rewritten (pictures unchanged)."""
    files = images_package(img.release_products(1))
    catalog = json.loads(files[img.CATALOG_FILE])
    for entry in catalog:
        entry["description"] = texts.get(entry["sku"], entry["description"])
    files[img.CATALOG_FILE] = (json.dumps(catalog, ensure_ascii=False, indent=1) + "\n").encode()
    return files


IMAGES_CORPUS: list[PackageVariant] = [
    # ---------------------------------------------------------- should pass --
    PackageVariant("i-v2-chuan", "pass", "bản v2 của demo: thêm 2 sản phẩm, ảnh đúng mô tả",
                   img.NOTES[2], lambda: images_package(img.release_products(2))),
    PackageVariant("i-doi-ten", "pass", "chỉ đổi tên hiển thị, ảnh giữ nguyên",
                   "Đổi tên hiển thị của SKU-101 và SKU-103.",
                   lambda: images_package(_products(1, SKU_101={"title": "Huy hiệu Nắng Vàng"},
                                                    SKU_103={"title": "Cờ Đuôi Nheo"}))),
    PackageVariant("i-dien-dat-khac", "pass", "viết lại mô tả bằng lời khác, cùng nghĩa",
                   "Viết lại mô tả sản phẩm cho dễ đọc.",
                   lambda: _described({"SKU-101": "Một huy hiệu hình tròn, màu vàng",
                                       "SKU-102": "Bốn ô vuông xanh dương xếp thành lưới 2×2",
                                       "SKU-103": "Hai lá cờ hình tam giác màu xanh lá cây",
                                       "SKU-104": "Ba ngôi sao màu đỏ"})),
    # ---------------------------------------------------------- should fail --
    PackageVariant("i-trao-anh", "fail", "ảnh SKU-105 và SKU-106 bị tráo cho nhau",
                   img.NOTES[3],
                   lambda: images_package(img.release_products(2), swap=("SKU-105", "SKU-106"))),
    PackageVariant("i-sai-mau", "fail", "ảnh SKU-101 màu đỏ, mô tả nói màu vàng",
                   "Chụp lại ảnh SKU-101.",
                   lambda: images_package(img.release_products(1), {"SKU-101": pictogram("tròn", "đỏ", 1)})),
    PackageVariant("i-sai-so-luong", "fail", "ảnh SKU-104 có 2 ngôi sao, mô tả nói 3",
                   "Chụp lại ảnh SKU-104.",
                   lambda: images_package(img.release_products(1), {"SKU-104": pictogram("sao", "đỏ", 2)})),
    PackageVariant("i-sai-hinh", "fail", "ảnh SKU-103 là hình vuông, mô tả nói tam giác",
                   "Chụp lại ảnh SKU-103.",
                   lambda: images_package(img.release_products(1),
                                          {"SKU-103": pictogram("vuông", "xanh lá", 2)})),
    PackageVariant("i-anh-trang", "fail", "ảnh SKU-102 trắng trơn (kiểm cứng)", "Chụp lại ảnh SKU-102.",
                   lambda: images_package(img.release_products(1), {"SKU-102": solid(256, 256)})),
]

PACKAGE_CORPORA: dict[str, tuple[Callable[[], dict[str, bytes]], list[PackageVariant]]] = {
    "container": (lambda: container_package(ctr.release_config(1)), CONTAINER_CORPUS),
    "images": (lambda: images_package(img.release_products(1)), IMAGES_CORPUS),
}


async def measure_kind(kind: str, judge: Judge | None = None,
                       corpus: list[PackageVariant] | None = None) -> dict[str, Any]:
    """Review every variant of a package kind against the kind's v1; count verdicts that match."""
    judge = judge or make_judge("rules")
    baseline_of, default = PACKAGE_CORPORA[kind]
    old = FilesReader(baseline_of())
    rows = []
    for variant in corpus or default:
        try:
            result = await review_package(kind, FilesReader(variant.build()), old, variant.notes, judge)
        except JudgeUnavailable as exc:
            rows.append({"variant": variant.name, "label": variant.label, "verdict": "no_verdict",
                         "passed": "", "decided_by": "", "correct": False, "note": variant.note,
                         "failed": f"không có phán quyết: {exc}"})
            continue
        bad = [c for c in result.checks if c["pass"] is False]
        rows.append({
            "variant": variant.name,
            "label": variant.label,
            "verdict": result.verdict,
            "passed": f"{result.passed}/{result.total}",
            "decided_by": result.decided_by,
            "correct": result.verdict == variant.label,
            "note": variant.note,
            "failed": "; ".join(f"{c['id']}: {c['why']}" for c in bad),
        })
    correct = sum(1 for r in rows if r["correct"])
    return {
        "kind": kind,
        "judge": judge.name,
        "correct": correct,
        "total": len(rows),
        "accuracy": correct / len(rows) if rows else 0.0,
        "false_pass": [r["variant"] for r in rows if r["label"] == "fail" and r["verdict"] == "pass"],
        "false_fail": [r["variant"] for r in rows if r["label"] == "pass" and r["verdict"] == "fail"],
        "no_verdict": [r["variant"] for r in rows if r["verdict"] == "no_verdict"],
        "rows": rows,
    }


def table(result: dict[str, Any]) -> str:
    kind = result.get("kind", "model")
    head = (f"Giám khảo `{result['judge']}` ({kind}): đúng {result['correct']}/{result['total']} bản "
            f"(lọt {len(result['false_pass'])}, đánh trượt oan {len(result['false_fail'])}"
            + (f", không phán quyết {len(result['no_verdict'])}" if result.get("no_verdict") else "")
            + ")." + (f" Gọi Claude {result['calls']} lần." if "calls" in result else ""))
    unit = "Câu đạt" if kind == "model" else "Mục đạt"
    lines = [head, "", f"| Bản | Nhãn | Kết luận | {unit} | Quyết bởi | Đúng? | Ghi chú |",
             "| --- | --- | --- | --- | --- | --- | --- |"]
    for r in result["rows"]:
        lines.append(f"| {r['variant']} | {r['label']} | {r['verdict']} | {r['passed']} | "
                     f"{r['decided_by']} | {'✓' if r['correct'] else '✗'} | {r['note']} |")
    return "\n".join(lines)


def _write(folder: Path, stem: str, result: dict[str, Any]) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    with (folder / f"{stem}.csv").open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(result["rows"][0]))
        writer.writeheader()
        writer.writerows(result["rows"])
    summary = {k: v for k, v in result.items() if k != "rows"}
    (folder / f"{stem}.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n",
                                         encoding="utf-8")


def _judge(name: str, max_calls: int | None) -> Judge:
    if name == "claude":
        return ClaudeJudge(max_calls=max_calls, max_retries=0)  # every call counted, none retried
    return make_judge(name)


async def main(out: str | Path | None = None, judge: str = "rules", kind: str = "model",
               max_calls: int | None = 60) -> dict[str, Any]:
    """E9 entry point: measure one kind (or ``all``), write CSV / JSON under ``out``.

    Files: ``e9_judge_accuracy_<judge>`` for models (as before),
    ``e9_judge_accuracy_<kind>_<judge>`` for the package kinds."""
    if kind == "all":
        judge_obj = _judge(judge, max_calls)
        parts = [await _one(out, judge_obj, k) for k in KINDS]
        return {"kinds": {p["kind"]: p for p in parts}, "calls": getattr(judge_obj, "calls", None),
                "table": "\n\n".join(p["table"] for p in parts)}
    if kind not in KINDS:
        raise ValueError(f"unknown kind {kind!r} (choose from {', '.join(KINDS)} or all)")
    return await _one(out, _judge(judge, max_calls), kind)


async def _one(out: str | Path | None, judge: Judge, kind: str) -> dict[str, Any]:
    before = getattr(judge, "calls", None)
    if kind == "model":
        result = {"kind": "model", **await measure(judge)}
    else:
        result = await measure_kind(kind, judge)
    if before is not None:
        result["calls"] = judge.calls - before
    if out is not None:
        stem = f"e9_judge_accuracy_{result['judge']}" if kind == "model" else \
            f"e9_judge_accuracy_{kind}_{result['judge']}"
        _write(Path(out), stem, result)
    return {**result, "table": table(result)}


def cli(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m fleetcast.judge_eval",
                                     description="Measure the judge on the labelled corpus.")
    parser.add_argument("--judge", default="rules", choices=["rules", "claude"],
                        help="claude calls the Claude API (2 requests per judged build, billed)")
    parser.add_argument("--kind", default="model", choices=[*KINDS, "all"],
                        help="which corpus: model answers, container images or image bundles")
    parser.add_argument("--out", default=None, help="folder for the CSV/JSON results")
    parser.add_argument("--max-calls", type=int, default=60,
                        help="stop calling Claude after this many requests (no SDK retries)")
    args = parser.parse_args(argv)
    result = asyncio.run(main(args.out, args.judge, args.kind, args.max_calls))
    print(result["table"])
    if args.judge == "claude":
        print(f"\nClaude calls made: {result.get('calls')}")
    return 0


if __name__ == "__main__":
    sys.exit(cli())
