"""Raft consensus for the 3-node origin (mechanism 2), written by the team.

DS4 §8.2.3 (pp. 477-479) and Ongaro & Ousterhout (2014), which DS4 cites:
leader election with randomized timeouts and terms (§5.4.4), log replication,
commit by majority of the current term, the election restriction (a candidate
must hold an up-to-date log) and a no-op entry at the start of every term so a
new leader learns which earlier entries are committed. There is no log
compaction: the log stays small (one entry per release step).

The state machine is a callback ``apply(index, command) -> result``; it must be
deterministic, because every node rebuilds its state by replaying the log.
"""

from __future__ import annotations

import asyncio
import json
import os
import random
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fleetcast.config import Timing
from fleetcast.eventlog import EventLog
from fleetcast.net.base import NetError, Network, RemoteError, pb
from fleetcast.util import canonical_json, sha256_hex, wait_event

MAX_BATCH = 64


class NotLeader(Exception):
    def __init__(self, leader_hint: str | None):
        super().__init__(f"not leader (hint: {leader_hint})")
        self.leader_hint = leader_hint or ""


class CommandRejected(Exception):
    """The command was committed but the state machine refused it."""


@dataclass
class Entry:
    term: int
    index: int
    command: dict[str, Any]

    def to_json(self) -> str:
        return canonical_json({"term": self.term, "index": self.index, "command": self.command})


# ------------------------------------------------------------- storage ----
class RaftStorage:
    """Persistent Raft state. The memory version survives simulated crashes."""

    def __init__(self) -> None:
        self.term = 0
        self.voted_for: str | None = None
        self.entries: list[Entry] = []

    def save_meta(self, term: int, voted_for: str | None) -> None:
        self.term, self.voted_for = term, voted_for

    def append(self, entries: list[Entry]) -> None:
        self.entries.extend(entries)

    def truncate_from(self, index: int) -> None:
        del self.entries[index - 1 :]


class FileRaftStorage(RaftStorage):
    def __init__(self, directory: str | Path):
        super().__init__()
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self.meta_path = self.directory / "raft-meta.json"
        self.log_path = self.directory / "raft-log.jsonl"
        if self.meta_path.exists():
            meta = json.loads(self.meta_path.read_text(encoding="utf-8"))
            self.term, self.voted_for = meta["term"], meta["voted_for"]
        if self.log_path.exists():
            with self.log_path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        raw = json.loads(line)
                    except json.JSONDecodeError:
                        break  # torn tail after a crash: drop it
                    self.entries.append(Entry(raw["term"], raw["index"], raw["command"]))

    def save_meta(self, term: int, voted_for: str | None) -> None:
        super().save_meta(term, voted_for)
        temp = self.meta_path.with_suffix(".tmp")
        with temp.open("w", encoding="utf-8") as handle:
            handle.write(json.dumps({"term": term, "voted_for": voted_for}))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, self.meta_path)

    def append(self, entries: list[Entry]) -> None:
        super().append(entries)
        with self.log_path.open("a", encoding="utf-8") as handle:
            for entry in entries:
                handle.write(entry.to_json() + "\n")
            handle.flush()
            os.fsync(handle.fileno())

    def truncate_from(self, index: int) -> None:
        super().truncate_from(index)
        temp = self.log_path.with_suffix(".tmp")
        with temp.open("w", encoding="utf-8") as handle:
            for entry in self.entries:
                handle.write(entry.to_json() + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, self.log_path)


