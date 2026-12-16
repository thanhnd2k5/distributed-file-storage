"""SimNetwork physical sites (bytes between rooms, shared inter-room link) and selectors."""

import asyncio
import random

from fleetcast.net.base import pb
from fleetcast.net.sim import SimNetwork
from fleetcast.selection import LeastLoadedSelector, SourceInfo, make_selector

CHUNK = 64 * 1024
DATA = bytes(CHUNK)


async def _net(inter_rate: float = 0.0) -> SimNetwork:
    net = SimNetwork(latency=0.0, jitter=0.0)

    async def get_chunk(request: pb.GetChunkRequest) -> pb.GetChunkReply:
        return pb.GetChunkReply(hash=request.hash, data=DATA)

    for node in ("A1", "A2", "B1", "origin-1"):
        await net.serve(node, {"Peer/GetChunk": get_chunk, "Origin/GetChunk": get_chunk})
    net.configure_sites({"A1": "A", "A2": "A", "B1": "B", "origin-1": "dc"}, inter_rate)
    return net


def _fetch(net: SimNetwork, src: str, dst: str):
    method = "Origin/GetChunk" if dst.startswith("origin") else "Peer/GetChunk"
    return net.call(src, dst, method, pb.GetChunkRequest(hash="h", requester=src), 10)


def test_cross_site_bytes_are_counted_by_direction():
    async def scenario():
        net = await _net()
        await _fetch(net, "A1", "A2")  # same room: not counted
        assert net.cross_site_bytes == 0 and net.cross_room_bytes == 0
        await _fetch(net, "A1", "B1")  # B -> A between rooms
        reply = pb.GetChunkReply(hash="h", data=DATA).ByteSize()
        request = pb.GetChunkRequest(hash="h", requester="A1").ByteSize()
        assert net.site_bytes[("B", "A")] == reply
        assert net.site_bytes[("A", "B")] == request
        assert net.cross_room_bytes == reply + request
        assert net.cross_room_data_bytes == reply  # the small request is control traffic
        await _fetch(net, "A1", "origin-1")  # dc -> A: crosses sites, not rooms
        assert net.site_bytes[("dc", "A")] == reply
        assert net.cross_room_bytes == reply + request
        assert net.cross_site_bytes == 2 * reply + 2 * request
        await _fetch(net, "_client", "A1")  # unknown ids are "dc"
        # A -> dc: the request A1 sent to origin-1, plus the reply A1 sent to _client
        assert net.site_bytes[("A", "dc")] == request + reply

    asyncio.run(scenario())


def test_shared_inter_site_link_slows_only_crossing_traffic():
    rate = 1024 * 1024  # 1 MiB/s for everything leaving a site

    async def timed(net: SimNetwork, pairs: list[tuple[str, str]]) -> float:
        loop = asyncio.get_running_loop()
        start = loop.time()
        await asyncio.gather(*(_fetch(net, src, dst) for src, dst in pairs))
        return loop.time() - start

    async def scenario():
        net = await _net(inter_rate=rate)
        inside = await timed(net, [("A1", "A2")] * 8)
        assert inside < 0.1  # no node limits, same site: immediate
        crossing = await timed(net, [("A1", "B1"), ("A2", "B1")] * 4)
        # 8 chunks of 64 KiB leave site B over one shared 1 MiB/s link: about 0.5 s
        assert 0.4 < crossing < 1.5, crossing
        assert await timed(net, [("A1", "origin-1")] * 8) < 0.1  # "dc" is not limited
        unlimited = await _net()
        assert await timed(unlimited, [("A1", "B1")] * 8) < 0.1

    asyncio.run(scenario())


def test_without_sites_nothing_is_counted():
    async def scenario():
        net = SimNetwork(latency=0.0, jitter=0.0)

        async def get_chunk(request):
            return pb.GetChunkReply(hash=request.hash, data=DATA)

        await net.serve("A1", {"Peer/GetChunk": get_chunk})
        await net.serve("B1", {"Peer/GetChunk": get_chunk})
        await _fetch(net, "A1", "B1")
        assert net.cross_site_bytes == 0 and not net.site_bytes
        assert net.bytes_out["B1"] > CHUNK

    asyncio.run(scenario())


def test_least_loaded_picks_the_source_with_least_queued_work():
    selector = LeastLoadedSelector(random.Random(3))
    info = {
        "busy": SourceInfo(load=5, inflight=1),
        "idle": SourceInfo(load=0, inflight=1),
        "mine": SourceInfo(load=1, inflight=3),
    }
    assert selector.choose(["busy", "idle", "mine"], info) == "idle"
    picks = {selector.choose(["x", "y"], {}) for _ in range(50)}
    assert picks == {"x", "y"}  # ties are broken at random
    assert make_selector("least_loaded").name == "least_loaded"
