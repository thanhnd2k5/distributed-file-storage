"""Validator service: grades a trial build against the eval set shipped in its
own package and sends a verdict *signed with the validator's own key* (N4) to
the Raft leader, which checks the signature before writing it to the log.

Loop (every ``sync_interval``, or at once when shadow traffic shows a trial):

1. read the Raft state; act only on a version whose lifecycle is ``trial`` and
   that has no verdict yet;
2. fetch ``eval/cases.json``, ``data/prices.json`` and ``model/prompt.txt`` of
   that version from the origin (every chunk re-hashed);
3. ask a trial-room app host every eval question (``shadow=True``: the answers
   never reach a user);
4. hard checks, then the judge (:func:`fleetcast.evalset.grade`);
5. sign ``{version, baseline, verdict, score, passed, total, threshold, reason,
   judge, cases_digest, view_index, ...}`` and submit it. ``baseline`` is the
   current version the grade was made against: the leader rejects a verdict
   whose baseline is no longer current, and the next round re-signs it.

A package whose ``fleetcast.json`` names another kind (``container``,
``images``, ``files``) is *reviewed from its files* instead of asked
(:mod:`fleetcast.review`): the validator reads the package (and the current
version's, for a diff) from the origin, runs the kind's hard checks, then the
judge's checklist (``Judge.review``). The trial room is not asked. The verdict
doc carries ``package_kind``; ``cases_digest`` is then the digest of the
validator's own policy and checklist for that kind.

Shadow pairs (mirrored user traffic) are only counted and smoke-checked here;
they are never sent to the judge, so no user question leaves the cluster.

A judge that cannot be reached or times out yields *no* verdict: the trial
stays in its room and the fleet keeps the current version. An outside service
failing can slow a release down but can never spread a bad one.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
from typing import Any

from fleetcast.config import ClusterSpec
from fleetcast.crypto import Signer
from fleetcast.descriptor import DEFAULT_KIND, DescriptorError
from fleetcast.evalset import (
    MIN_CASES,
    WHY,
    Context,
    EvalSet,
    EvalSetError,
    Grade,
    context_from_files,
    expected_answer,
    first_hard_failure,
    garbled,
    grade,
    hard_check,
    parse_eval_set,
)
from fleetcast.eventlog import EventLog, LogSink
from fleetcast.judge import JUDGES, BlockableJudge, Judge, JudgeUnavailable
from fleetcast.net.base import NetError, Network, RemoteError, control_handlers, pb
from fleetcast.origin_client import OriginClient, OriginUnavailable
from fleetcast.review import (
    REVIEW_KINDS,
    Check,
    Material,
    collect,
    hard_fail,
    judge_material,
    spec_digest,
)
from fleetcast.review import package_kind as read_kind
from fleetcast.state import effective_manifest, parse_summary
from fleetcast.util import raise_if_cancelled, sha256_hex, wait_event

EVAL_FILE = "eval/cases.json"
PRICES_FILE = "data/prices.json"
PROMPT_FILE = "model/prompt.txt"
KEEP_PAIRS = 8  # shadow pairs kept per version for the dashboard
ASK_PARALLEL = 2  # eval questions in flight at once (llama.cpp serves one at a time)


def _env_int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name) or default)
    except ValueError:
        return default


def manifest_of(view: dict[str, Any], version: int) -> dict[str, Any] | None:
    """The parsed manifest of ``version`` in a Raft state summary, or None."""
    info = (view.get("versions") or {}).get(str(version))
    if not info or not info.get("manifest"):
        return None
    signed = info["manifest"]
    body = signed.get("body", signed) if isinstance(signed, dict) else signed
    manifest = json.loads(body) if isinstance(body, str) else body
    return effective_manifest(version, info, manifest)


def trial_target(view: dict[str, Any]) -> tuple[int, int, dict[str, Any], str] | None:
    """(trial version, current version, manifest, notes) if a trial awaits a verdict."""
    trial = int(view.get("trial") or 0)
    if not trial or str(trial) in (view.get("deaths") or {}):
        return None
    info = (view.get("versions") or {}).get(str(trial))
    if not info or info.get("state", "trial") != "trial":
        return None
    if any(r.get("verdict") in ("pass", "fail") for r in (view.get("verdicts") or {}).get(str(trial), [])):
        return None
    manifest = manifest_of(view, trial)
    return trial, int(view.get("current") or 0), manifest, str(manifest.get("notes", ""))


def _expected(case: Any, ctx: Context | None) -> str:
    try:
        return expected_answer(case, ctx) if ctx is not None else str(case.expect)
    except (KeyError, ValueError, TypeError):
        return str(case.expect)


class OriginReader:
    """One version's files read from the origin (every chunk re-hashed): a PackageReader."""

    def __init__(self, service: "ValidatorService", manifest: dict[str, Any]):
        self.service = service
        self.entries = {e["path"]: e for e in manifest.get("files", [])}

    def _entry(self, path: str) -> dict[str, Any]:
        if path not in self.entries:
            raise FileNotFoundError(path)
        return self.entries[path]

    def paths(self) -> list[str]:
        return sorted(self.entries)

    def size(self, path: str) -> int:
        return int(self._entry(path)["size"])

    def sha256(self, path: str) -> str:
        return str(self._entry(path)["sha256"])

    async def read(self, path: str) -> bytes:
        return await self.service._read(self._entry(path))

    async def digest(self, path: str) -> str:
        """SHA-256 of the file's bytes, streamed chunk by chunk (a layer is never held whole)."""
        entry = self._entry(path)
        key = tuple(entry["chunks"])
        if key not in self.service.digests:
            total = hashlib.sha256()
            for digest in entry["chunks"]:
                total.update(await self.service._chunk(digest, path))
            self.service.digests[key] = total.hexdigest()
        return self.service.digests[key]


