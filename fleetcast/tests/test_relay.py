"""Relay mode between rooms (ClusterSpec.relay, design K2): the origin sends about one
copy for the whole fleet, each chunk enters each room once, and correctness never
depends on the relay (fallback to the origin)."""

import asyncio
from collections import Counter

from fleetcast.cluster import SimCluster
from fleetcast.config import MIB, ClusterSpec
from fleetcast.peer import ORIGIN
from fleetcast.scenarios import finish, small_spec


def room_entries(cluster, chunks):
    """(room, chunk) -> how many times the chunk came into the room from outside it
    (from the origin, or from a machine of another room)."""
    spec = cluster.spec
    counts = Counter()
    for e in cluster.events():
        if e["ev"] != "chunk_stored" or e["hash"] not in chunks:
            continue
        room = spec.group_of(e["node"])
        if not room:
            continue  # an origin node
        source = e["source"]
        if source == ORIGIN or spec.group_of(source) not in ("", room):
            counts[(room, e["hash"])] += 1
    return counts


def origin_chunk_bytes(cluster):
    peers = {p.id for p in cluster.spec.peers()}
    return sum(e["bytes"] for e in cluster.events()
               if e["ev"] == "chunk_served" and e["to"] in peers)


async def first_event(cluster, match, timeout=20.0):
    await cluster.wait_for(lambda: any(match(e) for e in cluster.events()), timeout, "event")
    return next(e for e in cluster.events() if match(e))


def test_home_room_is_the_same_everywhere_and_relay_is_off_by_default():
    spec = small_spec()
    assert spec.relay is False and not spec.relay_active()
    on = small_spec(relay=True)
    assert on.relay_active()
    assert ClusterSpec.from_dict(on.to_dict()).relay is True
    assert not small_spec(relay=True, direct=True).relay_active()
    digest = "0000000b" + "f" * 56
    assert on.home_room(digest) == sorted(on.groups)[11 % 3]
    assert ClusterSpec.from_dict({k: v for k, v in spec.to_dict().items() if k != "relay"}).relay \
        is False  # an old spec file without the field keeps the old behaviour


def test_relay_origin_sends_about_one_copy_and_each_chunk_enters_each_room_once(run):
    async def scenario():
        cluster = await SimCluster(small_spec(relay=True, peer_rate=8 * MIB)).start()
        await cluster.wait_leader()
        await cluster.wait_groups()
        package = cluster.demo_package(1, 2 * MIB)
        await cluster.publish(package, approve=True)
        await cluster.wait_active(1, timeout=30)
        await cluster.wait_gateways(1)
        size = package.manifest["total_bytes"]
        sent = origin_chunk_bytes(cluster)
        assert size <= sent <= 1.5 * size, sent / size  # ~1 copy, a little more on fallback

        chunks = set(package.manifest["chunks"])
        counts = room_entries(cluster, chunks)
        rooms = sorted(cluster.spec.groups)
        assert {counts[(room, c)] for room in rooms for c in chunks} == {1}

        events = cluster.events()
        relayed = [e for e in events if e["ev"] == "relay_fetch"]
        assert relayed and all(cluster.spec.home_room(e["hash"]) == e["from_room"] for e in relayed)
        # only room leaders ever fetch across rooms, and only from the home room's leader
        leaders = {info["leader"] for info in cluster.state().groups.values()}
        assert {e["node"] for e in relayed} <= leaders and {e["source"] for e in relayed} <= leaders

        # The simulator's counters keep origin bytes and cross-room bytes apart: the bytes
        # that crossed between rooms are exactly the relayed chunks (plus message framing).
        net = cluster.net
        relayed_bytes = sum(e["bytes"] for e in relayed)
        # (cross_room_data_bytes skips messages under 16 KiB, e.g. the small files' chunks)
        assert 0.95 * relayed_bytes <= net.cross_room_data_bytes <= 1.05 * relayed_bytes
        assert relayed_bytes <= net.cross_room_bytes
        from_dc = sum(v for (a, b), v in net.site_bytes.items() if a == "dc" and b != "dc")
        assert from_dc >= sent
        assert net.cross_room_data_bytes < from_dc + relayed_bytes  # origin bytes not counted twice

        report = await finish(cluster)
        assert report.ok(), report.text()

    run(scenario(), timeout=90)


