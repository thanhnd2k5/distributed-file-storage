"""Build real nodes (gRPC transport, files on disk) for the CLI and Docker."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from fleetcast.app import LlamaCppAssistant, MockAssistant
from fleetcast.blobstore import DiskBlobStore
from fleetcast.config import Bugs, ClusterSpec
from fleetcast.crypto import Signer
from fleetcast.eventlog import LogSink
from fleetcast.gateway import Gateway
from fleetcast.judge import BlockableJudge, Judge, judge_from_env
from fleetcast.net.grpc_net import GrpcNetwork
from fleetcast.origin import OriginNode
from fleetcast.peer import Peer, PeerDisk
from fleetcast.raft import FileRaftStorage
from fleetcast.validator import ValidatorService

KEY_ENV = {
    "origin": "FLEETCAST_SIGNING_KEY",
    "operator": "FLEETCAST_OPERATOR_KEY",
    "validator": "FLEETCAST_VALIDATOR_KEY",
    "rollback": "FLEETCAST_ROLLBACK_KEY",  # the Telegram bot's key (optional role)
}


def load_optional_signer(key_file: str | None, role: str) -> Signer | None:
    """Like ``load_signer`` but None when the key is not configured (optional roles)."""
    try:
        return load_signer(key_file, role)
    except SystemExit:
        return None


def load_signer(key_file: str | None = None, role: str = "origin") -> Signer:
    """A role's private key: from a key file (Docker secret) or the role's variable."""
    seed = ""
    if key_file and Path(key_file).exists():
        seed = Path(key_file).read_text(encoding="utf-8").strip()
    seed = seed or os.environ.get(KEY_ENV[role], "").strip()
    file_var = os.environ.get(KEY_ENV[role] + "_FILE", "")
    if not seed and file_var and Path(file_var).exists():
        seed = Path(file_var).read_text(encoding="utf-8").strip()
    if not seed:
        raise SystemExit(f"the {role} key is missing: pass its key file or set {KEY_ENV[role]}"
                         f"(_FILE) (run `python -m fleetcast keygen` first)")
    return Signer(seed)


def check_keys(spec: ClusterSpec) -> None:
    missing = [name for name in ("public_key", "operator_public_key", "validator_public_key")
               if not getattr(spec, name)]
    if missing:
        raise SystemExit(f"the cluster spec lacks {', '.join(missing)}: run "
                         "`python -m fleetcast keygen --spec <spec> --key-dir keys` first")


def role_of(spec: ClusterSpec, node_id: str) -> str:
    if node_id in spec.origin_ids():
        return "origin"
    if spec.group_of(node_id):
        return "peer"
    if any(g.id == node_id for g in spec.gateways):
        return "gateway"
    if spec.validator and spec.validator.id == node_id:
        return "validator"
    raise SystemExit(f"{node_id} is not in the cluster spec")


def build_node(
    spec: ClusterSpec,
    node_id: str,
    net: GrpcNetwork,
    sink: LogSink,
    data_dir: str | Path | None,
    bugs: Bugs = Bugs(),
    signer: Signer | None = None,
    judge: Judge | None = None,
    validator_signer: Signer | None = None,
) -> Any:
    role = role_of(spec, node_id)
    check_keys(spec)
    base = Path(data_dir) / node_id if data_dir else None
    if role == "origin":
        if signer is None:
            raise SystemExit(f"{node_id} is an origin node and needs the signing key")
        if signer.public_hex != spec.public_key:
            raise SystemExit("the signing key does not match the spec's public_key: every "
                             "signed command would be rejected (re-run keygen with --spec)")
        return OriginNode(
            spec, node_id, net, sink, signer, bugs,
            FileRaftStorage(base / "raft") if base else None,
            DiskBlobStore(base / "chunks") if base else None,
        )
    if role == "peer":
        app = None
        if spec.node(node_id).app:
            url = os.environ.get("LLAMA_URL", "")
            app = LlamaCppAssistant(url) if url else MockAssistant()
        disk = None
        if base:
            base.mkdir(parents=True, exist_ok=True)
            disk = PeerDisk(base / "peer.json")
        return Peer(
            spec, node_id, net, sink, bugs,
            DiskBlobStore(base / "chunks") if base else None, disk, app,
        )
    if role == "gateway":
        # FLEETCAST_MIRROR_FRACTION overrides the spec's share of user requests copied to the
        # trial room: the live demo lowers it, because every copy costs one more model answer.
        mirror = os.environ.get("FLEETCAST_MIRROR_FRACTION", "").strip()
        if mirror:
            spec = spec.with_(mirror_fraction=min(1.0, max(0.0, float(mirror))))
        return Gateway(spec, node_id, net, sink, bugs=bugs)
    if validator_signer is None or validator_signer.public_hex != spec.validator_public_key:
        raise SystemExit("the validator key does not match the spec's validator_public_key")
    return ValidatorService(spec, node_id, net, sink, BlockableJudge(judge or judge_from_env()),
                            validator_signer)
