"""Reviewing a package that is not a model: container images, image bundles, other files.

A model release is graded by asking the trial room its eval questions
(:mod:`fleetcast.evalset`). The other kinds are reviewed from their files, which
the validator reads from the origin like any machine would (every chunk
re-hashed), plus the current version's files for a diff:

1. **collect** (no judge, no timeout): read the files, run the kind's *hard
   checks* (code, no AI) and build the judge's checklist items and text bundle.
   The policy and the checklist are constants of the validator's code
   (``POLICY`` and ``CHECKLIST`` of :mod:`fleetcast.container`,
   :mod:`fleetcast.imageset`, :mod:`fleetcast.fileset`), never read from the
   package.
2. **judge**: if every hard check passed, the judge marks every checklist item
   (``Judge.review``). A hard-check failure decides ``fail`` alone, without the
   judge, as for models.

Every item must pass (threshold 1.0). The result is an
:class:`fleetcast.evalset.Grade` so the validator signs and submits it the same
way, with ``checks`` = ``[{id, title, pass, why, by}]`` for the dashboard
(``pass`` is ``None`` for an item nobody graded).
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass, field
from typing import Any, Protocol

from fleetcast.descriptor import DEFAULT_KIND, DESCRIPTOR_FILE, parse_descriptor
from fleetcast.evalset import CaseResult, Grade
from fleetcast.judge import JudgeUnavailable, Mark, ReviewContext, ReviewItem
from fleetcast.util import canonical_json, sha256_hex

REVIEW_KINDS = ("container", "images", "files")


class PackageReader(Protocol):
    """Read access to one version's files (the validator reads them from the origin)."""

    def paths(self) -> list[str]: ...

    def size(self, path: str) -> int: ...

    def sha256(self, path: str) -> str: ...  # as recorded in the package manifest

    async def read(self, path: str) -> bytes: ...

    async def digest(self, path: str) -> str: ...  # SHA-256 of the bytes actually read


class FilesReader:
    """A package held in memory (tests, E9)."""

    def __init__(self, files: dict[str, bytes]):
        self.files = dict(files)

    def paths(self) -> list[str]:
        return sorted(self.files)

    def size(self, path: str) -> int:
        return len(self.files[path])

    def sha256(self, path: str) -> str:
        return sha256_hex(self.files[path])

    async def read(self, path: str) -> bytes:
        if path not in self.files:
            raise FileNotFoundError(path)
        return self.files[path]

    async def digest(self, path: str) -> str:
        return hashlib.sha256(await self.read(path)).hexdigest()


async def package_kind(reader: PackageReader) -> str:
    """The kind named by the descriptor (``model`` without one); DescriptorError if malformed."""
    if DESCRIPTOR_FILE not in reader.paths():
        return DEFAULT_KIND
    return str(parse_descriptor(await reader.read(DESCRIPTOR_FILE))["kind"])


# ------------------------------------------------------------------ results --
@dataclass
class Check:
    id: str
    title: str
    passed: bool | None  # None: not graded (hard checks already failed, or not sampled)
    why: str
    by: str  # hard_checks | judge

    def to_dict(self) -> dict[str, Any]:
        return {"id": self.id, "title": self.title, "pass": self.passed, "why": self.why,
                "by": self.by}


@dataclass
class Material:
    """What one review needs: hard-check results, the judge's items and shared context."""

    kind: str
    hard: list[Check]
    items: list[ReviewItem]
    context: ReviewContext
    extra: list[Check] = field(default_factory=list)  # e.g. catalog entries not sampled

    @property
    def hard_failed(self) -> list[Check]:
        return [c for c in self.hard if c.passed is False]


def _module(kind: str):
    from fleetcast import container, fileset, imageset

    modules = {"container": container, "images": imageset, "files": fileset}
    if kind not in modules:
        raise ValueError(f"no review for package kind {kind!r}")
    return modules[kind]


def spec_digest(kind: str) -> str:
    """SHA-256 of the kind's policy and checklist: the rules a verdict was made against."""
    module = _module(kind)
    return sha256_hex(canonical_json({"kind": kind, "policy": module.POLICY,
                                      "checklist": module.CHECKLIST}).encode())


async def collect(kind: str, new: PackageReader, old: PackageReader | None,
                  notes: str = "") -> Material:
    """Read the package, run the hard checks and build the judge's checklist."""
    return await _module(kind).collect(new, old, notes)


def _summary(checks: list[Check]) -> str:
    graded = [c for c in checks if c.passed is not None]
    passed = sum(1 for c in graded if c.passed)
    head = f"{passed}/{len(graded)} mục đạt (cần đạt tất cả)"
    bad = [c for c in graded if not c.passed]
    if not bad:
        return head + "."
    more = f" và {len(bad) - 3} mục khác" if len(bad) > 3 else ""
    return head + ". Trượt: " + "; ".join(f"{c.title} ({c.why})" for c in bad[:3]) + more + "."


def _grade(kind: str, checks: list[Check], judge: str, decided_by: str) -> Grade:
    graded = [c for c in checks if c.passed is not None]
    passed = sum(1 for c in graded if c.passed)
    verdict = "pass" if graded and passed == len(graded) else "fail"
    results = [CaseResult(c.id, c.passed is not False,
                          "skipped" if c.passed is None else ("hard" if c.by == "hard_checks" else "judge"),
                          c.why) for c in checks]
    return Grade(verdict, passed / len(graded) if graded else 0.0, passed, len(graded), 1.0,
                 _summary(checks), judge, decided_by, results, kind=kind,
                 checks=[c.to_dict() for c in checks])


def hard_fail(kind: str, check: Check) -> Grade:
    """A verdict decided before any review (bad descriptor, kind changed...)."""
    return _grade(kind, [check], "hard_checks", "hard_checks")


async def judge_material(material: Material, judge) -> Grade:
    """Hard checks decide alone; otherwise the judge marks every checklist item."""
    if material.hard_failed:
        skipped = [Check(i.id, i.title, None, "chưa chấm: kiểm cứng đã trượt", "judge")
                   for i in material.items]
        return _grade(material.kind, material.hard + skipped + material.extra, "hard_checks",
                      "hard_checks")
    marks: list[Mark] = await judge.review(material.kind, material.items, material.context) \
        if material.items else []
    by_id = {m.id: m for m in marks}
    if set(by_id) != {i.id for i in material.items}:
        raise JudgeUnavailable("judge did not mark every checklist item")
    judged = [Check(i.id, i.title, by_id[i.id].passed, by_id[i.id].why, "judge")
              for i in material.items]
    return _grade(material.kind, material.hard + judged + material.extra,
                  getattr(judge, "name", "judge"), "judge")


async def review_package(kind: str, new: PackageReader, old: PackageReader | None, notes: str,
                         judge) -> Grade:
    return await judge_material(await collect(kind, new, old, notes), judge)


def rule_marks(kind: str, items: list[ReviewItem], context: ReviewContext) -> list[Mark]:
    """The offline rules judge for a review kind (honest heuristics, no AI)."""
    if kind not in REVIEW_KINDS:
        raise JudgeUnavailable(f"the rules judge has no checklist for {kind!r} packages")
    return _module(kind).rule_marks(items, context)
