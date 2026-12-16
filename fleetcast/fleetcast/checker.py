"""Invariant checker: reads every JSONL log of a run and decides I1-I8.

The Raft index orders fleet-wide facts (design review N7). It is a sequence
number handed out by the leader, not a Lamport clock (DS4 §5.2): it says nothing
about when a request reached a gateway. So I7 uses wall time instead: every
process runs on one laptop (one clock), and events carry ``ts``. Fleet-wide facts
(approval, commit, revocation, room-leader assignment) come from the Raft log
(``raft_commit`` events, ordered by index), every event carries ``ri`` (the
index its node knew), and requests carry the index the gateway pinned them at.
Per-node order is the node's own ``seq``.

I1  Versions only go forward: a machine switches only to a larger Raft index
    and a larger version (a rollback is a new version, so no exception), and
    no client session ever sees its version go back ("mixed versions").
I2  Every stored chunk hashes to its name (log ground truth + end-of-run scan).
I3  Revocation flags hold: a machine that recorded one neither serves nor loads
    that version; no user request that *started* after the revocation (by Raft
    index) gets it; at the end no live machine holds or has it loaded.
I4  Within T seconds after the last fault was cleared, every live machine that
    is not quarantined runs the current version.
I5  Nothing is activated without approval: every commit and every readiness
    barrier follows an approval in Raft, users only get versions committed at or
    before the index their request was pinned to, and only the trial room
    loads a version for trial.
I6  Room leaders follow Raft: the assignment a machine follows never goes back
    and matches a membership entry in the log; all origin nodes apply the same
    command at each Raft index.
I7  Read latest (design review A4): a user request that reached a gateway after
    the commit of version v was committed is answered with v or newer. Requests
    that arrived before it (in flight during the switch) may still get the old
    version and are only counted.
I8  At most one Raft leader per term.

Each finding keeps the offending log line so the dashboard can show it.
"""

from __future__ import annotations

import json
import sys
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from fleetcast.eventlog import read_log_dir

NAMES = {
    "I1": "Không lùi phiên bản (máy và phiên người dùng)",
    "I2": "Khối đúng hash",
    "I3": "Tôn trọng cờ thu hồi",
    "I4": "Máy sống hội tụ về bản hiện hành sau lỗi cuối",
    "I5": "Chưa duyệt thì không kích hoạt",
    "I6": "Trưởng nhóm theo Raft, log Raft thống nhất",
    "I7": "Đọc mới nhất: hỏi sau lúc chốt thì nhận bản mới",
    "I8": "Mỗi nhiệm kỳ Raft nhiều nhất một leader",
}

FAULT_EVENTS = {"node_killed", "node_restarted", "partition", "heal", "fault_set", "slow",
                "judge_blocked", "isolate"}


@dataclass
class Finding:
    invariant: str
    message: str
    event: dict[str, Any] | None = None


@dataclass
class Report:
    findings: list[Finding] = field(default_factory=list)
    checked: dict[str, int] = field(default_factory=lambda: defaultdict(int))
    final_current: int = 0

    def add(self, invariant: str, message: str, event: dict[str, Any] | None = None) -> None:
        self.findings.append(Finding(invariant, message, event))

    def ok(self, invariant: str | None = None) -> bool:
        return not any(invariant in (None, f.invariant) for f in self.findings)

    def by_invariant(self) -> dict[str, list[Finding]]:
        out: dict[str, list[Finding]] = {name: [] for name in NAMES}
        for finding in self.findings:
            out[finding.invariant].append(finding)
        return out

    def to_dict(self) -> dict[str, Any]:
        groups = self.by_invariant()
        return {
            "final_current": self.final_current,
            "invariants": {
                name: {
                    "title": NAMES[name],
                    "ok": not groups[name],
                    "checked": self.checked.get(name, 0),
                    "violations": [
                        {"message": f.message, "event": f.event} for f in groups[name][:20]
                    ],
                    "violation_count": len(groups[name]),
                }
                for name in NAMES
            },
        }

    def text(self) -> str:
        lines = []
        for name, info in self.to_dict()["invariants"].items():
            mark = "PASS" if info["ok"] else "FAIL"
            lines.append(f"{mark} {name} {info['title']} (checked {info['checked']})")
            for violation in info["violations"][:5]:
                lines.append(f"     - {violation['message']}")
        return "\n".join(lines)


