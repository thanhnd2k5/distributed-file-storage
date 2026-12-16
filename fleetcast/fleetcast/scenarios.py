"""Reusable scripted runs: the release story and one trigger per pre-installed bug.

Used by tests, by experiment E7 and by scene 6 of the demo. Every function
returns the cluster's events so the checker can be run on them.
"""

from __future__ import annotations

import asyncio
from typing import Any

from fleetcast.checker import Report, check
from fleetcast.cluster import SimCluster, ask_many
from fleetcast.config import BUG_NAMES, MIB, Bugs, demo_spec
from fleetcast.judge import Judge, ScriptedJudge
from fleetcast.net.base import RemoteError, pb

WEIGHTS = 1 * MIB
CHUNK = 64 * 1024


def small_spec(**extra: Any):
    return demo_spec(timing="fast", chunk_size=CHUNK, **extra)


async def traffic_until(cluster: SimCluster, done, timeout: float = 20.0) -> int:
    sent = 0

    async def loop() -> None:
        nonlocal sent
        while not done():
            await ask_many(cluster, 4, 0.01)
            sent += 4

    await asyncio.wait_for(loop(), timeout)
    return sent


async def release_v1(cluster: SimCluster) -> None:
    await cluster.wait_leader()
    await cluster.wait_groups()
    try:
        await cluster.publish(cluster.demo_package(1, WEIGHTS), approve=True, notes="first release")
    except RemoteError as exc:
        # With the planted skip_approval bug the leader may open the barrier while v1 is
        # still in trial, so the operator's approval arrives too late. Only that case.
        if "skip_approval" not in cluster.bugs or "is committing" not in str(exc):
            raise
    await cluster.wait_active(1)
    await cluster.wait_gateways(1)


async def release_v2(cluster: SimCluster) -> None:
    await cluster.publish(cluster.demo_package(2, WEIGHTS), notes="v2: answers in Vietnamese")
    await traffic_until(cluster, lambda: all(p.active == 2 for p in cluster.peers.values()))
    await cluster.wait_gateways(2)


async def release_v3_bad(cluster: SimCluster) -> None:
    await cluster.publish(cluster.demo_package(3, WEIGHTS), notes="v3 build")
    await traffic_until(cluster, lambda: 3 in cluster.state().deaths)


async def finish(cluster: SimCluster, settle: float = 1.0) -> Report:
    await asyncio.sleep(settle)
    await cluster.snapshot_all()
    report = check(cluster.events(), cluster.spec.trial_group)
    await cluster.stop()
    return report


async def run_story(bugs: Bugs = Bugs(), judge: Judge | None = None) -> Report:
    """v1 -> v2 (approved) -> v3 (revoked) with one machine off during v3."""
    cluster = await SimCluster(small_spec(), bugs=bugs, judge=judge).start()
    await release_v1(cluster)
    await release_v2(cluster)
    await cluster.kill("C2")
    await release_v3_bad(cluster)
    await cluster.restart("C2")
    await cluster.wait_for(lambda: cluster.peers["C2"].active == 2 or "ignore_death_cert" in bugs,
                           10, "C2 catch-up")
    return await finish(cluster)


# ------------------------------------------------------------ bug triggers --
async def trigger_no_term_check(bugs: Bugs) -> Report:
    """A heartbeat naming an older room-leader assignment arrives late (a delayed message
    from a machine that led room B before Raft reassigned it)."""
    cluster = await SimCluster(small_spec(), bugs=bugs).start()
    await release_v1(cluster)
    victim = cluster.peers["B1"]
    stale = pb.HeartbeatMsg(sender="B2", group="B", leader="B2",
                            assign_index=max(victim.assign_index - 1, 1),
                            incarnation=cluster.peers["B2"].incarnation)
    await cluster.net.call("_replay", "B1", "Peer/Heartbeat", stale, 1.0)
    await asyncio.sleep(0.3)
    return await finish(cluster, settle=0.5)


async def trigger_no_rehash(bugs: Bugs) -> Report:
    """The room leader serves a corrupted chunk (bit flip on the wire / bad disk)."""
    cluster = await SimCluster(small_spec(), bugs=bugs).start()
    await release_v1(cluster)
    for info in cluster.state().groups.values():
        cluster.net.corrupt_next[info["leader"]] = 2  # room leaders serve the room first
    for origin in cluster.spec.origin_ids():
        cluster.net.corrupt_next[origin] = 1
    try:
        await release_v2(cluster)
    except TimeoutError:
        # With the bug a corrupted chunk is accepted; if it lands in the prompt file the
        # app on that machine cannot load v2 and never votes yes. The log is what matters.
        if "no_rehash" not in bugs:
            raise
    return await finish(cluster)


