"""Raft on the simulated network: election, replication, leader loss, random kills."""

import asyncio
import os
import random

from fleetcast.config import FAST
from fleetcast.eventlog import EventLog, LogSink
from fleetcast.net.sim import SimNetwork
from fleetcast.raft import NotLeader, RaftNode, RaftStorage

IDS = ["r1", "r2", "r3"]


class Cluster:
    def __init__(self, seed=0):
        self.net = SimNetwork(seed=seed)
        self.sink = LogSink()
        self.disks = {i: RaftStorage() for i in IDS}
        self.applied = {i: [] for i in IDS}
        self.nodes = {}
        self.seed = seed

    async def start(self, node_id):
        applied = self.applied[node_id] = []
        node = RaftNode(node_id, IDS, self.net, self.disks[node_id],
                        lambda index, cmd, a=applied: a.append((index, cmd)), FAST,
                        EventLog(node_id, self.sink), seed=hash((self.seed, node_id)))
        self.nodes[node_id] = node
        await self.net.serve(node_id, node.handlers())
        await node.start()

    async def stop(self, node_id):
        node = self.nodes.pop(node_id)
        await node.stop()
        await self.net.unserve(node_id)

    def leader(self):
        leaders = [n for n in self.nodes.values() if n.role == "leader"]
        return max(leaders, key=lambda n: n.term) if leaders else None

    async def wait_leader(self, timeout=5.0):
        deadline = asyncio.get_running_loop().time() + timeout
        while self.leader() is None:
            assert asyncio.get_running_loop().time() < deadline, "no leader"
            await asyncio.sleep(0.01)
        return self.leader()

    async def submit(self, value, timeout=5.0):
        deadline = asyncio.get_running_loop().time() + timeout
        while True:
            leader = await self.wait_leader()
            try:
                return await leader.submit({"type": "set", "value": value}, timeout=1.0)
            except NotLeader:
                assert asyncio.get_running_loop().time() < deadline
                await asyncio.sleep(0.05)


def test_election_replication_and_leader_failover(run):
    async def scenario():
        c = Cluster()
        for node_id in IDS:
            await c.start(node_id)
        first = await c.wait_leader()
        for value in range(5):
            await c.submit(value)
        await c.stop(first.id)
        second = await c.wait_leader()
        assert second.id != first.id and second.term > first.term
        await c.submit(99)
        await c.start(first.id)  # the old leader comes back as a follower and catches up
        await asyncio.sleep(0.5)
        values = [[cmd["value"] for _, cmd in c.applied[i] if cmd["type"] == "set"] for i in IDS]
        assert values[0] == values[1] == values[2] == [0, 1, 2, 3, 4, 99]
        for node_id in list(c.nodes):
            await c.stop(node_id)

    run(scenario())


def test_random_kills_never_lose_committed_entries(run):
    """Kill a random node many times while writing; every acknowledged write survives."""
    rounds = int(os.environ.get("FLEETCAST_RAFT_KILLS", "25"))

    async def scenario():
        rng = random.Random(7)
        c = Cluster(seed=7)
        for node_id in IDS:
            await c.start(node_id)
        acknowledged = []
        for step in range(rounds):
            index, _ = await c.submit(step)
            acknowledged.append(step)
            victim = rng.choice(IDS)
            if victim in c.nodes:
                await c.stop(victim)
                await asyncio.sleep(rng.uniform(0, 0.2))
                await c.start(victim)
        await asyncio.sleep(0.6)
        logs = [[cmd["value"] for _, cmd in c.applied[i] if cmd["type"] == "set"] for i in IDS]
        assert logs[0] == logs[1] == logs[2]  # same commands at the same positions
        # a write retried after a lost reply may appear twice; none may be missing
        assert list(dict.fromkeys(logs[0])) == acknowledged
        for node_id in list(c.nodes):
            await c.stop(node_id)

    run(scenario(), timeout=120)