class RaftView:
    """Fleet-wide facts rebuilt from ``raft_commit`` events."""

    def __init__(self, events: list[dict[str, Any]], report: Report):
        by_index: dict[int, dict[str, Any]] = {}
        for event in events:
            if event["ev"] != "raft_commit":
                continue
            index = event["index"]
            known = by_index.get(index)
            if known is None:
                by_index[index] = event
            elif known["digest"] != event["digest"]:
                report.add("I6", f"Raft index {index} differs between {known['node']} and "
                                 f"{event['node']}", event)
            report.checked["I6"] += 1
        self.entries = [by_index[i] for i in sorted(by_index)]
        self.approval_index: dict[int, int] = {}
        self.commit_index: dict[int, int] = {}
        self.death_index: dict[int, int] = {}
        self.assignments: dict[int, tuple[str, str]] = {}  # index -> (group, leader)
        self.tpc_starts: list[dict[str, Any]] = []
        self.quarantined: set[str] = set()
        current = 0
        for entry in self.entries:
            if entry.get("rejected"):
                continue
            result = entry.get("result") or {}
            if result.get("duplicate"):
                continue
            cmd = entry.get("cmd")
            if cmd in ("verdict", "approve"):
                if result.get("verdict") == "pass":
                    self.approval_index.setdefault(result["version"], entry["index"])
                elif result.get("verdict") == "fail":
                    self.death_index.setdefault(result["version"], entry["index"])
            elif cmd == "revoke":
                self.death_index.setdefault(result["version"], entry["index"])
            elif cmd == "rollback":
                # A person's rollback: the new version carries an earlier current version's
                # files and is approved by the same entry that creates it.
                self.approval_index.setdefault(result["version"], entry["index"])
            elif cmd == "quarantine":
                self.quarantined.add(result.get("node"))
            elif cmd == "tpc_start":
                self.tpc_starts.append(entry)
            elif cmd == "tpc_decide":
                if result.get("decision") == "commit":
                    version = result["version"]
                    self.commit_index.setdefault(version, entry["index"])
                    current = version
                self.quarantined.update(result.get("quarantined") or [])
            elif cmd == "unquarantine":
                self.quarantined.discard(result.get("node"))
            elif cmd == "members":
                self.assignments[entry["index"]] = (result.get("group", ""),
                                                    result.get("leader", ""))
        self.current = current
        self.committed = set(self.commit_index)

    def committed_by(self, version: int, index: int) -> bool:
        """Was ``version`` committed at or before Raft index ``index``?"""
        at = self.commit_index.get(version)
        return at is not None and (not index or at <= index)