async def trigger_allow_downgrade(bugs: Bugs) -> Report:
    """A stale state message (captured while v1 was current) is delivered after v2."""
    cluster = await SimCluster(small_spec(), bugs=bugs).start()
    await release_v1(cluster)
    leader = cluster.leader()
    old_state, old_index = leader.view_json(), leader.state.applied_index
    await release_v2(cluster)
    # A genuine, signed "current = v1" from the past: only the Raft index tells it is old.
    await cluster.net.call(
        "_replay", "B1", "Peer/Notify",
        pb.NoticeMsg(sender=leader.id, state_json=old_state, applied_index=old_index), 1.0,
    )
    await asyncio.sleep(0.1)
    # snapshot right away: anti-entropy would later move B1 forward again
    await cluster.snapshot_all()
    report = check(cluster.events(), cluster.spec.trial_group)
    await cluster.stop()
    return report


async def trigger_ignore_death_cert(bugs: Bugs) -> Report:
    cluster = await SimCluster(small_spec(), bugs=bugs).start()
    await release_v1(cluster)
    await release_v2(cluster)
    await release_v3_bad(cluster)
    return await finish(cluster)


async def trigger_skip_approval(bugs: Bugs) -> Report:
    """The judge never answers; only a missing approval check lets v2 out."""
    cluster = await SimCluster(small_spec(), bugs=bugs, judge=ScriptedJudge(unavailable=True)).start()
    await release_v1(cluster)
    await cluster.publish(cluster.demo_package(2, WEIGHTS), notes="v2")
    try:
        await traffic_until(cluster, lambda: all(p.active == 2 for p in cluster.peers.values()),
                            timeout=4.0)
    except asyncio.TimeoutError:
        pass  # expected without the bug: v2 waits in the trial room
    return await finish(cluster, settle=0.3)


async def trigger_stale_gateway(bugs: Bugs) -> Report:
    """A gateway is cut off from every origin node while v2's barrier is open.

    With the bug (the old "degraded mode") it keeps answering from its last view, so
    requests that reach it after v2 was committed still get v1. Without it, its lease
    runs out, it cannot read again, and it refuses instead.
    """
    from fleetcast.demo_data import QUESTIONS
    from fleetcast.net.base import NetError, RemoteError

    cluster = await SimCluster(small_spec(), bugs=bugs).start()
    await release_v1(cluster)
    cut = sorted(cluster.gateways)[0]
    await cluster.publish(cluster.demo_package(2, WEIGHTS), notes="v2")
    await traffic_until(cluster, lambda: cluster.state().open_tx() is not None
                        or cluster.state().current == 2)
    for origin in cluster.spec.origin_ids():
        cluster.net.block(cut, origin)
    await traffic_until(cluster, lambda: all(p.active == 2 for p in cluster.peers.values()))
    for i in range(20):  # new sessions: no cookie that would make the gateway refuse anyway
        try:
            await cluster.ask(QUESTIONS[i % len(QUESTIONS)]["q"], gateway=cut, session=f"cut{i}")
        except (NetError, RemoteError):
            pass
        await asyncio.sleep(0.02)
    cluster.net.unblock_node(cut)
    return await finish(cluster)


TRIGGERS = {
    "no_term_check": (trigger_no_term_check, "I6"),
    "no_rehash": (trigger_no_rehash, "I2"),
    "allow_downgrade": (trigger_allow_downgrade, "I1"),
    "ignore_death_cert": (trigger_ignore_death_cert, "I3"),
    "skip_approval": (trigger_skip_approval, "I5"),
    "stale_gateway": (trigger_stale_gateway, "I7"),
}
assert set(TRIGGERS) == set(BUG_NAMES)


async def bug_matrix() -> list[dict[str, Any]]:
    """E7: every trigger with and without its bug; the checker must tell them apart."""
    rows = []
    for name, (trigger, invariant) in TRIGGERS.items():
        for enabled in (False, True):
            report = await trigger(Bugs.of(name) if enabled else Bugs())
            rows.append({
                "bug": name,
                "enabled": enabled,
                "expected_invariant": invariant,
                "caught": not report.ok(invariant),
                "all_ok": report.ok(),
                "violations": [f.message for f in report.findings][:3],
            })
    return rows
