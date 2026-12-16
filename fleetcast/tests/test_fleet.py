"""Whole-fleet behaviour on the simulator (focused integration of mechanisms 1-12)."""

import asyncio

from fleetcast.cluster import SimCluster, ask_many
from fleetcast.config import MIB, Bugs
from fleetcast.judge import Judge, RuleJudge, ScriptedJudge
from fleetcast.scenarios import (
    WEIGHTS,
    release_v1,
    release_v2,
    run_story,
    small_spec,
    traffic_until,
)


def origin_bytes(cluster):
    return sum(e["bytes"] for e in cluster.events() if e["ev"] == "chunk_served")


def test_story_v1_v2_v3_passes_every_invariant(run):
    report = run(run_story(), timeout=90)
    assert report.ok(), report.text()
    assert report.final_current == 2


def test_origin_sends_about_one_copy_per_room_and_survives_room_leader_loss(run):
    async def scenario():
        spec = small_spec(peer_rate=4 * MIB)  # slow enough to kill a leader mid-way
        cluster = await SimCluster(spec).start()
        await cluster.wait_leader()
        await cluster.wait_groups()
        room_b = cluster.state().groups["B"]
        assert room_b["leader"] == "B3"  # Raft picks the highest machine that is not B4 (app)
        package = cluster.demo_package(1, 2 * MIB)
        await cluster.publish(package, approve=True)
        await asyncio.sleep(0.15)
        await cluster.kill("B3")  # room B's leader dies during the transfer
        await cluster.wait_active(1, timeout=30)
        sent = origin_bytes(cluster)
        size = package.manifest["total_bytes"]
        assert sent <= 4.5 * size, sent / size  # ~3 copies, plus what B3 had not shared
        reassigned = cluster.state().groups["B"]
        assert reassigned["leader"] == "B2" and reassigned["index"] > room_b["index"]
        assert cluster.peers["B1"].leader == "B2"
        assert cluster.peers["B1"].assign_index == reassigned["index"]
        await cluster.stop()

    run(scenario())


def test_raft_owns_room_membership_split_room_and_cut_off_leader(run):
    """No bully: a split room keeps one live list in Raft; a room leader cut off from the
    origin is replaced and learns it from its own room's heartbeats (N2)."""

    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_groups()
        leaders = {g: info["leader"] for g, info in cluster.state().groups.items()}
        assert leaders == {"A": "A3", "B": "B3", "C": "C3"}  # never the assistant host
        cluster.split_group("A", ["A1", "A2"])
        await asyncio.sleep(1.0)
        room_a = cluster.state().groups["A"]
        assert room_a["live"] == ["A1", "A2", "A3", "A4"] and room_a["leader"] == "A3"
        assert {p.leader for p in cluster.peers.values() if p.group == "A"} == {"A3"}
        cluster.heal()
        for origin in cluster.spec.origin_ids():  # A3 can reach its room, not the origin
            cluster.net.block("A3", origin)
        await cluster.wait_for(lambda: cluster.state().groups["A"]["leader"] == "A2", 5,
                               "Raft replaces the cut-off room leader")
        await cluster.wait_for(lambda: cluster.peers["A3"].leader == "A2", 5,
                               "A3 hears it was replaced")
        assert any(e["ev"] == "leader_stepped_down" and e["node"] == "A3" for e in cluster.events())
        cluster.heal()
        await cluster.stop()

    run(scenario())


def test_slow_machine_is_quarantined_and_the_fleet_moves_on(run):
    """Readiness barrier: a timeout aborts and retries; after K aborts the slow machine is
    quarantined (serves nobody), the rest commit, it catches up and is let back (issue 4)."""

    async def scenario():
        spec = small_spec(timing_overrides={"prepare_window": 0.8, "tpc_retry_backoff": 0.1})
        cluster = await SimCluster(spec).start()
        await release_v1(cluster)
        c1 = cluster.peers["C1"]
        c1._schedule = lambda: None  # C1 is alive but cannot download (full or slow disk)
        await cluster.publish(cluster.demo_package(2, WEIGHTS), approve=True)
        await cluster.wait_for(lambda: "C1" in cluster.state().quarantined, 20, "quarantine")
        others = [p for p in cluster.peers if p != "C1"]
        await cluster.wait_active(2, timeout=20, nodes=others)
        assert cluster.state().current == 2
        await cluster.wait_gateways(2)
        replies = await ask_many(cluster, 12)
        assert all(r is not None and r.version == 2 for r in replies)
        del c1._schedule  # the disk is fixed: C1 catches up by anti-entropy
        await cluster.wait_for(lambda: "C1" not in cluster.state().quarantined, 20, "release")
        assert cluster.peers["C1"].active == 2
        from fleetcast.scenarios import finish

        report = await finish(cluster, settle=0.3)
        assert report.ok(), report.text()

    run(scenario(), timeout=90)


