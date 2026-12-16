"""Command line: run roles on real gRPC, publish releases, inject faults, check logs.

    python -m fleetcast keygen --spec deploy/cluster.json --key-dir keys
    python -m fleetcast spec --style local --out cluster.json
    python -m fleetcast spec --style local --relay --out cluster.json   # relay between rooms
    python -m fleetcast spec --apps all --out cluster.json   # every machine runs the assistant
    python -m fleetcast run --spec cluster.json --id origin-1 --data data --logs logs
    python -m fleetcast run --spec cluster.json --id all          # every role, one process
    python -m fleetcast demo-package --version 2 --out pkg/v2 --weights-mb 64
    python -m fleetcast publish --spec cluster.json --dir pkg/v2 --version 2 --notes "..."
    python -m fleetcast ask --spec cluster.json "What is the capital of Vietnam?"
    python -m fleetcast status --spec cluster.json
    python -m fleetcast admin --spec cluster.json revoke 3
    python -m fleetcast rollback --spec cluster.json --to 1     # publishes v(latest+1) = v1's files
    python -m fleetcast report --spec cluster.json --version 5 --note "báo sai giá khi đổi gói"
    python -m fleetcast monitor --spec cluster.json --logs logs   # post-release probes, alerts
    python -m fleetcast telebot --spec cluster.json --logs logs   # Telegram alerts and buttons
    python -m fleetcast fault --spec cluster.json --target A3 --rate 1e6 --delay 0.2
    python -m fleetcast check logs/
    python -m fleetcast experiment all --out runs/
    python -m fleetcast judge-accuracy --out runs/judge
    python -m fleetcast dashboard --mode sim --port 8080
    python -m fleetcast dashboard --mode sim --apps all   # every machine runs the assistant
    python -m fleetcast dashboard --mode sim --relay      # relay between the room leaders
"""

from __future__ import annotations

import argparse
import asyncio
import json
import signal
import sys
from pathlib import Path

from fleetcast.config import APPS_MODES, MIB, Bugs, ClusterSpec, demo_spec


def _spec(path: str) -> ClusterSpec:
    return ClusterSpec.load(path)


KEY_ROLES = ("origin", "operator", "validator", "rollback")
SPEC_FIELD = {"origin": "public_key", "operator": "operator_public_key",
              "validator": "validator_public_key", "rollback": "rollback_public_key"}


def cmd_keygen(args: argparse.Namespace) -> int:
    """One Ed25519 key per role (design review N4): origin, operator, validator, and rollback (the
    Telegram bot: roll back to a recent good version, quarantine one machine, nothing else).
    ``--only rollback`` adds that one key to an existing setup and keeps the others."""
    from fleetcast.crypto import generate_keypair

    out = Path(args.key_dir)
    out.mkdir(parents=True, exist_ok=True)
    publics = {}
    roles = [args.only] if getattr(args, "only", "") else list(KEY_ROLES)
    for role in roles:
        seed, publics[role] = generate_keypair()
        (out / f"{role}.key").write_text(seed + "\n", encoding="utf-8")
        print(f"{role:9} private seed -> {out / (role + '.key')} (keep it out of git)")
    if args.spec:
        spec = _spec(args.spec).with_(**{SPEC_FIELD[role]: publics[role] for role in roles})
        spec.save(args.spec)
        print(f"public keys written into {args.spec}")
    return 0


def cmd_spec(args: argparse.Namespace) -> int:
    rooms = tuple(args.rooms.split(","))
    spec = demo_spec(rooms=rooms, per_room=args.per_room, host_style=args.style,
                     base_port=args.base_port, timing=args.timing,
                     chunk_size=int(args.chunk_mib * MIB), peer_rate=args.peer_rate,
                     relay=args.relay, apps=args.apps)
    spec.save(args.out)
    print(f"wrote {args.out}: {len(spec.all_nodes())} nodes")
    return 0


