"""Focused integration on the real transport: every role over gRPC on 127.0.0.1,
with Raft logs and chunks on disk (the same code paths the containers run)."""

import asyncio
import random

from fleetcast.checker import check
from fleetcast.config import MIB, demo_spec
from fleetcast.crypto import Signer, generate_keypair
from fleetcast.demo_data import demo_files
from fleetcast.eventlog import LogSink, read_log_dir
from fleetcast.judge import RuleJudge
from fleetcast.net.base import pb
from fleetcast.net.grpc_net import GrpcNetwork
from fleetcast.package import package_from_bytes
from fleetcast.publisher import publish
from fleetcast.runtime import build_node


def test_release_over_real_grpc(run, tmp_path):
    async def scenario():
        keys = {role: generate_keypair() for role in ("origin", "operator", "validator")}
        spec = demo_spec(rooms=("A", "B"), per_room=3, gateways=1, host_style="local",
                         base_port=random.randint(20000, 40000), timing="fast",
                         chunk_size=128 * 1024, public_key=keys["origin"][1],
                         operator_public_key=keys["operator"][1],
                         validator_public_key=keys["validator"][1])
        net = GrpcNetwork(spec.addr_map(), bind_host="127.0.0.1")
        sink = LogSink(tmp_path / "logs", keep_memory=False)
        nodes = {
            node.id: build_node(spec, node.id, net, sink, tmp_path / "data",
                                signer=Signer(keys["origin"][0]), judge=RuleJudge(),
                                validator_signer=Signer(keys["validator"][0]))
            for node in spec.all_nodes()
        }
        for node in nodes.values():
            await node.start()
        try:
            package = package_from_bytes(1, "v1", demo_files(1, 1 * MIB, spec.chunk_size),
                                         spec.chunk_size)
            for attempt in range(50):
                try:
                    await publish(net, "_test", spec.origin_ids(), package, spec.timing_profile(),
                                  Signer(keys["operator"][0]), approve=True)
                    break
                except Exception:  # noqa: BLE001 - cluster still electing
                    await asyncio.sleep(0.2)
            peers = [n for n in nodes.values() if hasattr(n, "active")]
            for _ in range(200):
                if all(p.active == 1 for p in peers):
                    break
                await asyncio.sleep(0.1)
            assert all(p.active == 1 for p in peers)
            for _ in range(50):
                try:
                    reply = await net.call("_test", "gw-1", "Gateway/Ask",
                                           pb.AskRequest(question="What is 12 times 12?"), 5)
                    break
                except Exception:  # noqa: BLE001 - gateway still polling
                    await asyncio.sleep(0.1)
            assert reply.version == 1 and "144" in reply.answer
            # chunks really are on disk, named by their hash
            assert any((tmp_path / "data" / "A1" / "chunks").glob("*.chunk"))
            for peer in peers:
                peer.snapshot()
        finally:
            for node in nodes.values():
                await node.stop()
            await net.close()
            sink.close()
        report = check(read_log_dir(tmp_path / "logs"))
        assert report.ok(), report.text()

    run(scenario(), timeout=120)