class ValidatorService:
    def __init__(self, spec: ClusterSpec, node_id: str, net: Network, sink: LogSink, judge: Judge,
                 signer: Signer | None = None):
        self.spec = spec
        self.id = node_id
        self.net = net
        self.timing = spec.timing_profile()
        self.log = EventLog(node_id, sink)
        self.judge = judge if isinstance(judge, BlockableJudge) else BlockableJudge(judge)
        self.signer = signer
        self.origin = OriginClient(node_id, net, spec.origin_ids(), self.timing)
        self.shadow: dict[int, dict[str, Any]] = {}
        self.packages: dict[int, tuple[EvalSet, Context]] = {}
        self.answers: dict[int, dict[str, str]] = {}
        self.grades: dict[int, Grade] = {}
        self.kinds: dict[int, str] = {}  # package kind of each version seen
        self.materials: dict[int, tuple[int, Material]] = {}  # review kinds: (baseline, material)
        self.digests: dict[tuple[str, ...], str] = {}
        self.decided: dict[int, dict[str, Any]] = {}
        self.last_error: dict[int, str] = {}
        self.stage: dict[int, str] = {}
        self.retry_at: dict[int, float] = {}
        self.kick = asyncio.Event()
        self.tasks: list[asyncio.Task] = []
        self.running = False
        # The validator's own settings, never the package's (a package cannot weaken its checks):
        # the smallest eval set it accepts and how many questions it asks at once.
        self.min_cases = max(1, _env_int("FLEETCAST_EVAL_MIN_CASES", MIN_CASES))
        self.ask_parallel = max(1, _env_int("FLEETCAST_EVAL_PARALLEL", ASK_PARALLEL))
        # Seconds one eval question may take on a trial host (0: the timing profile's judge limit).
        # The demo shares one llama among 12 machines: two answers at once took 16-30 s, a 30 s
        # limit cancelled them half-way and the same question started over on the next host
        # (a broken release took 2 minutes to fail instead of 20 s).
        self.ask_timeout = max(0, _env_int("FLEETCAST_EVAL_TIMEOUT", 0))
        # "Dừng sau giám khảo" (dashboard): with hold on, a graded verdict waits here, unsent,
        # until the operator continues. Only this service proposes verdicts, so a held verdict
        # lives in its memory, not in Raft: a Raft leader change while it waits changes nothing,
        # and on continue it goes to whichever node leads then (the leader drops a verdict for
        # a version that is no longer on trial, so a retry never records it twice).
        self.hold_on = False
        self.held: dict[str, Any] | None = None  # {version, verdict, passed, total, reason}
        self.released: set[int] = set()  # versions whose held verdict the operator let go
        self.asked_logged: set[tuple[int, str, str]] = set()  # (version, case, host) eval_asked

    # ------------------------------------------------------------- service --
    def handlers(self):
        controls = control_handlers(self.net, self.id, self.log)
        base_fault = controls["Control/SetFault"]

        async def set_fault(request):
            if request.judge:
                try:
                    self.use_judge(request.judge)
                except ValueError as exc:
                    return pb.Ack(ok=False, detail=str(exc))
            if request.judge_blocked:
                self.block_judge(request.judge_blocked > 0)
            if request.hold:
                self.set_hold(request.hold > 0)
            if request.release_verdict:
                released = self.release_hold()
                if released is None:
                    return pb.Ack(ok=False, detail="không có phán quyết nào đang chờ")
                return pb.Ack(ok=True, detail=f"v{released['version']}")
            if request.hold:
                return pb.Ack(ok=True)
            return await base_fault(request)

        return {
            "Validator/SubmitPair": self.rpc_submit_pair,
            "Validator/Status": self.rpc_status,
            "Control/SetFault": set_fault,
        }

    async def start(self) -> None:
        self.running = True
        self.log.emit("node_start", role="validator", judge=self.judge.name,
                      signs=self.signer is not None)
        await self.net.serve(self.id, self.handlers())
        self.tasks = [asyncio.ensure_future(self._loop())]

    async def stop(self) -> None:
        self.running = False
        for task in self.tasks:
            task.cancel()
        await asyncio.gather(*self.tasks, return_exceptions=True)
        await self.net.unserve(self.id)

    def block_judge(self, blocked: bool) -> None:
        """The demo fault: cut the network to a remote judge (the rules judge is unaffected)."""
        self.judge.blocked = blocked
        self.log.emit("judge_blocked", blocked=blocked)
        self.kick.set()

    def use_judge(self, kind: str) -> str:
        """Switch the judge live (``rules`` | ``claude`` | ``sim``); ValueError if unknown."""
        name = self.judge.use(kind)
        self.retry_at.clear()
        self.log.emit("judge_switched", judge=name)
        self.kick.set()
        return name

    def set_hold(self, on: bool) -> None:
        """Hold verdicts after the judge (``on``) or not. Switching it off releases a waiting
        verdict at once (the release goes on as if hold had never been on)."""
        if on != self.hold_on:
            self.hold_on = on
            self.log.emit("hold_set", on=on)
        if not on and self.held is not None:
            self._release("hold_off")

    def release_hold(self) -> dict[str, Any] | None:
        """The operator's "Tiếp": send the waiting verdict now. None if nothing waits."""
        if self.held is None:
            return None
        return self._release("operator")

    def _release(self, by: str) -> dict[str, Any]:
        held, self.held = self.held, None
        assert held is not None
        if by != "gone":
            self.released.add(int(held["version"]))
        self.log.emit("verdict_released", version=held["version"], verdict=held["verdict"], by=by)
        self.kick.set()
        return held

    # -------------------------------------------------------------- shadow --
    async def rpc_submit_pair(self, request: pb.PairMsg) -> pb.Ack:
        """Mirrored user traffic: counted and smoke-checked locally, never judged."""
        version = request.trial_version
        info = self.shadow.setdefault(version, {"count": 0, "smoke_fail": 0, "pairs": []})
        info["count"] += 1
        if not request.trial_answer.strip() or garbled(request.trial_answer):
            info["smoke_fail"] += 1
        if len(info["pairs"]) < KEEP_PAIRS:
            info["pairs"].append({
                "question": request.question,
                "current_version": request.current_version,
                "current_answer": request.current_answer,
                "trial_version": version,
                "trial_answer": request.trial_answer,
            })
        self.log.emit("pair_collected", version=version, count=info["count"])
        if version not in self.decided:
            self.kick.set()
        return pb.Ack(ok=True)

    # ---------------------------------------------------------------- loop --
    async def _loop(self) -> None:
        while self.running:
            self.kick.clear()
            try:
                await self._round()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # keep validating; the next round starts fresh
                self.log.emit("validator_error", error=f"{type(exc).__name__}: {exc}")
            raise_if_cancelled()
            await wait_event(self.kick, self.timing.sync_interval)

    async def _round(self) -> None:
        try:
            reply = await self.origin.get_state()
        except OriginUnavailable:
            return
        view = parse_summary(reply.state_json)
        target = trial_target(view)
        if self.held is not None and (target is None or target[0] != self.held["version"]):
            self._release("gone")  # revoked or decided meanwhile: nothing left to send
        if target is None:
            return
        version, baseline, manifest, notes = target
        if version in self.decided:
            return
        loop = asyncio.get_running_loop()
        if loop.time() < self.retry_at.get(version, 0.0):
            return
        result = self.grades.get(version)
        if result is not None and result.kind in REVIEW_KINDS and result.baseline != baseline:
            result = None  # a review is a diff against the current version: redo it
        if result is None:
            old = manifest_of(view, baseline) if baseline else None
            result = await self._grade(version, manifest, notes, baseline, old)
            if result is None:
                # Back off by half the judge's limit: a paid judge is not retried every second.
                # A trial room that has not loaded the version yet (or has not answered every
                # question) cost no judge call: ask it again soon, not 15 s later.
                if self.stage.get(version) == "asking":
                    wait = max(self.timing.sync_interval * 2, 0.5)
                else:
                    wait = max(self._judge_limit() / 2, 0.5)
                self.retry_at[version] = loop.time() + wait
                return
            self.grades[version] = result
        if self.hold_on and version not in self.released:
            if self.held is None:
                self.held = {"version": version, "verdict": result.verdict, "passed": result.passed,
                             "total": result.total, "reason": result.reason}
                self.log.emit("verdict_held", version=version, verdict=result.verdict,
                              passed=result.passed, total=result.total)
            return  # proposed to Raft only on continue (or when hold is switched off)
        await self._submit(version, baseline, result, reply.applied_index)

    def _judge_limit(self) -> float:
        """Seconds one grading may take: the timing profile's limit, raised for a real API judge."""
        return max(self.timing.judge_timeout, getattr(self.judge, "min_timeout", 0.0))

    async def _grade(self, version: int, manifest: dict[str, Any], notes: str, baseline: int = 0,
                     old: dict[str, Any] | None = None) -> Grade | None:
        try:
            kind = await self._kind(version, manifest)
        except DescriptorError as exc:
            self.kinds[version] = "unknown"
            self.stage[version] = "judged"
            self.log.emit("descriptor_invalid", version=version, error=str(exc))
            return hard_fail("unknown", Check("descriptor", "Mô tả gói (fleetcast.json) hợp lệ", False,
                                              str(exc), "hard_checks"))
        except (OriginUnavailable, NetError, RemoteError, ValueError) as exc:
            self._error(version, f"cannot read the package: {exc}")
            return None
        if kind != str(manifest.get("package_kind", kind)):
            self.stage[version] = "judged"
            return hard_fail(kind, Check("descriptor", "Mô tả gói khớp manifest", False,
                                         f"manifest ghi {manifest.get('package_kind')}, "
                                         f"fleetcast.json ghi {kind}", "hard_checks"))
        if kind in REVIEW_KINDS:
            return await self._review(version, kind, manifest, notes, baseline, old)
        try:
            eval_set, ctx = await self._package(version, manifest, notes)
        except EvalSetError as exc:
            self.log.emit("eval_set_invalid", version=version, error=str(exc))
            self.stage[version] = "judged"
            return Grade("fail", 0.0, 0, 0, 0.0, f"Gói không có bộ câu hỏi chấm hợp lệ: {exc}",
                         "hard_checks", "eval_set", [])
        except (OriginUnavailable, NetError, RemoteError, ValueError) as exc:
            self._error(version, f"cannot read the package: {exc}")
            return None
        answers = await self._ask(version, eval_set, ctx)
        if answers is None:
            return None
        self.stage[version] = "judging"
        self.log.emit("judge_start", version=version, cases=len(eval_set.cases), judge=self.judge.name,
                      judge_kind=self.judge.kind)
        try:
            result = await asyncio.wait_for(grade(eval_set, answers, self.judge, ctx),
                                            self._judge_limit())
        except (JudgeUnavailable, asyncio.TimeoutError) as exc:
            raise_if_cancelled()
            reason = str(exc) or "timeout"
            self.stage[version] = "no_verdict"
            self._error(version, reason)
            self.log.emit("judge_unavailable", version=version, error=reason, judge=self.judge.name)
            return None
        self.stage[version] = "judged"
        numbers = {c.id: n for n, c in enumerate(eval_set.cases, start=1)}
        for case_result in result.results:
            if case_result.stage == "judge":
                self.log.emit("eval_judged", version=version, case=case_result.id,
                              n=numbers.get(case_result.id, 0), ok=case_result.passed,
                              reason=case_result.why, judge_kind=self.judge.kind)
        self.log.emit(
            "judge_verdict", version=version, verdict=result.verdict, reason=result.reason,
            judge=result.judge, score=round(result.score, 4), passed=result.passed,
            total=result.total, decided_by=result.decided_by, judge_kind=self.judge.kind,
        )
        return result

    async def _kind(self, version: int, manifest: dict[str, Any]) -> str:
        if version not in self.kinds:
            self.kinds[version] = await read_kind(OriginReader(self, manifest))
        return self.kinds[version]

    async def _review(self, version: int, kind: str, manifest: dict[str, Any], notes: str,
                      baseline: int, old: dict[str, Any] | None) -> Grade | None:
        """Hard checks and the judge's checklist for a container / images / files package."""
        cached = self.materials.get(version)
        if cached is None or cached[0] != baseline:
            self.stage[version] = "reading"
            previous = None
            if old is not None and str(old.get("package_kind", DEFAULT_KIND)) == kind:
                previous = OriginReader(self, old)  # diff only against the same kind
            try:
                material = await collect(kind, OriginReader(self, manifest), previous, notes)
            except (OriginUnavailable, NetError, RemoteError, ValueError, FileNotFoundError) as exc:
                self._error(version, f"cannot read the package: {exc}")
                return None
            self.materials[version] = (baseline, material)
            self.log.emit("review_collected", version=version, kind=kind,
                          hard_failed=[c.id for c in material.hard_failed], items=len(material.items))
        material = self.materials[version][1]
        self.stage[version] = "judging"
        self.log.emit("judge_start", version=version, cases=len(material.items), judge=self.judge.name,
                      kind=kind)
        try:
            result = await asyncio.wait_for(judge_material(material, self.judge), self._judge_limit())
        except (JudgeUnavailable, asyncio.TimeoutError) as exc:
            raise_if_cancelled()
            reason = str(exc) or "timeout"
            self.stage[version] = "no_verdict"
            self._error(version, reason)
            self.log.emit("judge_unavailable", version=version, error=reason, judge=self.judge.name)
            return None
        result.baseline = baseline
        self.stage[version] = "judged"
        self.log.emit(
            "judge_verdict", version=version, verdict=result.verdict, reason=result.reason,
            judge=result.judge, score=round(result.score, 4), passed=result.passed,
            total=result.total, decided_by=result.decided_by, kind=kind,
        )
        return result

    async def _package(self, version: int, manifest: dict[str, Any],
                       notes: str) -> tuple[EvalSet, Context]:
        if version not in self.packages:
            files = {entry["path"]: entry for entry in manifest.get("files", [])}
            if EVAL_FILE not in files:
                raise EvalSetError(f"the package has no {EVAL_FILE}")
            eval_set = parse_eval_set(await self._read(files[EVAL_FILE]), self.min_cases)
            prompt = await self._read(files[PROMPT_FILE]) if PROMPT_FILE in files else None
            prices = await self._read(files[PRICES_FILE]) if PRICES_FILE in files else None
            self.packages[version] = (eval_set, context_from_files(eval_set, prompt, prices, notes))
        return self.packages[version]

    async def _chunk(self, digest: str, path: str) -> bytes:
        data = await self.origin.get_chunk(digest)  # home nodes first (origin_order)
        if sha256_hex(data) != digest:
            raise ValueError(f"chunk {digest[:12]} of {path} failed its hash check")
        return data

    async def _read(self, entry: dict[str, Any]) -> bytes:
        parts = [await self._chunk(digest, entry["path"]) for digest in entry["chunks"]]
        data = b"".join(parts)
        if sha256_hex(data) != entry["sha256"]:
            raise ValueError(f"{entry['path']} does not match its manifest hash")
        return data

    def trial_hosts(self) -> list[str]:
        return [n.id for n in self.spec.app_hosts()
                if self.spec.group_of(n.id) == self.spec.trial_group]

    async def _ask(self, version: int, eval_set: EvalSet,
                   ctx: Context | None = None) -> dict[str, str] | None:
        """Every eval answer from the trial room, or None (missing ones are asked next round).

        A ``fail_fast`` set stops asking at the first answer that fails a hard check: the
        answers so far are returned and :func:`grade` fails the version on them.
        """
        answers = self.answers.setdefault(version, {})
        hosts = self.trial_hosts()
        if not hosts:
            self._error(version, f"no app host in trial room {self.spec.trial_group}")
            return None
        if ctx is not None and first_hard_failure(eval_set, answers, ctx) is not None:
            return dict(answers)
        self.stage[version] = "asking"
        gate = asyncio.Semaphore(self.ask_parallel)
        timeout = float(self.ask_timeout) or max(self.timing.rpc_timeout * 4, self.timing.judge_timeout)
        stop = asyncio.Event()

        async def ask(index: int, case) -> None:
            async with gate:
                if stop.is_set():
                    return
                start = index % len(hosts)
                for host in hosts[start:] + hosts[:start]:
                    # One question on its way to the trial room (dashboard: "đang hỏi"). Logged
                    # once per host: while the host still downloads the version, every round
                    # asks again and gets WRONG_VERSION.
                    if (version, case.id, host) not in self.asked_logged:
                        self.asked_logged.add((version, case.id, host))
                        self.log.emit("eval_asked", version=version, case=case.id, n=index + 1,
                                      total=len(eval_set.cases), host=host, question=case.question,
                                      expected=_expected(case, ctx))
                    began = asyncio.get_running_loop().time()
                    try:
                        reply = await self.net.call(
                            self.id, host, "Peer/Serve",
                            pb.ServeRequest(request_id=f"eval-v{version}-{case.id}",
                                            question=case.question, version=version, shadow=True),
                            timeout,
                        )
                    except (NetError, RemoteError):
                        continue
                    if reply.version == version:
                        answers[case.id] = reply.answer
                        problems = hard_check(case, reply.answer, ctx) if ctx is not None else []
                        self.log.emit(
                            "eval_answered", version=version, case=case.id, n=index + 1, host=host,
                            answer=reply.answer[:600],
                            ms=round((asyncio.get_running_loop().time() - began) * 1000),
                            hard_ok=not problems, hard_reason=", ".join(WHY[p] for p in problems))
                        if ctx is not None and first_hard_failure(eval_set, {case.id: reply.answer},
                                                                  ctx) is not None:
                            stop.set()
                        return

        await asyncio.gather(*(ask(i, c) for i, c in enumerate(eval_set.cases) if c.id not in answers))
        total = len(eval_set.cases)
        self.log.emit("eval_answers", version=version, answered=len(answers), total=total,
                      **({"stopped": True} if stop.is_set() else {}))
        if stop.is_set():
            return dict(answers)
        if len(answers) < total:
            self._error(version, f"trial room answered {len(answers)}/{total} eval questions")
            return None
        return dict(answers)

    def verdict_doc(self, version: int, baseline: int, result: Grade, view_index: int) -> dict[str, Any]:
        eval_set = self.packages[version][0] if version in self.packages else None
        if result.kind in REVIEW_KINDS:
            digest = spec_digest(result.kind)
        else:
            digest = eval_set.digest if eval_set else ""
        return {
            "version": version,
            "package_kind": result.kind,
            "baseline": baseline,
            "verdict": result.verdict,
            "score": round(result.score, 4),
            "passed": result.passed,
            "total": result.total,
            "threshold": result.threshold,
            "reason": result.reason,
            "judge": result.judge,
            "decided_by": result.decided_by,
            "cases_digest": digest,
            "view_index": view_index,
            "failed": result.failed(),
            "validator": self.id,
        }

    async def _submit(self, version: int, baseline: int, result: Grade, view_index: int) -> None:
        if self.signer is None:
            self._error(version, "no validator key: verdict not sent")
            return
        doc = self.verdict_doc(version, baseline, result, view_index)
        signed = self.signer.sign("verdict", doc)
        try:
            ack = await self.origin.call_leader(
                "Origin/SubmitVerdict", pb.VerdictRequest(signed_json=json.dumps(signed))
            )
        except (OriginUnavailable, NetError, RemoteError) as exc:
            self._error(version, f"leader unreachable: {exc}")
            return
        if not ack.ok:
            # e.g. graded against a baseline that is no longer current: re-signed next round
            if self.last_error.get(version) != ack.detail:
                self.log.emit("verdict_rejected", version=version, detail=ack.detail)
            self._error(version, ack.detail)
            return
        self.stage[version] = "decided"
        self.decided[version] = {
            "verdict": result.verdict, "reason": result.reason, "judge": result.judge,
            "score": doc["score"], "passed": result.passed, "total": result.total,
            "threshold": result.threshold, "decided_by": result.decided_by, "baseline": baseline,
            "failed": doc["failed"], "detail": ack.detail,
            "kind": result.kind, "checks": self.checks(version, result),
        }
        self.last_error.pop(version, None)
        self.log.emit("verdict_submitted", version=version, verdict=result.verdict,
                      baseline=baseline, detail=ack.detail)

    def _error(self, version: int, message: str) -> None:
        self.last_error[version] = message

    def checks(self, version: int, result: Grade | None) -> list[dict[str, Any]]:
        """``[{id, title, pass, why, by}]`` for the dashboard, for every package kind."""
        if result is None:
            material = self.materials.get(version)
            if material is None:
                return []
            pending = [Check(i.id, i.title, None, "đang chờ giám khảo", "judge")
                       for i in material[1].items]
            return [c.to_dict() for c in material[1].hard + pending + material[1].extra]
        if result.checks:
            return list(result.checks)
        eval_set = self.packages[version][0] if version in self.packages else None
        questions = {c.id: c.question for c in eval_set.cases} if eval_set else {}
        return [{"id": r.id, "title": questions.get(r.id, r.id),
                 "pass": None if r.stage == "skipped" else r.passed, "why": r.why,
                 "by": "hard_checks" if r.stage in ("hard", "eval_set") else "judge"}
                for r in result.results]

    # -------------------------------------------------------------- status --
    def status(self) -> dict[str, Any]:
        versions = set(self.shadow) | set(self.answers) | set(self.decided) | set(self.last_error)
        evals = {}
        versions |= set(self.materials) | set(self.kinds)
        for version in sorted(versions):
            eval_set = self.packages[version][0] if version in self.packages else None
            result = self.grades.get(version)
            kind = self.kinds.get(version, DEFAULT_KIND)
            checks = self.checks(version, result)
            if kind in REVIEW_KINDS:
                answered = sum(1 for c in checks if c["pass"] is not None)
                total = len(checks)
            else:
                answered = len(self.answers.get(version, {}))
                total = len(eval_set.cases) if eval_set else 0
            evals[str(version)] = {
                "stage": self.stage.get(version, "waiting"),
                "answered": answered,
                "total": total,
                "results": [vars(r) for r in result.results] if result else [],
                "kind": kind,
                "checks": checks,
            }
        return {
            "hold": {"on": self.hold_on, "waiting": dict(self.held) if self.held else None},
            "judge": self.judge.name,
            "judge_kind": self.judge.kind,
            "judges": list(JUDGES),
            "remote": self.judge.remote,
            "blocked": self.judge.blocked,
            "signs": self.signer is not None,
            "pairs": {str(v): s["pairs"] for v, s in self.shadow.items()},
            "shadow": {str(v): {"count": s["count"], "smoke_fail": s["smoke_fail"]}
                       for v, s in self.shadow.items()},
            "eval": evals,
            "decided": {str(v): d for v, d in self.decided.items()},
            "errors": {str(v): e for v, e in self.last_error.items()},
        }

    async def rpc_status(self, request: pb.Empty) -> pb.ValidatorStatus:
        return pb.ValidatorStatus(status_json=json.dumps(self.status(), ensure_ascii=False))