async def _run(args: argparse.Namespace) -> None:
    from fleetcast.eventlog import LogSink
    from fleetcast.net.grpc_net import GrpcNetwork
    from fleetcast.runtime import build_node, load_signer, role_of

    spec = _spec(args.spec)
    ids = [n.id for n in spec.all_nodes()] if args.id == "all" else args.id.split(",")
    net = GrpcNetwork(spec.addr_map(), bind_host=args.bind)
    sink = LogSink(args.logs, keep_memory=False)
    bugs = Bugs.from_env()
    signer = validator_signer = None
    roles = {role_of(spec, node_id) for node_id in ids}
    if "origin" in roles:
        signer = load_signer(args.key_file, "origin")
    if "validator" in roles:
        validator_signer = load_signer(args.validator_key_file, "validator")
    nodes = [build_node(spec, node_id, net, sink, args.data, bugs, signer,
                        validator_signer=validator_signer) for node_id in ids]
    for node in nodes:
        await node.start()
    print(f"running {', '.join(ids)}", flush=True)
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:  # `docker stop` sends SIGTERM: stop cleanly so the checker gets snapshots
            loop.add_signal_handler(sig, stop.set)
        except (NotImplementedError, RuntimeError):
            pass  # Windows: Ctrl+C still raises KeyboardInterrupt
    try:
        await stop.wait()
    finally:
        for node in reversed(nodes):
            try:
                if hasattr(node, "snapshot"):
                    node.snapshot()
                await node.stop()
            except Exception:  # noqa: BLE001
                pass
        await net.close()
        sink.close()


def cmd_run(args: argparse.Namespace) -> int:
    try:
        asyncio.run(_run(args))
    except KeyboardInterrupt:
        pass
    return 0


def cmd_demo_package(args: argparse.Namespace) -> int:
    from fleetcast.demo_data import demo_files

    out = Path(args.out)
    # Layers line up with the cluster's chunks, so a retrained layer changes whole chunks.
    chunk = _spec(args.spec).chunk_size if args.spec else ClusterSpec.__dataclass_fields__[
        "chunk_size"].default
    for rel, data in demo_files(args.version, int(args.weights_mb * MIB), chunk, args.kind).items():
        path = out / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    print(f"demo package v{args.version} ({args.kind}) -> {out}")
    return 0


def _client_net(spec: ClusterSpec):
    from fleetcast.net.grpc_net import GrpcNetwork

    return GrpcNetwork(spec.addr_map())


def _operator(args: argparse.Namespace):
    from fleetcast.runtime import load_signer

    return load_signer(args.operator_key, "operator")


def cmd_publish(args: argparse.Namespace) -> int:
    from fleetcast.package import package_from_dir
    from fleetcast.publisher import publish

    spec = _spec(args.spec)
    operator = _operator(args)

    async def main() -> None:
        net = _client_net(spec)
        package = package_from_dir(args.version, args.label or f"v{args.version}", args.dir,
                                   spec.chunk_size)
        result = await publish(net, "_cli", spec.origin_ids(), package, spec.timing_profile(),
                               operator, approve=args.approve, notes=args.notes)
        print(json.dumps(result.__dict__))
        await net.close()

    asyncio.run(main())
    return 0


def cmd_admin(args: argparse.Namespace) -> int:
    from fleetcast.origin_client import OriginClient
    from fleetcast.publisher import approve_version, revoke_version

    spec = _spec(args.spec)
    operator = _operator(args)
    action = {"approve": approve_version, "revoke": revoke_version}[args.action]

    async def main() -> None:
        net = _client_net(spec)
        client = OriginClient("_cli", net, spec.origin_ids(), spec.timing_profile())
        print(json.dumps(await action(client, operator, args.version, args.reason)))
        await net.close()

    asyncio.run(main())
    return 0


def cmd_rollback(args: argparse.Namespace) -> int:
    from fleetcast.publisher import rollback

    spec = _spec(args.spec)
    operator = _operator(args)

    async def main() -> None:
        net = _client_net(spec)
        result = await rollback(net, "_cli", spec.origin_ids(), spec.timing_profile(), operator,
                                args.to, approve=not args.no_approve)
        print(json.dumps(result.__dict__))
        await net.close()

    asyncio.run(main())
    return 0