# ---------------------------------------------------------------- node ----
class RaftNode:
    def __init__(
        self,
        node_id: str,
        peers: list[str],
        net: Network,
        storage: RaftStorage,
        apply: Callable[[int, dict[str, Any]], Any],
        timing: Timing,
        log: EventLog,
        seed: int | None = None,
    ):
        self.id = node_id
        self.peers = [peer for peer in peers if peer != node_id]
        self.net = net
        self.storage = storage
        self.apply_fn = apply
        self.timing = timing
        self.log = log
        self.rng = random.Random(seed)

        self.term = storage.term
        self.voted_for = storage.voted_for
        self.role = "follower"
        self.leader_id: str | None = None
        self.commit_index = 0
        self.last_applied = 0
        self.next_index: dict[str, int] = {}
        self.match_index: dict[str, int] = {}
        self.waiters: dict[int, tuple[int, asyncio.Future]] = {}
        self.leader_ready = False  # the leader's own no-op is applied
        self.on_leader_ready: list[Callable[[], None]] = []
        self.on_applied: list[Callable[[int, dict[str, Any], Any], None]] = []
        self.last_contact = 0.0  # loop time of the last valid AppendEntries
        # peer -> sequence number of the latest AppendEntries it answered in this term. A counter,
        # not a clock: Windows' loop clock ticks every ~15.6 ms, so a heartbeat sent just before
        # a partition could carry the same time as a later ReadIndex start and confirm it.
        self.heard: dict[str, int] = {}
        self._sent_seq = 0
        self.voted_at = -1e9  # loop time we last granted a real vote to another candidate
        self._deadline = 0.0
        self._kick: dict[str, asyncio.Event] = {}
        self._tasks: list[asyncio.Task] = []
        self._leader_tasks: list[asyncio.Task] = []
        self.running = False

    # -------------------------------------------------------------- helpers --
    @property
    def entries(self) -> list[Entry]:
        return self.storage.entries

    def last_index(self) -> int:
        return len(self.entries)

    def term_at(self, index: int) -> int:
        if index <= 0 or index > len(self.entries):
            return 0
        return self.entries[index - 1].term

    def majority(self) -> int:
        return (len(self.peers) + 1) // 2 + 1

    def _now(self) -> float:
        return asyncio.get_running_loop().time()

    def _reset_deadline(self) -> None:
        span = self.rng.uniform(self.timing.raft_election_min, self.timing.raft_election_max)
        self._deadline = self._now() + span

    def handlers(self) -> dict[str, Any]:
        return {
            "Raft/RequestVote": self.rpc_request_vote,
            "Raft/AppendEntries": self.rpc_append_entries,
        }

    # ------------------------------------------------------------ lifecycle --
    async def start(self) -> None:
        self.running = True
        self._reset_deadline()
        self._tasks.append(asyncio.ensure_future(self._ticker()))

    async def stop(self) -> None:
        self.running = False
        for task in self._tasks + self._leader_tasks:
            task.cancel()
        for task in self._tasks + self._leader_tasks:
            try:
                await task
            except (asyncio.CancelledError, Exception):  # noqa: BLE001
                pass
        self._tasks.clear()
        self._leader_tasks.clear()
        for _, future in self.waiters.values():
            if not future.done():
                future.set_exception(NotLeader(None))
        self.waiters.clear()

    async def _ticker(self) -> None:
        election: asyncio.Task | None = None
        while self.running:
            await asyncio.sleep(self.timing.raft_heartbeat / 3)
            if self.role != "leader" and self._now() >= self._deadline:
                if election is None or election.done():
                    election = asyncio.ensure_future(self._run_election())

    # -------------------------------------------------------------- terms --
    def _persist(self) -> None:
        self.storage.save_meta(self.term, self.voted_for)

    def _step_down(self, term: int, leader: str | None = None) -> None:
        was_leader = self.role == "leader"
        if term > self.term:
            self.term = term
            self.voted_for = None
            self._persist()
        self.role = "follower"
        self.leader_ready = False
        if leader is not None:
            self.leader_id = leader
        if was_leader:
            for task in self._leader_tasks:
                task.cancel()
            self._leader_tasks.clear()
            self.log.emit("raft_role", role="follower", term=self.term)

    # ------------------------------------------------------------ election --
    async def _pre_vote(self) -> bool:
        """Ask whether a majority would vote for us at term + 1, changing nobody's term.

        Pre-vote (Ongaro's thesis, section 9.6): a node that missed heartbeats because it was
        cut off or starved of CPU would otherwise raise its term and force the healthy leader
        to step down when it comes back. Seen on a 2-CPU Docker Desktop: dozens of terms in a
        few minutes, each costing the fleet a leaderless gap. Peers that still hear a leader
        say no, so the term stays put while the leader is alive.
        """
        request = pb.VoteRequest(term=self.term + 1, candidate=self.id, pre_vote=True,
                                 last_log_index=self.last_index(),
                                 last_log_term=self.term_at(self.last_index()))
        votes = 1
        if votes >= self.majority():
            return True

        async def ask(peer: str):
            try:
                return await self.net.call(self.id, peer, "Raft/RequestVote", request,
                                           self.timing.rpc_timeout)
            except (NetError, RemoteError):
                return None

        for coro in asyncio.as_completed([ask(peer) for peer in self.peers]):
            reply = await coro
            if reply is None:
                continue
            if reply.term > self.term + 1:
                self._step_down(reply.term)  # a real later term exists: catch up, no election
                return False
            if reply.granted:
                votes += 1
                if votes >= self.majority():
                    return True
        return False

    async def _run_election(self) -> None:
        try:
            await self._campaign()
        finally:
            if self.role != "leader":
                # Draw the next random timeout from the END of this attempt. Drawn only at its
                # start, a round that waited rpc_timeout for an unreachable peer (twice with
                # pre-vote) has already passed it, so two candidates restart in lockstep and
                # split the vote again and again (seen in test_partitioned_leader_...).
                self._reset_deadline()

    def _just_voted(self) -> bool:
        """We granted another candidate our vote less than an election timeout ago: let it win."""
        return self._now() - self.voted_at < self.timing.raft_election_min

    async def _campaign(self) -> None:
        self._reset_deadline()
        if self._just_voted():
            return  # this attempt was scheduled before we voted for someone else
        before = (self.term, self.voted_for)
        if not await self._pre_vote():
            self.log.emit("raft_prevote_denied", term=self.term + 1)
            return
        if (self.role == "leader" or (self.term, self.voted_for) != before or self._just_voted()
                or self._now() - self.last_contact < self.timing.raft_election_min):
            return  # while we asked, a leader turned up or we voted for another candidate
        self.term += 1
        self.role = "candidate"
        self.voted_for = self.id
        self.leader_id = None
        self._persist()
        self._reset_deadline()
        term = self.term
        self.log.emit("raft_election", term=term)
        request = pb.VoteRequest(
            term=term,
            candidate=self.id,
            last_log_index=self.last_index(),
            last_log_term=self.term_at(self.last_index()),
        )
        votes = 1
        if votes >= self.majority():
            self._become_leader()
            return

        async def ask(peer: str):
            try:
                return await self.net.call(
                    self.id, peer, "Raft/RequestVote", request, self.timing.rpc_timeout
                )
            except (NetError, RemoteError):
                return None

        for coro in asyncio.as_completed([ask(peer) for peer in self.peers]):
            reply = await coro
            if reply is None:
                continue
            if reply.term > self.term:
                self._step_down(reply.term)
                return
            if self.role != "candidate" or self.term != term:
                return
            if reply.granted:
                votes += 1
                if votes >= self.majority():
                    self._become_leader()
                    return

    def _become_leader(self) -> None:
        self.role = "leader"
        self.leader_id = self.id
        self.leader_ready = False
        for peer in self.peers:
            self.next_index[peer] = self.last_index() + 1
            self.match_index[peer] = 0
            self._kick[peer] = asyncio.Event()
        self.log.emit("raft_leader", term=self.term)
        noop = Entry(self.term, self.last_index() + 1, {"type": "noop", "term": self.term})
        self.storage.append([noop])
        for peer in self.peers:
            self._leader_tasks.append(asyncio.ensure_future(self._replicate(peer, self.term)))
        self._advance_commit()

    async def rpc_request_vote(self, request: pb.VoteRequest) -> pb.VoteReply:
        if request.pre_vote:
            my_last = self.last_index()
            up_to_date = request.last_log_term > self.term_at(my_last) or (
                request.last_log_term == self.term_at(my_last) and request.last_log_index >= my_last
            )
            leader_alive = self.role == "leader" or (
                self.leader_id is not None
                and self._now() - self.last_contact < self.timing.raft_election_min
            ) or self._just_voted()  # give the candidate we voted for time to win
            granted = request.term > self.term and up_to_date and not leader_alive
            return pb.VoteReply(term=self.term, granted=granted)  # no term, vote or timer change
        if request.term > self.term:
            self._step_down(request.term)
        my_last = self.last_index()
        up_to_date = request.last_log_term > self.term_at(my_last) or (
            request.last_log_term == self.term_at(my_last) and request.last_log_index >= my_last
        )
        granted = (
            request.term == self.term
            and self.voted_for in (None, request.candidate)
            and up_to_date
        )
        if granted:
            self.voted_for = request.candidate
            self.voted_at = self._now()
            self._persist()
            self._reset_deadline()
        # Observational only (dashboard story): elections are rare, so every answer is logged.
        self.log.emit("raft_vote", candidate=request.candidate, term=request.term, granted=granted)
        return pb.VoteReply(term=self.term, granted=granted)

    # --------------------------------------------------------- replication --
    async def _replicate(self, peer: str, term: int) -> None:
        kick = self._kick[peer]
        while self.running and self.role == "leader" and self.term == term:
            await wait_event(kick, self.timing.raft_heartbeat)
            kick.clear()
            while self.role == "leader" and self.term == term:
                more = await self._send_append(peer, term)
                if not more:
                    break

    async def _send_append(self, peer: str, term: int) -> bool:
        """One AppendEntries round. Returns True when more entries are waiting."""
        next_index = self.next_index.get(peer, self.last_index() + 1)
        prev = next_index - 1
        batch = self.entries[prev : prev + MAX_BATCH]
        request = pb.AppendRequest(
            term=term,
            leader=self.id,
            prev_log_index=prev,
            prev_log_term=self.term_at(prev),
            entries=[
                pb.LogEntry(term=e.term, index=e.index, command_json=canonical_json(e.command))
                for e in batch
            ],
            leader_commit=self.commit_index,
        )
        self._sent_seq += 1
        sent = self._sent_seq
        try:
            reply = await self.net.call(
                self.id, peer, "Raft/AppendEntries", request, self.timing.rpc_timeout
            )
        except (NetError, RemoteError):
            return False
        if reply.term > self.term:
            self._step_down(reply.term)
            return False
        if self.role != "leader" or self.term != term:
            return False
        self.heard[peer] = max(self.heard.get(peer, 0), sent)
        if reply.success:
            self.match_index[peer] = max(self.match_index.get(peer, 0), reply.match_index)
            self.next_index[peer] = self.match_index[peer] + 1
            self._advance_commit()
            return self.next_index[peer] <= self.last_index()
        self.next_index[peer] = max(1, min(next_index - 1, reply.conflict_index or next_index - 1))
        return True

    def _advance_commit(self) -> None:
        for index in range(self.last_index(), self.commit_index, -1):
            if self.term_at(index) != self.term:
                break  # only entries of the current term commit by counting (Raft §5.4.2)
            replicas = 1 + sum(1 for peer in self.peers if self.match_index.get(peer, 0) >= index)
            if replicas >= self.majority():
                first = self.commit_index + 1
                self.commit_index = index
                # Observational only (dashboard story): the followers that had acknowledged
                # these entries when the majority was reached.
                self.log.emit("raft_committed", index=index, first=first, term=self.term,
                              acked=sorted(p for p in self.peers if self.match_index.get(p, 0) >= index))
                self._apply_committed()
                for event in self._kick.values():
                    event.set()  # tell followers the new commit index promptly
                break

    async def rpc_append_entries(self, request: pb.AppendRequest) -> pb.AppendReply:
        if request.term < self.term:
            return pb.AppendReply(term=self.term, success=False)
        known = self.leader_id  # before stepping down, so a candidate that loses also reports its leader
        if request.term > self.term or self.role != "follower":
            self._step_down(request.term, request.leader)
        if known != request.leader:
            self.leader_id = request.leader
            self.log.emit("raft_follow", term=self.term, leader=request.leader)
        self._reset_deadline()
        self.last_contact = self._now()

        prev = request.prev_log_index
        if prev > self.last_index():
            return pb.AppendReply(term=self.term, success=False, conflict_index=self.last_index() + 1)
        if prev > 0 and self.term_at(prev) != request.prev_log_term:
            bad_term = self.term_at(prev)
            first = prev
            while first > 1 and self.term_at(first - 1) == bad_term:
                first -= 1
            return pb.AppendReply(term=self.term, success=False, conflict_index=first)

        new: list[Entry] = []
        for offset, raw in enumerate(request.entries):
            index = prev + 1 + offset
            if index <= self.last_index():
                if self.term_at(index) == raw.term:
                    continue
                if index <= self.commit_index:  # pragma: no cover - Raft guarantees this
                    raise RuntimeError("leader tried to overwrite a committed entry")
                self.storage.truncate_from(index)
            new = [
                Entry(r.term, prev + 1 + k, json.loads(r.command_json))
                for k, r in enumerate(request.entries)
                if prev + 1 + k >= index
            ]
            break
        if new:
            self.storage.append(new)
        match = prev + len(request.entries)
        if request.leader_commit > self.commit_index:
            self.commit_index = min(request.leader_commit, match)
            self._apply_committed()
        return pb.AppendReply(term=self.term, success=True, match_index=match)

    # --------------------------------------------------------------- apply --
    def _apply_committed(self) -> None:
        while self.last_applied < self.commit_index:
            self.last_applied += 1
            entry = self.entries[self.last_applied - 1]
            error: Exception | None = None
            result: Any = None
            try:
                result = self.apply_fn(entry.index, entry.command)
            except CommandRejected as exc:
                error = exc
            self.log.emit(
                "raft_commit",
                index=entry.index,
                term=entry.term,
                cmd=entry.command.get("type"),
                version=entry.command.get("version"),
                digest=sha256_hex(canonical_json(entry.command).encode())[:16],
                rejected=str(error) if error else None,
                result=result if isinstance(result, dict) else None,
            )
            waiter = self.waiters.pop(entry.index, None)
            if waiter is not None:
                term, future = waiter
                if not future.done():
                    if term != entry.term:
                        future.set_exception(NotLeader(self.leader_id))
                    elif error is not None:
                        future.set_exception(error)
                    else:
                        future.set_result((entry.index, result))
            for callback in list(self.on_applied):
                callback(entry.index, entry.command, result)
            if (
                entry.command.get("type") == "noop"
                and self.role == "leader"
                and entry.term == self.term
                and not self.leader_ready
            ):
                self.leader_ready = True
                for callback in list(self.on_leader_ready):
                    callback()

    # --------------------------------------------------------------- client --
    async def submit(self, command: dict[str, Any], timeout: float = 5.0) -> tuple[int, Any]:
        """Append a command; return (index, state-machine result) once applied."""
        if self.role != "leader":
            raise NotLeader(self.leader_id)
        entry = Entry(self.term, self.last_index() + 1, command)
        self.storage.append([entry])
        future: asyncio.Future = asyncio.get_running_loop().create_future()
        self.waiters[entry.index] = (entry.term, future)
        for event in self._kick.values():
            event.set()
        if not self.peers:
            self._advance_commit()
        try:
            return await asyncio.wait_for(future, timeout)
        except asyncio.TimeoutError as exc:
            self.waiters.pop(entry.index, None)
            raise NotLeader(self.leader_id) from exc

    async def read_index(self, timeout: float | None = None) -> int:
        """ReadIndex (Raft thesis §6.4): a linearizable read point, or NotLeader.

        The leader records its commit index, then needs a majority to answer an
        AppendEntries sent *after* that moment in its term. A leader cut off from
        the others (alive but partitioned, design review N10) cannot confirm and
        refuses, so a gateway never reads a stale "current version" from it.
        """
        if self.role != "leader" or not self.leader_ready:
            raise NotLeader(self.leader_id)
        term, index, start = self.term, self.commit_index, self._sent_seq
        deadline = self._now() + (timeout or self.timing.rpc_timeout * 2)
        for event in self._kick.values():
            event.set()
        while True:
            if self.role != "leader" or self.term != term:
                raise NotLeader(self.leader_id)
            acks = 1 + sum(1 for peer in self.peers if self.heard.get(peer, 0) > start)
            if acks >= self.majority():
                break
            if self._now() >= deadline:
                raise NotLeader(None)
            await asyncio.sleep(self.timing.raft_heartbeat / 5)
        while self.last_applied < index:
            await asyncio.sleep(self.timing.raft_heartbeat / 5)
        return index

    def caught_up(self) -> bool:
        """True when this node's applied state equals the full committed log it knows."""
        if self.role == "leader":
            return self.leader_ready and self.last_applied == self.commit_index
        recent = self._now() - self.last_contact < self.timing.raft_heartbeat * 3
        return recent and self.last_applied == self.commit_index