def test_partitioned_leader_cannot_confirm_reads_or_commit(run):
    """A leader cut off from the others (alive, not crashed) still thinks it leads. ReadIndex
    must refuse on it, so a gateway never reads a stale current version from it (N10)."""

    async def scenario():
        c = Cluster(seed=3)
        for node_id in IDS:
            await c.start(node_id)
        await c.submit(1)
        old = c.leader()
        while not old.leader_ready:
            await asyncio.sleep(0.01)
        assert await old.read_index() >= 1  # healthy: confirmed
        others = [i for i in IDS if i != old.id]
        c.net.split([old.id], others)
        try:
            await old.read_index(timeout=0.3)
            raise AssertionError("an isolated leader confirmed a read")
        except NotLeader:
            pass
        try:
            await old.submit({"type": "set", "value": 2}, timeout=0.3)
            raise AssertionError("an isolated leader committed")
        except NotLeader:
            pass
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 15  # generous: other test processes may load the CPU
        while not any(c.nodes[i].role == "leader" and c.nodes[i].leader_ready for i in others):
            assert loop.time() < deadline, "the majority side elected nobody"
            await asyncio.sleep(0.01)
        new = next(c.nodes[i] for i in others if c.nodes[i].role == "leader")
        await new.submit({"type": "set", "value": 3}, timeout=1.0)
        assert await new.read_index() >= 3
        c.net.heal()
        deadline = loop.time() + 5
        while old.role == "leader" or old.commit_index < new.commit_index:
            assert loop.time() < deadline, "the old leader did not step down and catch up"
            await asyncio.sleep(0.01)
        # the uncommitted entry of the isolated leader was replaced, never applied
        assert [cmd.get("value") for _, cmd in c.applied[old.id] if cmd["type"] == "set"] == [1, 3]
        for node_id in list(c.nodes):
            await c.stop(node_id)

    run(scenario())


def test_delayed_and_reordered_messages_keep_logs_identical(run):
    """Large random jitter reorders AppendEntries/RequestVote; logs must still agree."""

    async def scenario():
        c = Cluster(seed=11)
        c.net.jitter = FAST.raft_heartbeat * 0.8  # messages overtake each other
        for node_id in IDS:
            await c.start(node_id)
        for value in range(30):
            await c.submit(value, timeout=10.0)
            if value % 10 == 9:
                victim = c.leader().id
                await c.stop(victim)
                await c.start(victim)
        # Equal lengths alone can be a pause before the new leader commits the last
        # entry; one more submit through the new leader commits everything before it.
        await c.submit(30, timeout=10.0)
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 5

        def settled() -> bool:
            return len({len(a) for a in c.applied.values()}) == 1 and all(
                any(cmd.get("value") == 30 for _, cmd in a) for a in c.applied.values())

        while not settled():
            assert loop.time() < deadline, {k: len(v) for k, v in c.applied.items()}
            await asyncio.sleep(0.02)
        logs = {node_id: [(i, cmd.get("value")) for i, cmd in a if cmd["type"] == "set"]
                for node_id, a in c.applied.items()}
        first = next(iter(logs.values()))
        assert all(log == first for log in logs.values())
        # every value is there; a retried submit may repeat one (FleetState drops repeats
        # by cmd_id, see test_units)
        assert {v for _, v in first} == set(range(31))  # nothing committed was lost
        for node_id in list(c.nodes):
            await c.stop(node_id)

    run(scenario(), timeout=60)


def test_a_follower_that_lost_contact_cannot_push_out_a_healthy_leader(run):
    """Pre-vote (thesis §9.6), found on a 2-CPU Docker Desktop: a starved or cut-off origin kept
    raising its term and forcing the healthy leader to step down. Now it must ask first, and the
    others, still hearing the leader, say no: same leader, same term after it comes back."""

    async def scenario():
        c = Cluster(seed=5)
        for node_id in IDS:
            await c.start(node_id)
        await c.submit(1)
        leader = c.leader()
        while not leader.leader_ready:
            await asyncio.sleep(0.01)
        term = leader.term
        lonely = next(i for i in IDS if i != leader.id)
        c.net.split([lonely], [i for i in IDS if i != lonely])
        await asyncio.sleep(FAST.raft_election_max * 6)  # many election timeouts on its side
        assert c.nodes[lonely].term == term  # pre-vote denied: it never raised its term
        c.net.heal()
        await asyncio.sleep(FAST.raft_election_max * 2)
        assert c.leader() is leader and leader.term == term
        await leader.submit({"type": "set", "value": 2}, timeout=1.0)
        for node_id in list(c.nodes):
            await c.stop(node_id)

    run(scenario())