def cmd_report(args: argparse.Namespace) -> int:
    """Staff "Báo lỗi bản này": a ``bug_report`` and, at once, a ``bug_alert`` in the log
    directory (the Telegram bot and the dashboard pick it up). Reporting never rolls back: the
    person on call decides."""
    from fleetcast.eventlog import EventLog, LogSink
    from fleetcast.monitor import AlertBook, alert_text, staff_alert
    from fleetcast.origin_client import OriginClient
    from fleetcast.state import parse_summary

    spec = _spec(args.spec)

    async def read_view() -> dict:
        net = _client_net(spec)
        try:
            reply = await OriginClient("_cli", net, spec.origin_ids(), spec.timing_profile()).get_state(
                confirmed=True)
            return parse_summary(reply.state_json)
        finally:
            await net.close()

    view = asyncio.run(read_view())
    version = int(args.version or view.get("current") or 0)
    if not version:
        print("no current version to report")
        return 1
    log = EventLog(args.node, LogSink(args.logs, keep_memory=False))
    log.emit("bug_report", source="staff", version=version, note=args.note, by=args.by)
    alert = staff_alert(AlertBook(), view, version, args.note, args.by)
    if alert is not None:
        log.emit("bug_alert", **alert)
        print(alert_text(alert))
    return 0


def cmd_monitor(args: argparse.Namespace) -> int:
    from fleetcast.monitor import run_service

    try:
        asyncio.run(run_service(args.spec, args.logs, args.id))
    except KeyboardInterrupt:
        pass
    return 0


def cmd_telebot(args: argparse.Namespace) -> int:
    from fleetcast.telebot import run_service

    try:
        asyncio.run(run_service(args.spec, args.logs))
    except KeyboardInterrupt:
        pass
    return 0


def cmd_judge_accuracy(args: argparse.Namespace) -> int:
    from fleetcast.judge_eval import main

    result = main(args.out)
    if asyncio.iscoroutine(result):
        result = asyncio.run(result)
    print(json.dumps({k: v for k, v in (result or {}).items() if k != "rows"}, ensure_ascii=False))
    return 0


def cmd_ask(args: argparse.Namespace) -> int:
    from fleetcast.net.base import pb

    spec = _spec(args.spec)

    async def main() -> None:
        net = _client_net(spec)
        gateway = args.gateway or spec.gateways[0].id
        reply = await net.call("_cli", gateway, "Gateway/Ask",
                               pb.AskRequest(question=args.question, group=args.group,
                                             min_index=args.min_index, session="cli"), 10)
        print(f"[v{reply.version} via {reply.served_by}, raft index {reply.raft_index}] "
              f"{reply.answer}")
        await net.close()

    asyncio.run(main())
    return 0


def cmd_status(args: argparse.Namespace) -> int:
    from fleetcast.net.base import NetError, RemoteError, pb
    from fleetcast.origin_client import OriginClient

    spec = _spec(args.spec)

    async def main() -> None:
        net = _client_net(spec)
        client = OriginClient("_cli", net, spec.origin_ids(), spec.timing_profile())
        reply = await client.get_state()
        view = json.loads(reply.state_json)
        print(f"raft leader {reply.leader} term {reply.term} applied {reply.applied_index}")
        print(f"current v{view['current']} (index {view['current_index']}) "
              f"lifecycle {view.get('lifecycle')} quarantined {sorted(view.get('quarantined', {}))}")
        for peer in spec.peers():
            try:
                status = await net.call("_cli", peer.id, "Peer/Status", pb.Empty(), 2)
                print(f"  {peer.id:4} room {status.group} active v{status.active_version} "
                      f"loaded {list(status.loaded)} leader {status.group_leader} "
                      f"(Raft index {status.assign_index})")
            except (NetError, RemoteError):
                print(f"  {peer.id:4} unreachable")
        await net.close()

    asyncio.run(main())
    return 0


def cmd_fault(args: argparse.Namespace) -> int:
    from fleetcast.net.base import pb

    spec = _spec(args.spec)

    async def main() -> None:
        net = _client_net(spec)
        await net.call("_cli", args.target, "Control/SetFault",
                       pb.FaultRequest(delay_s=args.delay, rate_bps=args.rate,
                                       corrupt_next=args.corrupt,
                                       judge_blocked=args.judge_blocked, judge=args.judge,
                                       block=args.block.split(",") if args.block else [],
                                       unblock_all=args.unblock,
                                       corrupt_prompt=args.corrupt_prompt), 5)
        print("ok")
        await net.close()

    asyncio.run(main())
    return 0