def check(events: list[dict[str, Any]], trial_group: str = "A",
          settle_window: float | None = None) -> Report:
    report = Report()
    raft = RaftView(events, report)
    report.final_current = raft.current

    per_node: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for event in events:
        per_node[event["node"]].append(event)
    for node_events in per_node.values():
        node_events.sort(key=lambda e: e["seq"])

    killed_last: dict[str, str] = {}
    last_fault = 0.0
    for event in events:
        if event["ev"] in FAULT_EVENTS:
            last_fault = max(last_fault, event["ts"])
    for event in per_node.get("harness", []):
        if event["ev"] == "node_killed":
            killed_last[event["target"]] = "killed"
        elif event["ev"] == "node_restarted":
            killed_last[event["target"]] = "alive"

    for node, node_events in per_node.items():
        assign_seen = 0
        last_switch_index = 0
        received_death: dict[int, int] = {}
        snapshot = None
        group = ""
        for event in node_events:
            ev = event["ev"]
            if ev == "node_start" and event.get("group"):
                group = event["group"]
            # ---- I1 (machines) ----
            if ev == "version_switch":
                report.checked["I1"] += 1
                src, dst, index = event["from"], event["to"], event.get("raft_index", 0)
                if dst < src or index <= last_switch_index:
                    report.add("I1", f"{node} went from v{src} to v{dst} at Raft index {index} "
                                     f"(previous switch at {last_switch_index})", event)
                last_switch_index = max(last_switch_index, index)
                # ---- I5 (activation needs a commit) ----
                report.checked["I5"] += 1
                if not raft.committed_by(dst, index):
                    report.add("I5", f"{node} activated v{dst}, not committed at index {index}",
                               event)
            # ---- I2 ----
            if ev == "chunk_stored":
                report.checked["I2"] += 1
                if not event.get("ok", True) or event.get("actual", event["hash"]) != event["hash"]:
                    report.add("I2", f"{node} stored chunk {event['hash'][:12]} whose bytes hash to "
                                     f"{str(event.get('actual'))[:12]}", event)
            # ---- I3 (local) ----
            if ev == "revocation_received":
                received_death[event["version"]] = event["seq"]
            if ev in ("serve", "app_load"):
                version = event["version"]
                report.checked["I3"] += 1
                if version in received_death and event["seq"] > received_death[version]:
                    report.add("I3", f"{node} used revoked v{version} after its flag ({ev})", event)
            # ---- I3 / I5 for user requests (by the request's start index) ----
            if ev == "serve" and not event.get("shadow"):
                version, index = event["version"], event.get("request_index", 0)
                report.checked["I5"] += 1
                if not raft.committed_by(version, index):
                    report.add("I5", f"{node} served v{version} to a user, not committed at "
                                     f"index {index}", event)
                death = raft.death_index.get(version)
                if death is not None and index >= death:
                    report.add("I3", f"{node} served revoked v{version} to a request started at "
                                     f"index {index} (revoked at {death})", event)
            # ---- I5 (trial isolation) ----
            if ev == "app_load" and event.get("role") == "trial" and group and group != trial_group:
                report.add("I5", f"{node} in room {group} loaded trial v{event['version']}", event)
            # ---- I6 (room leaders) ----
            if ev == "leader_follow":
                report.checked["I6"] += 1
                index = event["assign_index"]
                if index < assign_seen:
                    report.add("I6", f"{node} followed room leader {event['leader']} from Raft "
                                     f"index {index} after index {assign_seen}", event)
                recorded = raft.assignments.get(index)
                if recorded is not None and recorded[1] != event["leader"]:
                    report.add("I6", f"{node} followed {event['leader']} but Raft index {index} "
                                     f"assigned {recorded[1]}", event)
                assign_seen = max(assign_seen, index)
            if ev == "node_start":
                snapshot = None  # a restart invalidates an earlier snapshot
            if ev == "state_snapshot":
                snapshot = event
        if snapshot is not None and killed_last.get(node) != "killed":
            _check_snapshot(report, raft, node, snapshot, last_fault, settle_window)

    # ---- I1: sessions never see an older version; gateways never pin backwards ----
    sessions: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for event in events:
        if event["ev"] == "user_reply":
            sessions[event.get("session") or ""].append(event)
            report.checked["I5"] += 1
            if not raft.committed_by(event["version"], event.get("raft_index", 0)):
                report.add("I5", f"user received v{event['version']}, not committed at index "
                                 f"{event.get('raft_index')}", event)
            death = raft.death_index.get(event["version"])
            if death is not None and event.get("raft_index", 0) >= death:
                report.add("I3", f"user got revoked v{event['version']}", event)
    for session, replies in sessions.items():
        if not session:
            continue
        replies.sort(key=lambda e: e["ts"])
        best = 0
        for reply in replies:
            report.checked["I1"] += 1
            if reply["version"] < best:
                report.add("I1", f"session {session} saw v{reply['version']} after v{best} "
                                 "(mixed versions)", reply)
            best = max(best, reply["version"])
    for node, node_events in per_node.items():
        # A gateway pins its index when the question arrives and answers when a machine does: a slow
        # answer (a busy model) may be logged after a later question's, with the older pin. Pins are
        # compared in the order they were taken (pinned_at; arrived for logs from before it).
        replies = [e for e in node_events if e["ev"] == "user_reply"]
        replies.sort(key=lambda e: (e.get("pinned_at", e.get("arrived", e["ts"])), e["seq"]))
        pinned = 0
        for event in replies:
            if event.get("raft_index", 0) < pinned:
                report.add("I1", f"gateway {node} pinned index {event['raft_index']} after "
                                 f"{pinned}", event)
            pinned = max(pinned, event.get("raft_index", 0))

    _check_read_latest(report, raft, events)
    _check_one_leader_per_term(report, events)

    # ---- I5: approvals before every barrier and every commit ----
    for entry in raft.tpc_starts:
        report.checked["I5"] += 1
        version = (entry.get("result") or {}).get("version")
        approved_at = raft.approval_index.get(version)
        if approved_at is None or approved_at > entry["index"]:
            report.add("I5", f"readiness barrier for v{version} started at Raft index "
                             f"{entry['index']} without an approval before it", entry)
    return report