def test_fleet_recovers_when_most_machines_were_quarantined(run):
    """Quarantine is lifted by a later commit, and a commit needs 2/3 of the fleet: when most
    machines were quarantined at once (a release far slower than the barrier), the leader lifts
    the quarantine of the machines that still beat instead of waiting forever."""

    async def scenario():
        spec = small_spec(timing_overrides={"tpc_retry_backoff": 0.1})
        cluster = await SimCluster(spec).start()
        await release_v1(cluster)
        stuck = [p for p in cluster.peers if not p.endswith("4")]
        for origin in cluster.origins.values():  # as if two slow barriers had blamed them all
            for node in stuck:
                origin.state.quarantined[node] = origin.state.applied_index
        await cluster.publish(cluster.demo_package(2, WEIGHTS), approve=True)
        await cluster.wait_active(2, timeout=40)
        assert cluster.state().current == 2
        assert not cluster.state().quarantined
        lifted = [e for e in cluster.events() if e.get("ev") == "quarantine_lifted"]
        assert any(e.get("reason") == "quorum" for e in lifted)

    run(scenario(), timeout=90)


def test_zero_mixed_replies_while_switching_and_raft_leader_dies_mid_2pc(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await release_v1(cluster)
        await cluster.publish(cluster.demo_package(2, WEIGHTS), notes="v2")
        replies = []
        killed = []

        async def kill_during_2pc():
            await cluster.wait_for(lambda: cluster.state().open_tx() is not None, 15, "2PC start")
            leader = cluster.leader()
            killed.append(leader.id)
            await cluster.kill(leader.id)

        killer = asyncio.ensure_future(kill_during_2pc())
        while not all(p.active == 2 for p in cluster.peers.values()):
            replies += await ask_many(cluster, 4, 0.005)
        await killer
        await cluster.wait_gateways(2)
        replies += await ask_many(cluster, 8)
        answered = [r for r in replies if r is not None]
        versions = [r.version for r in answered]
        assert set(versions) <= {1, 2} and versions[-1] == 2
        assert killed and killed[0] not in cluster.origins
        tx = [t for t in cluster.state().tpc.values() if t["version"] == 2]
        assert tx[-1]["state"] == "commit"
        from fleetcast.scenarios import finish

        report = await finish(cluster, settle=0.3)
        # I1 now covers sessions: no session (they alternate gateways) saw v2 then v1
        assert report.ok(), report.text()

    run(scenario(), timeout=90)


def test_blocked_judge_keeps_the_trial_in_its_room(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await release_v1(cluster)
        cluster.block_judge(True)
        await cluster.publish(cluster.demo_package(2, WEIGHTS), notes="v2")
        await ask_many(cluster, 40, 0.02)
        state = cluster.state()
        assert state.trial == 2 and state.current == 1 and 2 not in state.approvals
        assert all(p.active == 1 for p in cluster.peers.values())
        assert cluster.peers["A4"].app.loaded() >= {1, 2}  # loaded in the trial room only
        assert 2 not in cluster.peers["B4"].app.loaded()
        cluster.block_judge(False)  # the network comes back: the release continues
        await traffic_until(cluster, lambda: all(p.active == 2 for p in cluster.peers.values()))
        await cluster.stop()

    run(scenario(), timeout=90)


def test_resumable_upload_sends_only_missing_chunks(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_leader()
        package = cluster.demo_package(1, WEIGHTS)
        half = package.hashes[: len(package.hashes) // 2]
        from fleetcast.net.base import pb

        for digest in half:  # an earlier upload broke halfway
            for node in ("origin-1", "origin-2"):
                await cluster.net.call("_client", node, "Origin/PutChunk",
                                       pb.PutChunkRequest(hash=digest, data=package.chunk(digest)), 2)
        result = await cluster.publish(package, approve=True)
        assert result.skipped_chunks == len(half)
        assert result.sent_chunks == 2 * (len(package.hashes) - len(half))
        await cluster.stop()

    run(scenario())


def test_v2_download_is_only_the_changed_chunk(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await release_v1(cluster)
        before = origin_bytes(cluster)
        await release_v2(cluster)
        delta = origin_bytes(cluster) - before
        v1, v2 = cluster.demo_package(1, WEIGHTS), cluster.demo_package(2, WEIGHTS)
        changed = set(v2.hashes) - set(v1.hashes)
        assert 1 < len(changed) < len(v2.hashes)  # a retrained layer, not the whole file
        changed_bytes = sum(v2.manifest["sizes"][h] for h in changed)
        assert 3 * changed_bytes <= delta <= 3.5 * changed_bytes  # ~one copy per room
        await cluster.stop()

    run(scenario(), timeout=90)


def test_skip_approval_bug_is_needed_to_leak_a_trial(run):
    async def scenario(bugs):
        cluster = await SimCluster(small_spec(), bugs=bugs,
                                   judge=ScriptedJudge(unavailable=True)).start()
        await release_v1(cluster)
        await cluster.publish(cluster.demo_package(2, WEIGHTS))
        await ask_many(cluster, 30, 0.02)
        current = cluster.state().current
        await cluster.stop()
        return current

    assert run(scenario(Bugs())) == 1
    assert run(scenario(Bugs.of("skip_approval"))) == 2


def _revoke_while_off(run, monkeypatch=None):

    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await release_v1(cluster)
        await release_v2(cluster)
        before_v3 = set(cluster.peers["C2"].blobs.hashes())
        await cluster.publish(cluster.demo_package(3, WEIGHTS), notes="v3")
        await cluster.wait_for(lambda: cluster.peers["C2"].complete(3), 30, "C2 prefetch of v3")
        only_v3 = set(cluster.peers["C2"].blobs.hashes()) - before_v3
        assert only_v3, "C2 should have prefetched chunks that only v3 uses"
        await cluster.kill("C2")  # off while the judge fails v3
        await cluster.wait_for(lambda: 3 in cluster.state().deaths, 30, "v3 fails the judge")
        await cluster.restart("C2")
        c2 = cluster.peers["C2"]
        await cluster.wait_for(lambda: 3 in c2.dead and c2.active == 2, 10, "C2 learns the flag")
        await asyncio.sleep(0.5)
        held = only_v3 & set(c2.blobs.hashes())
        from fleetcast.scenarios import finish

        report = await finish(cluster, settle=0.2)
        return held, report

    return run(scenario(), timeout=90)


def test_machine_off_during_revocation_drops_v3_chunks_after_restart(run):
    held, report = _revoke_while_off(run)
    assert not held
    assert report.ok(), report.text()


def test_checker_sees_revoked_chunks_kept_by_a_restarted_machine(run, monkeypatch):
    from fleetcast.peer import Peer

    monkeypatch.setattr(Peer, "_gc_orphans", lambda self: None)  # the pre-fix behaviour
    held, report = _revoke_while_off(run)
    assert held
    assert not report.ok("I3"), report.text()


def test_cancelled_fetches_free_their_slots(run):
    """A fetch cancelled before it ever ran (suspected source, revocation) must not leak
    its in-flight slot; before the fix the machine could stall forever."""

    async def scenario():
        cluster = await SimCluster(small_spec(peer_rate=2 * MIB)).start()
        await cluster.wait_leader()
        await cluster.wait_groups()
        await cluster.publish(cluster.demo_package(1, WEIGHTS), approve=True)
        peer = cluster.peers["A1"]
        cancelled = 0
        loop = asyncio.get_running_loop()
        deadline = loop.time() + 5
        while loop.time() < deadline:
            await asyncio.sleep(0)
            for source, task in list(peer.inflight.values()):
                if not task.done():
                    task.cancel()  # cancel immediately, often before the task's first step
                    cancelled += 1
            if cancelled >= 20:
                break
        assert cancelled >= 20
        await cluster.wait_active(1, timeout=20)
        assert len(peer.inflight) == 0
        await cluster.stop()

    run(scenario())


def test_session_cookie_stops_a_stale_gateway_from_going_back(run):
    """Two gateways: G2 cannot reach Raft after the commit. A session that saw v2 through
    G1 asks G2: G2 refuses instead of answering with v1 (issue 3, "mixed" per session).
    A new session is refused too: G2's lease ran out and it cannot confirm the current
    version, so it does not answer from its old view (design review A1, no degraded mode)."""

    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await release_v1(cluster)
        g1, g2 = list(cluster.gateways)
        for origin in cluster.spec.origin_ids():
            cluster.net.block(g2, origin)
        await cluster.publish(cluster.demo_package(2, WEIGHTS), approve=True)
        await cluster.wait_active(2)
        await cluster.wait_for(lambda: cluster.gateways[g1].current == 2, 10, "G1 on v2")
        reply = await cluster.ask("Giá gói Pro?", gateway=g1, session="alice")
        assert reply.version == 2
        assert cluster.gateways[g2].current == 1  # stale, and it knows nothing newer
        from fleetcast.net.base import RemoteError

        try:
            await cluster.ask("Giá gói Pro?", gateway=g2, session="alice")
            raise AssertionError("a stale gateway answered a session that had seen v2")
        except RemoteError as exc:
            assert exc.code == "BEHIND_SESSION"
        try:
            await cluster.ask("Giá gói Pro?", gateway=g2, session="bob")
            raise AssertionError("a gateway cut off from Raft answered from its old view")
        except RemoteError as exc:
            assert exc.code == "ORIGIN_UNREACHABLE"
        cluster.heal()
        await cluster.wait_gateways(2)
        assert (await cluster.ask("Giá gói Pro?", gateway=g2, session="alice")).version == 2
        from fleetcast.scenarios import finish

        report = await finish(cluster, settle=0.2)
        assert report.ok(), report.text()

    run(scenario(), timeout=90)


def test_rollback_publishes_a_new_version_with_old_files(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await release_v1(cluster)
        await release_v2(cluster)
        before = origin_bytes(cluster)
        result = await cluster.rollback(1)
        assert result.version == 3 and result.sent_bytes == 0
        await cluster.wait_active(3)
        assert origin_bytes(cluster) == before  # every chunk was already in every room
        v1_files = cluster.state().manifests[1]["files"]
        assert cluster.state().manifests[3]["files"] == v1_files
        from fleetcast.scenarios import finish

        report = await finish(cluster, settle=0.2)
        assert report.ok(), report.text()  # I1 has no rollback exception any more

    run(scenario(), timeout=90)


def test_a_resent_approval_is_applied_once(run):
    """A client that times out resends the same signed approve; both sends must succeed."""
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_leader()
        package = cluster.demo_package(1, WEIGHTS)
        await cluster.publish(package)  # uploaded, not approved
        signed = cluster.operator.sign("approve", {"version": 1, "baseline": 0, "reason": "resent"})
        leader = cluster.leader()
        first, second = await asyncio.gather(leader._operator(signed), leader._operator(signed))
        assert first[1].get("state") == second[1].get("state")
        assert leader.state.lifecycle(1) in ("approved", "committing", "current")
        await cluster.stop()

    run(scenario())


def test_manifest_check_asks_a_silent_origin_again(run):
    """W = 2 check: one missed HasChunks reply must not refuse a fully placed manifest."""
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_leader()
        leader = cluster.leader()
        real, missed = leader._quiet_call, set()

        async def flaky(dst, method, request, timeout=None):
            if method == "Origin/HasChunks" and dst not in missed:
                missed.add(dst)  # every other origin misses its first answer
                return None
            return await real(dst, method, request, timeout)

        leader._quiet_call = flaky
        result = await cluster.publish(cluster.demo_package(1, WEIGHTS), approve=True)
        assert result.version == 1 and missed
        await cluster.stop()

    run(scenario())


class SlowApiJudge(Judge):
    """Stands in for a real API judge: slower than the simulator's 2 s judge timeout."""

    name = "slow-api"
    min_timeout = 6.0

    def __init__(self):
        self.calls = 0

    async def grade(self, items, notes=""):
        self.calls += 1
        await asyncio.sleep(3.0)
        return await RuleJudge().grade(items, notes)


def test_a_real_api_judge_gets_its_own_time_limit(run):
    """The FAST profile's judge_timeout (2 s) must not cut a 3 s API grading short and retry it."""
    async def scenario():
        judge = SlowApiJudge()
        cluster = await SimCluster(small_spec(), judge=judge).start()
        await release_v1(cluster)
        await release_v2(cluster)  # trial -> slow judge -> 2PC -> current
        assert cluster.state().current == 2
        assert judge.calls == 1  # graded once, no timeout-and-retry loop
        await cluster.stop()

    run(scenario(), timeout=90)


def test_a_restarted_app_host_loads_the_current_version_again(run):
    """Found on Docker: a restarted app host had v_current on disk and skipped the switch, so its
    fresh app process stayed empty and the gateways answered NO_READY_MACHINE until the next
    release. It must load the current version again and serve at once."""

    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await release_v1(cluster)
        await cluster.kill("B4")
        await cluster.restart("B4")
        b4 = cluster.peers["B4"]
        await cluster.wait_for(lambda: 1 in b4.app.loaded(), 10, "B4 reloads v1 after restart")
        assert any(e["ev"] == "app_load" and e["node"] == "B4" and e.get("role") == "restart"
                   for e in cluster.events())
        from fleetcast.scenarios import finish

        report = await finish(cluster, settle=0.2)
        assert report.ok(), report.text()

    run(scenario(), timeout=90)
