"""A gRPC channel that reaches the wrong node (Docker gave the old IP to another container,
every node listens on the same port) reconnects and retries instead of failing for good."""

import random

import grpc
import pytest

from fleetcast.net.base import NetError, pb
from fleetcast.net.grpc_net import GrpcNetwork


def _net():
    base = random.randint(20000, 40000)
    return GrpcNetwork({"A": f"127.0.0.1:{base}", "B": f"127.0.0.1:{base + 1}"},
                       bind_host="127.0.0.1")


def _status(node_id):
    async def handler(_request):
        return pb.PeerStatus(id=node_id)
    return handler


def test_a_stale_channel_to_another_node_reconnects(run):
    async def scenario():
        net = _net()
        await net.serve("A", {"Peer/Status": _status("A")})
        await net.serve("B", {"Peer/Status": _status("B")})
        try:
            # The cached channel for B still points at the address A now has.
            net.channels["B"] = grpc.aio.insecure_channel(net.addresses["A"])
            reply = await net.call("_dash", "B", "Peer/Status", pb.Empty(), 2.0)
            assert reply.id == "B"
            assert net.channels["B"] is not None
        finally:
            await net.close()

    run(scenario())


def test_a_wrong_node_never_runs_the_call(run):
    async def scenario():
        net = _net()
        ran = []

        async def counted(request):
            ran.append(request)
            return pb.PeerStatus(id="A")

        await net.serve("A", {"Peer/Status": counted})
        try:
            net.addresses["B"] = net.addresses["A"]  # B's name resolves to A for good
            with pytest.raises(NetError):
                await net.call("_dash", "B", "Peer/Status", pb.Empty(), 2.0)
            assert ran == []
            assert (await net.call("_dash", "A", "Peer/Status", pb.Empty(), 2.0)).id == "A"
            assert len(ran) == 1
        finally:
            await net.close()

    run(scenario())
