"""Chunk placement on the 3 origin nodes: every chunk on its 2 home nodes (origin_order)."""

import asyncio

from fleetcast.cluster import CLIENT, SimCluster
from fleetcast.config import MIB
from fleetcast.net.base import RemoteError
from fleetcast.origin_client import origin_order
from fleetcast.publisher import upload_chunks
from fleetcast.scenarios import small_spec

SIZE = 2 * MIB  # 35 chunks of 64 KiB


def holders(cluster, digest):
    return {o for o, (_, blobs) in cluster.origin_disks.items() if blobs.has(digest)}


def count_origin_reads(cluster):
    """Wrap the network: (Origin/GetChunk calls, NOT_FOUND answers) so far."""
    seen = {"calls": 0, "not_found": 0}
    inner = cluster.net.call

    async def call(src, dst, method, request, timeout):
        if method == "Origin/GetChunk":
            seen["calls"] += 1
        try:
            return await inner(src, dst, method, request, timeout)
        except RemoteError as exc:
            if method == "Origin/GetChunk" and exc.code == "NOT_FOUND":
                seen["not_found"] += 1
            raise

    cluster.net.call = call
    return seen


def test_origin_order_rotates_the_list_by_the_hash():
    ids = ["origin-1", "origin-2", "origin-3"]
    assert origin_order("00000000" + "0" * 56, ids) == ids
    assert origin_order("00000001" + "0" * 56, ids) == ["origin-2", "origin-3", "origin-1"]
    assert origin_order("00000005" + "0" * 56, ids) == ["origin-3", "origin-1", "origin-2"]
    assert origin_order("ffffffff" + "0" * 56, ids)[0] == ids[0xFFFFFFFF % 3]
    assert origin_order("ab" * 32, []) == []


def test_three_live_origins_each_hold_about_two_thirds(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_leader()
        package = cluster.demo_package(1, SIZE)
        hashes = package.hashes
        assert len(hashes) >= 30
        ids = cluster.spec.origin_ids()
        await upload_chunks(cluster.net, CLIENT, ids, package, cluster.spec.timing_profile())
        for digest in hashes:
            assert holders(cluster, digest) == set(origin_order(digest, ids)[:2]), digest[:12]
        for origin in ids:
            held = sum(cluster.origin_disks[origin][1].has(d) for d in hashes)
            assert 0.50 <= held / len(hashes) <= 0.85, (origin, held, len(hashes))
        assert any(cluster.origin_disks["origin-3"][1].has(d) for d in hashes)
        await cluster.stop()

    run(scenario())


def test_three_live_origins_answer_a_chunk_read_in_one_call(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_leader()
        package = cluster.demo_package(1, SIZE)
        ids = cluster.spec.origin_ids()
        await upload_chunks(cluster.net, CLIENT, ids, package, cluster.spec.timing_profile())
        seen = count_origin_reads(cluster)
        peer = cluster.peers["A1"]
        client = cluster._client()
        for digest in package.hashes:
            before = seen["calls"]
            assert await peer._fetch_from_origin(digest) == package.chunk(digest)
            assert seen["calls"] - before == 1, digest[:12]
            before = seen["calls"]
            assert await client.get_chunk(digest) == package.chunk(digest)  # validator, dashboard
            assert seen["calls"] - before == 1, digest[:12]
        assert seen["not_found"] == 0
        await cluster.stop()

    run(scenario())


def test_upload_finishes_on_the_two_live_origins_when_one_is_down(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_leader()
        dead = next(o for o in cluster.spec.origin_ids() if o != cluster.leader().id)
        live = set(cluster.spec.origin_ids()) - {dead}
        await cluster.kill(dead)
        package = cluster.demo_package(1, SIZE)
        result = await cluster.publish(package)  # upload, then the leader's W = 2 check
        assert result.version == 1 and result.sent_chunks == 2 * len(package.hashes)
        assert all(holders(cluster, d) == live for d in package.hashes)
        await cluster.stop()

    run(scenario())


def test_upload_finishes_when_an_origin_dies_midway(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_leader()
        dead = next(o for o in cluster.spec.origin_ids() if o != cluster.leader().id)
        live = set(cluster.spec.origin_ids()) - {dead}
        package = cluster.demo_package(1, SIZE)
        cluster.net.set_rate(CLIENT, 1 * MIB)  # about 4 s for 35 chunks x 2 copies
        killed: list[asyncio.Future] = []

        def progress(placed, total):
            if placed >= total // 4 and not killed:
                killed.append(asyncio.ensure_future(cluster.kill(dead)))

        ids = cluster.spec.origin_ids()
        await upload_chunks(cluster.net, CLIENT, ids, package, cluster.spec.timing_profile(),
                            progress=progress)
        await killed[0]
        # Placed after the death: on the two live nodes. Placed before it: still on 2 nodes.
        assert all(len(holders(cluster, d)) >= 2 for d in package.hashes)
        assert any(holders(cluster, d) == live and dead in origin_order(d, ids)[:2]
                   for d in package.hashes)  # a dead home node's copy fell to the other node
        # Publishing resumes the upload: a chunk placed before the death has one live copy,
        # and only that chunk is sent again, to the other live node.
        single = [d for d in package.hashes if not holders(cluster, d) >= live]
        result = await cluster.publish(package)
        assert result.version == 1 and result.sent_chunks == len(single)
        assert all(holders(cluster, d) >= live for d in package.hashes)
        await cluster.stop()

    run(scenario(), timeout=90)


def test_repair_copies_back_to_the_missing_home_node(run):
    async def scenario():
        cluster = await SimCluster(small_spec()).start()
        await cluster.wait_leader()
        ids = cluster.spec.origin_ids()
        package = cluster.demo_package(1, SIZE)
        await cluster.publish(package)
        # A chunk loses its second home node's copy. Pick chunks where a repair that just took
        # the first missing node in its own order (leader, then spec order) would choose the
        # third node, which is not a home node.
        leader = cluster.leader().id
        plain = [leader] + [o for o in ids if o != leader]

        def plain_target(digest):
            return next(o for o in plain if o != origin_order(digest, ids)[0])

        lost = [d for d in package.hashes if plain_target(d) != origin_order(d, ids)[1]][:4]
        assert lost
        for digest in lost:
            cluster.origin_disks[origin_order(digest, ids)[1]][1].delete(digest)
        await cluster.wait_for(lambda: all(len(holders(cluster, d)) >= 2 for d in lost),
                               20, "repair of the lost copies")
        for digest in lost:
            assert holders(cluster, digest) == set(origin_order(digest, ids)[:2]), digest[:12]
        await cluster.stop()

    run(scenario(), timeout=60)
