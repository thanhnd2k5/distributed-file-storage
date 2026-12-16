"""The replicated origin state: what every Raft node rebuilds from the log.

One source of truth for the whole fleet (the "single commit point", design review
issue 3): every version's lifecycle, the current version and the Raft index that
made it current, approvals with the baseline they were graded against, revocation
flags, live members and room leaders per room, quarantined machines, and the
readiness barrier (2PC) with its decision.

Lifecycle of a version (issue N1). Raft rejects every other step::

    uploaded -> trial -> approved -> committing -> current -> retired
        \\________\\__________\\___________\\-> dead (final)

At most one version is in flight (uploaded .. committing) at a time. A rollback is
a *new* version whose files equal an old one (issue N3), so the current version
only ever increases, and so does the Raft index of the command that set it.

``apply`` is deterministic: it reads only the command and the public keys, never
the clock or the network. Rejections raise ``CommandRejected`` so every node
rejects the same commands at the same index. A command may carry ``cmd_id``: a
repeated id returns the first result instead of applying twice (issue N10).
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any

from fleetcast.config import Bugs
from fleetcast.crypto import SignatureError, Verifier
from fleetcast.raft import CommandRejected
from fleetcast.util import canonical_json

IN_FLIGHT = ("uploaded", "trial", "approved", "committing")
FINAL = ("dead",)
# A rollback signed with the rollback key may only go back to one of this many versions that were
# current most recently (and are neither revoked nor dropped from retention).
RECENT_ROLLBACK = 3


def rollback_candidates(history: list[int], current: int, dead: set[int] | dict,
                        retained: set[int] | dict, recent: int = RECENT_ROLLBACK,
                        abandoned: set[int] | None = None) -> list[int]:
    """Versions a rollback may return to, newest first.

    Among the last ``recent`` versions that were current before the current one, those that are
    not revoked, were not themselves left by a person's rollback (``abandoned``: a version people
    already rolled back from is not "good"), and whose manifest is still retained (their chunks
    are still on the origins).
    """
    earlier: list[int] = []
    for version in reversed(history):
        version = int(version)
        if version == current or version in earlier:
            continue
        earlier.append(version)
        if len(earlier) == recent:
            break
    abandoned = abandoned or set()
    return [v for v in earlier if v not in dead and v in retained and v not in abandoned]


def rollback_targets_of(view: dict[str, Any]) -> list[int]:
    """``rollback_candidates`` from a state summary (``Origin/GetState``): what Raft would accept."""
    return rollback_candidates(
        [int(v) for v in view.get("history") or []], int(view.get("current") or 0),
        {int(v) for v in (view.get("deaths") or {})},
        {int(v) for v in (view.get("versions") or {})},
        abandoned={int(v) for v in view.get("abandoned") or []},
    )


def effective_manifest(version: int, info: dict[str, Any], manifest: dict[str, Any]) -> dict[str, Any]:
    """The manifest a version runs with. A version made by the ``rollback`` command carries the
    operator-signed manifest of the version it returns to (the rollback key never signs content):
    same files and chunks, under the new number and label."""
    if not info.get("rollback_of"):
        return manifest
    return {**manifest, "version": int(version), "label": info.get("label", f"v{version}"),
            "rollback_of": int(info["rollback_of"])}


@dataclass(frozen=True)
class Keys:
    """Who may sign what (issue N4): one Ed25519 key per role."""

    origin: Verifier  # attests committed entries (current version, revocations)
    operator: Verifier  # publish, manual approve, revoke
    validator: Verifier  # judge verdicts
    # Optional fourth role (the Telegram bot): a rollback to a recent good version and a
    # one-machine quarantine, nothing else. None = no such key configured.
    rollback: Verifier | None = None

    @classmethod
    def single(cls, verifier: Verifier) -> Keys:
        return cls(verifier, verifier, verifier)

    @classmethod
    def from_spec(cls, spec: Any, fallback_hex: str = "") -> Keys:
        """Keys named in the cluster spec. Missing role keys fall back to the origin key
        only in tests; ``runtime.build_node`` refuses a spec without all three."""
        origin = spec.public_key or fallback_hex
        rollback = getattr(spec, "rollback_public_key", "")
        return cls(
            Verifier(origin),
            Verifier(spec.operator_public_key or origin),
            Verifier(spec.validator_public_key or origin),
            Verifier(rollback) if rollback else None,
        )


class FleetState:
    def __init__(
        self,
        keys: Keys | Verifier,
        keep_versions: int = 3,
        bugs: Bugs = Bugs(),
        quarantine_after: int = 2,
        fleet: dict[str, list[str]] | None = None,
    ):
        self.keys = keys if isinstance(keys, Keys) else Keys.single(keys)
        # Configured machines per room (static config, the same on every node). With it,
        # a barrier needs enough participants: see ``quorum_problem``.
        self.fleet = {room: sorted(ids) for room, ids in (fleet or {}).items()}
        self.keep_versions = keep_versions
        self.bugs = bugs
        self.quarantine_after = max(1, quarantine_after)
        self.applied_index = 0
        self.versions: dict[int, dict[str, Any]] = {}
        self.manifests: dict[int, dict[str, Any]] = {}  # parsed, cached
        self.current = 0
        self.current_index = 0
        self.current_txid = ""
        self.trial = 0  # the version in flight once it reached the trial room
        self.trial_index = 0
        self.verdicts: dict[int, list[dict[str, Any]]] = {}
        self.approvals: dict[int, dict[str, Any]] = {}
        self.deaths: dict[int, dict[str, Any]] = {}
        self.groups: dict[str, dict[str, Any]] = {}
        self.quarantined: dict[str, int] = {}  # machine -> Raft index of the quarantine
        self.strikes: dict[str, int] = {}
        self.tpc: dict[str, dict[str, Any]] = {}
        self.history: list[int] = []  # versions that became current, in order
        self.seen: dict[str, Any] = {}  # cmd_id -> first result
        # Machines quarantined by a signed ``quarantine`` command (not by barrier strikes):
        # machine -> who asked (Telegram user id, alert id, which key signed).
        self.held: dict[str, dict[str, Any]] = {}
        # Versions a person rolled back *from* (``rollback`` command): never a rollback target.
        self.abandoned: set[int] = set()

    # ------------------------------------------------------------ queries --
    def latest_version(self) -> int:
        return max(self.versions, default=0)

    def lifecycle(self, version: int) -> str:
        info = self.versions.get(version)
        return info["state"] if info else ""

    def in_flight(self) -> int:
        for version in sorted(self.versions):
            if self.versions[version]["state"] in IN_FLIGHT:
                return version
        return 0

    def pending_versions(self) -> list[int]:
        """Uploaded and waiting for the trial room (at most one)."""
        return sorted(v for v, info in self.versions.items() if info["state"] == "uploaded")

    def open_tx(self, version: int | None = None) -> dict[str, Any] | None:
        for tx in self.tpc.values():
            if tx["state"] == "started" and (version is None or tx["version"] == version):
                return tx
        return None

    def live_members(self) -> list[str]:
        members: set[str] = set()
        for info in self.groups.values():
            members.update(info["live"])
        return sorted(members)

    def participants(self) -> list[str]:
        """Who must be ready before a commit: live and not quarantined."""
        return [m for m in self.live_members() if m not in self.quarantined]

    def quorum_problem(self, participants: list[str]) -> str:
        """Why these participants are too few for a barrier, or "" if they are enough.

        A barrier over an empty or tiny list would "commit" a version almost nobody has
        (a new leader cut off from the fleet sees every machine as gone). So it needs at
        least 2/3 of the configured machines and at least one in every room.
        """
        if not self.fleet:
            return "" if participants else "no participants"
        chosen = set(participants)
        total = sum(len(ids) for ids in self.fleet.values())
        need = -(-2 * total // 3)  # ceil(2/3 of the fleet)
        if len(chosen) < need:
            return f"{len(chosen)} participants, need at least {need} of {total}"
        empty = sorted(room for room, ids in self.fleet.items() if not chosen & set(ids))
        if empty:
            return f"no participant in room {', '.join(empty)}"
        return ""

    def rollback_targets(self) -> list[int]:
        return rollback_candidates(self.history, self.current, self.deaths, self.retained_versions(),
                                   abandoned=self.abandoned)

    def retained_versions(self) -> set[int]:
        alive_history = [v for v in self.history if v not in self.deaths]
        keep = set(alive_history[-self.keep_versions :])
        if self.current:
            keep.add(self.current)
        keep.update(v for v, info in self.versions.items() if info["state"] in IN_FLIGHT)
        return keep

    def garbage_chunks(self) -> set[str]:
        """Chunks only used by versions that left retention (never unknown chunks).

        Reference counting over manifests: a chunk shared with a kept version is
        never garbage, so revoking v3 removes only v3's own chunks (issue N6).
        """
        keep = self.retained_versions()
        kept: set[str] = set()
        dropped: set[str] = set()
        for version, manifest in self.manifests.items():
            (kept if version in keep else dropped).update(manifest["chunks"])
        return dropped - kept

    def retained_chunks(self) -> set[str]:
        chunks: set[str] = set()
        for version in self.retained_versions():
            if version in self.manifests:
                chunks.update(self.manifests[version]["chunks"])
        return chunks

    # -------------------------------------------------------------- apply --
    def apply(self, index: int, command: dict[str, Any]) -> Any:
        self.applied_index = index
        kind = command.get("type")
        handler = getattr(self, f"_apply_{kind}", None)
        if handler is None:
            raise CommandRejected(f"unknown command {kind}")
        cmd_id = command.get("cmd_id")
        if cmd_id and cmd_id in self.seen:
            first = self.seen[cmd_id]
            return {**first, "duplicate": True} if isinstance(first, dict) else first
        result = handler(index, command)
        if cmd_id:
            self.seen[cmd_id] = result
        return result

    @staticmethod
    def _verify(verifier: Verifier, signed: dict[str, Any] | None, kind: str) -> dict[str, Any]:
        try:
            return verifier.verify(signed, kind)
        except SignatureError as exc:
            raise CommandRejected(str(exc)) from exc

    def _move(self, version: int, state: str, index: int) -> None:
        info = self.versions[version]
        info["state"] = state
        info["state_index"] = index

    def _require_state(self, version: int, *allowed: str) -> str:
        state = self.lifecycle(version)
        if not state:
            raise CommandRejected(f"unknown v{version}")
        if state not in allowed:
            raise CommandRejected(f"v{version} is {state}, expected {' or '.join(allowed)}")
        return state

    def _apply_noop(self, index: int, command: dict[str, Any]) -> None:
        return None

    def _apply_create_version(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        manifest = self._verify(self.keys.operator, command["manifest"], "manifest")
        version = int(manifest["version"])
        if version <= self.latest_version():
            raise CommandRejected(f"version {version} is not newer than {self.latest_version()}")
        busy = self.in_flight()
        if busy:
            raise CommandRejected(f"v{busy} is still in flight ({self.lifecycle(busy)})")
        self.versions[version] = {
            "manifest": command["manifest"],
            "label": manifest.get("label", f"v{version}"),
            "index": index,
            "state": "uploaded",
            "state_index": index,
        }
        self.manifests[version] = manifest
        return {"version": version}

    def _apply_set_trial(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        version = int(command["version"])
        if self.trial == version and self.lifecycle(version) in IN_FLIGHT:
            # Idempotent: the leader loop and a manual approval may both ask for it.
            return {"version": version, "unchanged": True}
        self._require_state(version, "uploaded")
        self._move(version, "trial", index)
        self.trial = version
        self.trial_index = index
        return {"version": version}

    def _record_approval(self, index: int, version: int, doc: dict[str, Any], judge: str) -> None:
        baseline = int(doc.get("baseline", -1))
        if baseline != self.current:
            raise CommandRejected(
                f"stale approval: graded against v{baseline} but current is v{self.current}"
            )
        self.approvals[version] = {
            "index": index,
            "baseline": baseline,
            "judge": judge,
            "score": doc.get("score"),
        }
        self._move(version, "approved", index)

    def _apply_verdict(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        doc = self._verify(self.keys.validator, command["signed"], "verdict")
        version = int(doc["version"])
        self._require_state(version, "trial")
        record = {
            "index": index,
            **{k: doc.get(k) for k in ("verdict", "reason", "judge", "score", "passed", "total",
                                       "threshold", "baseline", "cases_digest")},
        }
        if doc["verdict"] == "pass":
            self._record_approval(index, version, doc, str(doc.get("judge", "judge")))
        elif doc["verdict"] == "fail":
            self._kill(index, version, f"{doc.get('judge', 'judge')}: {doc.get('reason', '')}",
                       "validator")
        else:
            raise CommandRejected(f"bad verdict {doc['verdict']}")
        self.verdicts.setdefault(version, []).append(record)
        return {"version": version, "verdict": doc["verdict"]}

    def _apply_approve(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        doc = self._verify(self.keys.operator, command["signed"], "approve")
        version = int(doc["version"])
        self._require_state(version, "trial")
        self._record_approval(index, version, doc, "operator")
        self.verdicts.setdefault(version, []).append(
            {"index": index, "verdict": "pass", "reason": doc.get("reason", "manual"),
             "judge": "operator", "baseline": doc.get("baseline")}
        )
        return {"version": version, "verdict": "pass"}

    def _kill(self, index: int, version: int, reason: str, by: str) -> None:
        self._move(version, "dead", index)
        self.deaths[version] = {"index": index, "reason": reason, "by": by}
        if self.trial == version:
            self.trial = 0
        for tx in self.tpc.values():
            if tx["version"] == version and tx["state"] == "started":
                tx.update(state="abort", decision_index=index, reason="revoked")

    def _apply_revoke(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        doc = self._verify(self.keys.operator, command["signed"], "revoke")
        version = int(doc["version"])
        if self.lifecycle(version) == "current":
            raise CommandRejected("cannot revoke the current version: publish a rollback version")
        self._require_state(version, *IN_FLIGHT, "retired")
        self._kill(index, version, str(doc.get("reason", "manual")), "operator")
        return {"version": version, "current": self.current}

    def _apply_tpc_start(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        version = int(command["version"])
        txid = command["txid"]
        if txid in self.tpc:
            raise CommandRejected(f"{txid} exists")
        allowed = ("approved", "trial") if "skip_approval" in self.bugs else ("approved",)
        before = self._require_state(version, *allowed)
        if self.open_tx() is not None:
            raise CommandRejected("another commit is open")
        participants = sorted(command["participants"])
        problem = self.quorum_problem(participants)
        if problem:
            raise CommandRejected(problem)
        self._move(version, "committing", index)
        self.tpc[txid] = {
            "txid": txid,
            "version": version,
            "participants": participants,
            "state": "started",
            "start_index": index,
            "decision_index": 0,
            "from_state": before,
            "reason": "",
        }
        return {"txid": txid, "version": version}

    def _apply_tpc_decide(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        """Decision and the new current version in ONE command: no gap between them."""
        txid = command["txid"]
        tx = self.tpc.get(txid)
        if tx is None or tx["state"] != "started":
            raise CommandRejected(f"{txid} is not open")
        version = tx["version"]
        decision = command["decision"]
        quarantined: list[str] = []
        if decision == "commit":
            self._require_state(version, "committing")
            if version <= self.current:
                raise CommandRejected("commit would move the fleet backwards")
            if self.current:
                self._move(self.current, "retired", index)
            self._move(version, "current", index)
            tx.update(state="commit", decision_index=index)
            self.current = version
            self.current_index = index
            self.current_txid = txid
            self.history.append(version)
            self.trial = 0
            for member in tx["participants"]:
                self.strikes.pop(member, None)
        elif decision == "abort":
            if self.lifecycle(version) == "committing":
                self._move(version, tx.get("from_state", "approved"), index)
            tx.update(state="abort", decision_index=index, reason=command.get("reason", ""))
            for member in sorted(set(command.get("blame", [])) & set(tx["participants"])):
                self.strikes[member] = self.strikes.get(member, 0) + 1
                if self.strikes[member] >= self.quarantine_after and member not in self.quarantined:
                    self.quarantined[member] = index
                    quarantined.append(member)
        else:
            raise CommandRejected(f"bad decision {decision}")
        return {"txid": txid, "decision": decision, "version": version,
                "quarantined": quarantined}

    def _apply_unquarantine(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        node = command["node"]
        if node not in self.quarantined:
            raise CommandRejected(f"{node} is not quarantined")
        del self.quarantined[node]
        self.strikes.pop(node, None)
        self.held.pop(node, None)
        return {"node": node}

    # ------------------------------------------------ rollback key (bot) --
    def _signed_by(self, signed: dict[str, Any] | None, kind: str,
                   roles: tuple[str, ...]) -> tuple[dict[str, Any], str]:
        """The document and the first role in ``roles`` whose key verifies it."""
        for role in roles:
            verifier = getattr(self.keys, role, None)
            if verifier is None:
                continue
            try:
                return verifier.verify(signed, kind), role
            except SignatureError:
                continue
        raise CommandRejected(f"{kind} is not signed by the {' or '.join(roles)} key")

    @staticmethod
    def _who(doc: dict[str, Any]) -> dict[str, Any]:
        """Who asked (Telegram user id and name, or the console), when, and for which alert."""
        return {k: doc.get(k) for k in ("by", "name", "alert_id", "request_id", "at") if k in doc}

    def _apply_rollback(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        """A rollback decided by a person (Telegram button or console): version latest+1 with
        the files of a recent good version. Signed by the rollback key (or the operator key).

        The rollback key cannot bring new content: the new version reuses the operator-signed
        manifest of ``to``, and ``to`` must be one of the last ``RECENT_ROLLBACK`` versions that
        were current, not revoked, still retained. ``from`` must be the current version, so a
        button pressed for an alert about an older version does nothing. A repeated
        ``request_id`` (two clicks, two people) is the same ``cmd_id``: applied once.
        """
        doc, role = self._signed_by(command.get("signed"), "rollback", ("rollback", "operator"))
        source, target = int(doc.get("from", -1)), int(doc.get("to", 0))
        if source != self.current:
            raise CommandRejected(f"stale rollback: asked from v{source} but current is v{self.current}")
        busy = self.in_flight()
        if busy:
            raise CommandRejected(f"v{busy} is still in flight ({self.lifecycle(busy)})")
        allowed = self.rollback_targets()
        if target not in allowed:
            listed = ", ".join(f"v{v}" for v in allowed) or "none"
            raise CommandRejected(f"v{target} is not one of the last {RECENT_ROLLBACK} good versions "
                                  f"(allowed: {listed})")
        version = self.latest_version() + 1
        label = f"v{version} (= v{target})"
        who = {**self._who(doc), "from": source, "signed_by": role}
        self.versions[version] = {
            "manifest": self.versions[target]["manifest"],  # operator-signed content of the target
            "label": label,
            "index": index,
            "state": "approved",  # its files were current before: no new grading
            "state_index": index,
            "rollback_of": target,
            "rollback": who,
        }
        self.manifests[version] = {**self.manifests[target], "version": version, "label": label,
                                   "rollback_of": target}
        self.trial = version
        self.trial_index = index
        self.approvals[version] = {"index": index, "baseline": self.current, "judge": "rollback",
                                   "score": None}
        self.verdicts.setdefault(version, []).append(
            {"index": index, "verdict": "pass", "reason": f"rollback to v{target}",
             "judge": "rollback", "baseline": self.current}
        )
        self.abandoned.add(source)
        return {"version": version, "to": target, "from": source, "label": label,
                "by": who.get("by"), "signed_by": role}

    def _apply_quarantine(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        """Take one machine out of service (the monitor saw only that machine answer wrong).

        Signed by the rollback key or the operator key. With the rollback key: one machine at a
        time, and never so many that the barrier would lose its quorum.
        """
        doc, role = self._signed_by(command.get("signed"), "quarantine", ("rollback", "operator"))
        node = str(doc.get("node", ""))
        machines = {m for ids in self.fleet.values() for m in ids} or set(self.live_members())
        if node not in machines:
            raise CommandRejected(f"{node or '?'} is not a fleet machine")
        if node in self.quarantined:
            raise CommandRejected(f"{node} is already quarantined")
        if role == "rollback":
            held = sorted(m for m, info in self.held.items()
                          if info.get("signed_by") == "rollback" and m in self.quarantined)
            if held:
                raise CommandRejected(f"the rollback key already holds {', '.join(held)} out of service")
            if self.fleet and self.live_members():
                problem = self.quorum_problem([m for m in self.participants() if m != node])
                if problem:
                    raise CommandRejected(f"quarantining {node} would stop releases: {problem}")
        self.quarantined[node] = index
        self.held[node] = {**self._who(doc), "index": index, "reason": str(doc.get("reason", "")),
                           "signed_by": role}
        return {"node": node, "index": index, "signed_by": role}

    def _apply_members(self, index: int, command: dict[str, Any]) -> dict[str, Any]:
        """Live list and room leader, decided by the Raft leader from machine beats (N2).

        The Raft index of this command orders assignments: a machine never follows
        an assignment older than one it has seen.
        """
        group = command["group"]
        live = sorted(command["live"])
        leader = command.get("leader", "")
        if leader and leader not in live:
            raise CommandRejected(f"room leader {leader} is not live")
        self.groups[group] = {"leader": leader, "live": live, "index": index}
        return {"group": group, "leader": leader, "live": live}

    # ------------------------------------------------------------- export --
    def summary(self) -> dict[str, Any]:
        keep = self.retained_versions()
        return {
            "applied_index": self.applied_index,
            "current": self.current,
            "current_index": self.current_index,
            "current_txid": self.current_txid,
            "trial": self.trial,
            "trial_index": self.trial_index,
            "versions": {
                str(v): {
                    "manifest": info["manifest"],
                    "label": info["label"],
                    "index": info["index"],
                    "state": info["state"],
                    "state_index": info["state_index"],
                    **{k: info[k] for k in ("rollback_of", "rollback") if k in info},
                }
                for v, info in self.versions.items()
                if v in keep
            },
            "lifecycle": {str(v): info["state"] for v, info in self.versions.items()},
            "known_versions": sorted(self.versions),
            "approvals": {str(v): r for v, r in self.approvals.items()},
            "verdicts": {str(v): records for v, records in self.verdicts.items()},
            "deaths": {str(v): r for v, r in self.deaths.items()},
            "groups": self.groups,
            "quarantined": self.quarantined,
            "strikes": self.strikes,
            "tpc": {
                txid: {k: tx[k] for k in ("version", "participants", "state", "start_index",
                                           "decision_index", "reason")}
                for txid, tx in self.tpc.items()
            },
            "history": self.history,
            **({"held": self.held} if self.held else {}),
            **({"abandoned": sorted(self.abandoned)} if self.abandoned else {}),
        }

    def summary_json(self) -> str:
        return canonical_json(self.summary())


def parse_summary(text: str) -> dict[str, Any]:
    return json.loads(text) if text else {}


def verify_current(view: dict[str, Any], origin: Verifier) -> bool:
    """A view's current version must carry the origin's attestation of its commit entry."""
    current = int(view.get("current", 0))
    if not current:
        return True
    proof = (view.get("proofs") or {}).get("current")
    try:
        doc = origin.verify(proof, "current")
    except SignatureError:
        return False
    return int(doc["version"]) == current and int(doc["raft_index"]) == int(view["current_index"])


def verified_deaths(view: dict[str, Any], origin: Verifier) -> dict[int, int]:
    """Revocation flags with a valid origin attestation: version -> Raft index."""
    out: dict[int, int] = {}
    proofs = (view.get("proofs") or {}).get("deaths", {})
    for version, record in (view.get("deaths") or {}).items():
        try:
            doc = origin.verify(proofs.get(version), "death")
        except SignatureError:
            continue
        if int(doc["version"]) == int(version) and int(doc["raft_index"]) == int(record["index"]):
            out[int(version)] = int(record["index"])
    return out
