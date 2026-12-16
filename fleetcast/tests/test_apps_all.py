"""Every machine of a room runs the assistant (demo_spec(apps="all")): the gateway spreads the
customers over every eligible machine, a stuck machine is skipped while the others answer, and
the room leader (the highest live machine) serves customers too. apps="last" stays the default."""

from collections import Counter, defaultdict

import pytest

from fleetcast.cluster import SimCluster
from fleetcast.config import MIB, ClusterSpec, demo_spec
from fleetcast.dashboard.scenes import Traffic
from fleetcast.scenarios import WEIGHTS, finish, release_v1, small_spec


def user_replies(cluster, since=0.0, until=None, node=None):
    return [e for e in cluster.events()
            if e["ev"] == "user_reply" and e["arrived"] >= since
            and (until is None or e["arrived"] < until) and (node is None or e["served_by"] == node)]


def commit_ms(cluster, version):
    """When the commit of ``version`` was committed in Raft (the leader's raft_committed)."""
    state = cluster.state()
    index = next(t["decision_index"] for t in state.tpc.values()
                 if t["version"] == version and t["state"] == "commit")
    return min(e["ts"] for e in cluster.events()
               if (e["ev"] == "raft_committed" and e.get("first", e["index"]) <= index <= e["index"])
               or (e["ev"] == "raft_commit" and e.get("index") == index))


def first_ts(cluster, ev, **match):
    return min(e["ts"] for e in cluster.events()
               if e["ev"] == ev and all(e.get(k) == v for k, v in match.items()))


def test_apps_modes_of_demo_spec():
    def hosts(spec):
        return [n.id for n in spec.app_hosts()]

    assert hosts(demo_spec()) == ["A4", "B4", "C4"]  # the default is unchanged
    assert hosts(demo_spec(apps="last")) == ["A4", "B4", "C4"]
    assert hosts(demo_spec(apps="all")) == [f"{r}{i}" for r in "ABC" for i in range(1, 5)]
    assert hosts(demo_spec(apps="none")) == []
    assert hosts(demo_spec(app_last=False)) == []  # the old flag still means "none"
    assert hosts(demo_spec(app_last=False, apps="all")) == []
    with pytest.raises(ValueError):
        demo_spec(apps="some")
    spec = demo_spec(apps="all", relay=True)
    assert hosts(ClusterSpec.from_dict(spec.to_dict())) == hosts(spec) and spec.relay


def test_apps_all_customers_get_answers_from_several_machines_per_room(run, capsys):
    async def scenario():
        cluster = await SimCluster(small_spec(apps="all")).start()
        await release_v1(cluster)
        traffic = Traffic(cluster)
        await traffic.until(lambda: traffic.sent >= 120, 60)
        replies = user_replies(cluster)
        counts = Counter(e["served_by"] for e in replies)
        rooms = defaultdict(set)
        for node in counts:
            rooms[cluster.spec.group_of(node)].add(node)
        with capsys.disabled():
            print("\napps=all, v1, %d replies; per machine: %s" % (
                len(replies), ", ".join(f"{n}={counts[n]}" for n in sorted(counts))))
        assert traffic.replies >= 100 and traffic.mixed == 0
        assert all(e["version"] == 1 for e in replies)
        assert set(rooms) == {"A", "B", "C"}
        assert all(len(rooms[room]) >= 2 for room in "ABC"), dict(rooms)
        report = await finish(cluster, settle=0.3)
        assert report.ok(), report.text()

    run(scenario(), timeout=90)


def test_apps_all_stuck_machine_is_skipped_until_it_runs_the_new_version(run):
    async def scenario():
        spec = small_spec(apps="all", timing_overrides={"prepare_window": 0.8, "tpc_retry_backoff": 0.1})
        cluster = await SimCluster(spec).start()
        await release_v1(cluster)
        traffic = Traffic(cluster)
        await traffic.until(lambda: len(user_replies(cluster, node="C1")) > 0, 20)  # C1 serves v1
        c1 = cluster.peers["C1"]
        c1._schedule = lambda: None  # C1 is alive but cannot download (a broken disk)
        await cluster.publish(cluster.demo_package(2, WEIGHTS), notes="v2: answers in Vietnamese")
        await traffic.until(lambda: "C1" in cluster.state().quarantined, 30)
        others = [p for p in cluster.peers if p != "C1"]
        await traffic.until(lambda: cluster.state().current == 2
                            and all(cluster.peers[p].active == 2 for p in others), 30)
        assert c1.active == 1
        committed = commit_ms(cluster, 2)
        await traffic.burst(24, 0.01)
        # after the commit, nobody gets an answer from C1 while it still runs v1
        assert not user_replies(cluster, since=committed, node="C1")
        assert user_replies(cluster, since=committed)  # the others answer instead
        assert all(e["version"] == 2 for e in user_replies(cluster, since=committed))

        del c1._schedule  # the disk is fixed: C1 catches up and is let back
        await traffic.until(lambda: "C1" not in cluster.state().quarantined and c1.active == 2, 30)
        switched = first_ts(cluster, "version_switch", node="C1", to=2)
        lifted = first_ts(cluster, "quarantine_lifted", target="C1")
        assert switched <= lifted  # let back only once it runs v2
        assert not user_replies(cluster, since=committed, until=lifted, node="C1")
        await traffic.until(lambda: len(user_replies(cluster, since=lifted, node="C1")) > 0, 20)
        back = user_replies(cluster, since=lifted, node="C1")
        assert all(e["version"] == 2 for e in back)
        assert traffic.mixed == 0  # no session saw an older version after a newer one
        report = await finish(cluster, settle=0.3)
        assert report.ok(), report.text()

    run(scenario(), timeout=120)


def test_apps_all_room_leader_is_the_highest_live_machine_and_can_die_mid_release(run):
    async def scenario():
        cluster = await SimCluster(small_spec(apps="all", peer_rate=4 * MIB)).start()
        await cluster.wait_leader()
        await cluster.wait_groups()
        groups = cluster.state().groups
        assert {g: info["leader"] for g, info in groups.items()} == {"A": "A4", "B": "B4", "C": "C4"}
        index_b = groups["B"]["index"]
        package = cluster.demo_package(1, 2 * MIB)
        await cluster.publish(package, approve=True)
        await cluster.wait_for(lambda: any(e["ev"] == "chunk_stored" and e["node"] == "B4"
                                           for e in cluster.events()), 10, "B4 receiving")
        await cluster.kill("B4")  # room B's leader dies during the transfer
        await cluster.wait_for(lambda: cluster.state().groups["B"]["leader"] == "B3", 20, "new leader")
        assert cluster.state().groups["B"]["index"] > index_b
        await cluster.wait_active(1, timeout=40)
        assert cluster.state().current == 1
        await cluster.wait_gateways(1)
        traffic = Traffic(cluster)
        await traffic.until(lambda: len(user_replies(cluster, node="B3")) > 0, 20)  # leaders serve too
        assert traffic.mixed == 0
        report = await finish(cluster, settle=0.3)
        assert report.ok(), report.text()

    run(scenario(), timeout=120)