def test_relay_survives_the_death_of_a_home_room_leader(run):
    async def scenario():
        # A slow origin keeps B's leader busy with its home chunks when it dies, and a slower
        # heartbeat leaves a gap before Raft names B's new leader: the other room leaders
        # find the dead one unreachable in that gap and go to the origin.
        spec = small_spec(relay=True, peer_rate=4 * MIB, origin_rate=MIB,
                          timing_overrides={"heartbeat": 0.2})
        cluster = await SimCluster(spec).start()
        await cluster.wait_leader()
        await cluster.wait_groups()
        leader_b = cluster.state().groups["B"]["leader"]
        package = cluster.demo_package(1, 2 * MIB)
        await cluster.publish(package, approve=True)
        # B's leader has started fetching its home chunks: kill it now
        await first_event(cluster, lambda e: e["ev"] == "chunk_stored" and e["node"] == leader_b
                          and e["source"] == ORIGIN)
        await cluster.kill(leader_b)
        await cluster.wait_active(1, timeout=40)
        await cluster.wait_gateways(1)
        events = cluster.events()
        fallbacks = [e for e in events if e["ev"] == "relay_fallback"]
        assert fallbacks, "no fallback to the origin was logged"
        assert all({"hash", "from_room", "reason"} <= set(e) for e in fallbacks)
        assert any(e["from_room"] == "B" for e in fallbacks)
        report = await finish(cluster)
        assert report.ok(), report.text()

    run(scenario(), timeout=120)


def test_relay_finishes_through_the_origin_when_the_link_between_two_rooms_is_cut(run):
    async def scenario():
        cluster = await SimCluster(small_spec(relay=True, peer_rate=4 * MIB)).start()
        await cluster.wait_leader()
        await cluster.wait_groups()
        groups = cluster.state().groups
        leader_b, leader_c = groups["B"]["leader"], groups["C"]["leader"]
        package = cluster.demo_package(1, 2 * MIB)
        await cluster.publish(package, approve=True)
        await first_event(cluster, lambda e: e["ev"] == "chunk_stored" and e["node"] == leader_b
                          and e["source"] == ORIGIN)
        cluster.cut_rooms("B", "C")
        await cluster.wait_active(1, timeout=40)
        await cluster.wait_gateways(1)
        events = cluster.events()
        fallbacks = [e for e in events if e["ev"] == "relay_fallback"
                     and (e["node"], e["from_room"]) in {(leader_b, "C"), (leader_c, "B")}]
        assert fallbacks, "B and C did not fall back to the origin for each other's chunks"
        chunks = set(package.manifest["chunks"])
        counts = room_entries(cluster, chunks)
        assert all(counts[(room, c)] >= 1 for room in cluster.spec.groups for c in chunks)
        cluster.heal()
        await asyncio.sleep(0.2)
        report = await finish(cluster)
        assert report.ok(), report.text()

    run(scenario(), timeout=120)


def test_relay_keeps_the_tree_on_a_paced_fleet(run):
    async def scenario():
        # The dashboard's "pace": every machine uploads at 32 KiB/s, so one 64 KiB chunk takes 2 s
        # per hop, twice relay_fallback and chunk_deadline of the fast timing. The home leader's
        # link queues pushes and the other leaders' requests: nobody may take that for a dead
        # leader and go to the origin, and members leave the leader's link to the relay.
        cluster = await SimCluster(small_spec(relay=True, peer_rate=32 * 1024)).start()
        await cluster.wait_leader()
        await cluster.wait_groups()
        package = cluster.demo_package(1, 256 * 1024)
        await cluster.publish(package, approve=True)
        await cluster.wait_active(1, timeout=150)
        events = cluster.events()
        assert not [e for e in events if e["ev"] == "relay_fallback"]
        chunks = set(package.manifest["chunks"])
        counts = room_entries(cluster, chunks)
        rooms = sorted(cluster.spec.groups)
        assert {counts[(room, c)] for room in rooms for c in chunks} == {1}
        size = package.manifest["total_bytes"]
        assert origin_chunk_bytes(cluster) <= 1.05 * size
        relayed = [e for e in events if e["ev"] == "relay_fetch"]
        assert len({(e["node"], e["hash"]) for e in relayed}) == (len(rooms) - 1) * len(chunks)
        # every hop is visible to the dashboard: a start (fetch or push) before each store
        started = {(e["node"], e["hash"]) for e in events if e["ev"] == "chunk_fetch"} | \
            {(e["to"], e["hash"]) for e in events if e["ev"] == "chunk_push"}
        stored = {(e["node"], e["hash"]) for e in events
                  if e["ev"] == "chunk_stored" and e["hash"] in chunks and e["node"] in cluster.peers}
        assert stored <= started
        report = await finish(cluster)
        assert report.ok(), report.text()

    run(scenario(), timeout=200)