def _commit_times(raft: RaftView, events: list[dict[str, Any]]) -> list[tuple[float, int]]:
    """(wall time the commit entry was committed, version), oldest first.

    Taken from the leader's ``raft_committed`` (the moment a majority held it) or,
    without it, the first ``raft_commit`` (apply) of that index on any origin node.
    """
    by_index = {index: version for version, index in raft.commit_index.items()}
    first: dict[int, float] = {}
    for event in events:
        if event["ev"] == "raft_committed":
            low, high = event.get("first", event["index"]), event["index"]
            for index in by_index:
                if low <= index <= high:
                    first[index] = min(first.get(index, event["ts"]), event["ts"])
        elif event["ev"] == "raft_commit" and event.get("index") in by_index:
            index = event["index"]
            first[index] = min(first.get(index, event["ts"]), event["ts"])
    return sorted((ts, by_index[index]) for index, ts in first.items())


def _check_read_latest(report: Report, raft: RaftView, events: list[dict[str, Any]]) -> None:
    commits = _commit_times(raft, events)
    if not commits:
        return
    for event in events:
        if event["ev"] != "user_reply" or "arrived" not in event:
            continue
        newest = 0
        for ts, version in commits:
            if ts > event["arrived"]:
                break
            newest = max(newest, version)
        report.checked["I7"] += 1
        if event["version"] < newest:
            report.add("I7", f"{event['node']} answered v{event['version']} to a request that "
                             f"arrived after v{newest} was committed", event)


def _check_one_leader_per_term(report: Report, events: list[dict[str, Any]]) -> None:
    leaders: dict[int, set[str]] = defaultdict(set)
    for event in events:
        if event["ev"] == "raft_leader":
            leaders[event["term"]].add(event["node"])
    for term, nodes in sorted(leaders.items()):
        report.checked["I8"] += 1
        if len(nodes) > 1:
            report.add("I8", f"term {term} had {len(nodes)} leaders: {', '.join(sorted(nodes))}")


def _check_snapshot(report: Report, raft: RaftView, node: str, snapshot: dict[str, Any],
                    last_fault: float, settle_window: float | None) -> None:
    # ---- I2 end-of-run scan ----
    for digest in snapshot.get("bad_chunks", []):
        report.add("I2", f"{node} holds corrupted chunk {digest[:12]}", snapshot)
    # ---- I3 end state ----
    for version in raft.death_index:
        report.checked["I3"] += 1
        if version in snapshot.get("loaded", []):
            report.add("I3", f"{node} still has revoked v{version} loaded", snapshot)
        held = snapshot.get("exclusive_held", {}).get(str(version), 0)
        if held:
            report.add("I3", f"{node} still holds {held} chunks only used by revoked "
                             f"v{version}", snapshot)
    if raft.death_index and snapshot.get("orphans"):
        # The machine forgot a revoked manifest (e.g. restarted) but kept its chunks.
        report.checked["I3"] += 1
        report.add("I3", f"{node} holds {snapshot['orphans']} chunks of no known version "
                         "after a revocation", snapshot)
    # ---- I4 ----
    if snapshot.get("quarantined") or node in raft.quarantined:
        return  # Raft took it out of service until it catches up
    if settle_window is not None and snapshot["ts"] - last_fault < settle_window * 1000:
        return  # not decidable yet: the run ended inside the settle window
    report.checked["I4"] += 1
    if raft.current and snapshot.get("active") != raft.current:
        report.add("I4", f"{node} ended on v{snapshot.get('active')}, current is "
                         f"v{raft.current}", snapshot)


def check_dir(directory: str | Path, trial_group: str = "A",
              settle_window: float | None = None) -> Report:
    return check(read_log_dir(directory), trial_group, settle_window)


def main(argv: list[str] | None = None) -> int:
    argv = argv if argv is not None else sys.argv[1:]
    directory = argv[0] if argv else "logs"
    trial_group = argv[argv.index("--trial-group") + 1] if "--trial-group" in argv else "A"
    settle = float(argv[argv.index("--settle") + 1]) if "--settle" in argv else None
    report = check_dir(directory, trial_group, settle)
    print(report.text())
    if "--json" in argv:
        print(json.dumps(report.to_dict(), indent=2, ensure_ascii=False))
    return 0 if report.ok() else 1


if __name__ == "__main__":
    raise SystemExit(main())