def cmd_check(args: argparse.Namespace) -> int:
    from fleetcast.checker import main

    extra = (["--json"] if args.json else []) + (["--settle", str(args.settle)] if args.settle else [])
    return main([args.logs, "--trial-group", args.trial_group] + extra)


def cmd_experiment(args: argparse.Namespace) -> int:
    from fleetcast.experiments import main

    return main(args.which, args.out, quick=args.quick, relay=args.relay, apps=args.apps)


def cmd_dashboard(args: argparse.Namespace) -> int:
    from fleetcast.dashboard.server import serve

    serve(mode=args.mode, host=args.host, port=args.port, spec_path=args.spec, logs=args.logs,
          apps=args.apps, relay=args.relay)
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="fleetcast", description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("keygen", help="create the origin, operator, validator and rollback keys")
    p.add_argument("--key-dir", default="keys")
    p.add_argument("--spec", help="write the public keys into this cluster spec")
    p.add_argument("--only", default="", choices=["", *KEY_ROLES],
                   help="create only this role's key (e.g. add the rollback key, keep the others)")
    p.set_defaults(func=cmd_keygen)

    p = sub.add_parser("spec", help="write a cluster spec (3 origins, rooms, 2 gateways)")
    p.add_argument("--style", choices=["docker", "local"], default="docker")
    p.add_argument("--rooms", default="A,B,C")
    p.add_argument("--per-room", type=int, default=4)
    p.add_argument("--base-port", type=int, default=7100)
    p.add_argument("--timing", choices=["normal", "fast"], default="normal")
    p.add_argument("--chunk-mib", type=float, default=8)
    p.add_argument("--peer-rate", type=float, default=0.0, help="bytes/s upload limit per machine")
    p.add_argument("--relay", action="store_true",
                   help="relay chunks between room leaders: the origin sends ~1 copy in total")
    p.add_argument("--apps", choices=APPS_MODES, default="last",
                   help="machines that run the assistant: the last of each room (default), "
                        "every machine, or none")
    p.add_argument("--out", default="cluster.json")
    p.set_defaults(func=cmd_spec)

    p = sub.add_parser("run", help="run one or more roles on real gRPC")
    p.add_argument("--spec", required=True)
    p.add_argument("--id", required=True, help="node id, comma list, or 'all'")
    p.add_argument("--data", default=None, help="data directory (omit = memory)")
    p.add_argument("--logs", default="logs")
    p.add_argument("--bind", default="0.0.0.0")
    p.add_argument("--key-file", default=None, help="origin key file (or FLEETCAST_SIGNING_KEY)")
    p.add_argument("--validator-key-file", default=None,
                   help="validator key file (or FLEETCAST_VALIDATOR_KEY)")
    p.set_defaults(func=cmd_run)

    p = sub.add_parser("demo-package", help="write the demo release files")
    p.add_argument("--version", type=int, required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--weights-mb", type=float, default=64)
    p.add_argument("--spec", help="cluster spec: align layers to its chunk_size (default 8 MiB)")
    p.add_argument("--kind", default="model", choices=["model", "container", "images"],
                   help="package kind (container: --weights-mb of layers; images: a few PNGs)")
    p.set_defaults(func=cmd_demo_package)

    p = sub.add_parser("publish", help="upload a directory as a new version")
    p.add_argument("--spec", required=True)
    p.add_argument("--dir", required=True)
    p.add_argument("--version", type=int, required=True)
    p.add_argument("--label", default="")
    p.add_argument("--notes", default="")
    p.add_argument("--approve", action="store_true", help="signed manual approval (first release)")
    p.add_argument("--operator-key", default="keys/operator.key")
    p.set_defaults(func=cmd_publish)

    p = sub.add_parser("admin", help="operator-signed approve / revoke via the Raft leader")
    p.add_argument("--spec", required=True)
    p.add_argument("action", choices=["approve", "revoke"])
    p.add_argument("version", type=int)
    p.add_argument("--reason", default="operator")
    p.add_argument("--operator-key", default="keys/operator.key")
    p.set_defaults(func=cmd_admin)

    p = sub.add_parser("rollback", help="publish a new version with the files of an old one")
    p.add_argument("--spec", required=True)
    p.add_argument("--to", type=int, required=True)
    p.add_argument("--no-approve", action="store_true", help="send it through the judge instead")
    p.add_argument("--operator-key", default="keys/operator.key")
    p.set_defaults(func=cmd_rollback)

    p = sub.add_parser("report", help="staff bug report about a version: an alert at once")
    p.add_argument("--spec", required=True)
    p.add_argument("--version", type=int, default=0, help="default: the current version")
    p.add_argument("--note", required=True)
    p.add_argument("--by", default="staff (CLI)")
    p.add_argument("--logs", default="logs", help="the fleet's shared log directory")
    p.add_argument("--node", default="cli", help="log file name (<node>.jsonl)")
    p.set_defaults(func=cmd_report)

    p = sub.add_parser("monitor", help="post-release monitor: probe every app host, raise alerts")
    p.add_argument("--spec", required=True)
    p.add_argument("--logs", default="logs")
    p.add_argument("--id", default="monitor")
    p.set_defaults(func=cmd_monitor)

    p = sub.add_parser("telebot", help="Telegram bot: alerts with rollback / quarantine buttons")
    p.add_argument("--spec", required=True)
    p.add_argument("--logs", default="logs")
    p.set_defaults(func=cmd_telebot)

    p = sub.add_parser("ask", help="ask the assistant through a gateway")
    p.add_argument("--spec", required=True)
    p.add_argument("question")
    p.add_argument("--group", default="")
    p.add_argument("--gateway", default="")
    p.add_argument("--min-index", type=int, default=0, help="session cookie from a previous reply")
    p.set_defaults(func=cmd_ask)

    p = sub.add_parser("status", help="print Raft state and every machine")
    p.add_argument("--spec", required=True)
    p.set_defaults(func=cmd_status)

    p = sub.add_parser("fault", help="slow down / corrupt / block the judge on a node")
    p.add_argument("--spec", required=True)
    p.add_argument("--target", required=True)
    p.add_argument("--delay", type=float, default=0.0)
    p.add_argument("--rate", type=float, default=0.0)
    p.add_argument("--corrupt", action="store_true")
    p.add_argument("--judge-blocked", type=int, default=0, choices=[-1, 0, 1])
    p.add_argument("--judge", default="", choices=["", "rules", "claude"],
                   help="validator only: switch the judge live")
    p.add_argument("--block", default="", help="comma list of nodes to cut off (in-code table)")
    p.add_argument("--unblock", action="store_true", help="remove every block on the target")
    p.add_argument("--corrupt-prompt", type=int, default=0,
                   help="app host only: 1 damages the system prompt of the versions loaded now, -1 repairs")
    p.set_defaults(func=cmd_fault)

    p = sub.add_parser("check", help="run the invariant checker on a log directory")
    p.add_argument("logs")
    p.add_argument("--json", action="store_true")
    p.add_argument("--trial-group", default="A")
    p.add_argument("--settle", type=float, default=0.0,
                   help="I4 window: seconds after the last fault (0 = check at the end)")
    p.set_defaults(func=cmd_check)

    p = sub.add_parser("judge-accuracy", help="grade the labelled good/broken builds (E9)")
    p.add_argument("--out", default="runs/judge")
    p.set_defaults(func=cmd_judge_accuracy)

    p = sub.add_parser("experiment", help="run E1-E9 on the simulator")
    p.add_argument("which", nargs="?", default="all")
    p.add_argument("--out", default="runs")
    p.add_argument("--quick", action="store_true")
    p.add_argument("--relay", action="store_true",
                   help="every FleetCast cluster in the experiments runs in relay mode")
    p.add_argument("--apps", choices=APPS_MODES, default="last",
                   help="machines that run the assistant in the experiments that build a fleet "
                        "with the assistant (E4-E6); the light fleets of E1-E3, E8 run none")
    p.set_defaults(func=cmd_experiment)

    p = sub.add_parser("dashboard", help="control dashboard (FastAPI + WebSocket)")
    p.add_argument("--mode", choices=["sim", "live"], default="sim")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8080)
    p.add_argument("--spec", default=None)
    p.add_argument("--logs", default="logs")
    p.add_argument("--apps", choices=APPS_MODES, default="last",
                   help="sim: machines that run the assistant (live reads them from --spec)")
    p.add_argument("--relay", action="store_true",
                   help="sim: relay chunks between room leaders (live reads it from --spec)")
    p.set_defaults(func=cmd_dashboard)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
