"""Publishing a release: chunk, upload only what is missing, then register it.

Resumable upload (from DFS V2): the publisher first asks every origin node
which chunks it already holds, then sends each missing chunk until it is on
2 of the 3 nodes (W = 2). If the upload breaks halfway, running it again only
sends what is still missing; a chunk that is already present is never re-sent.
Each chunk goes to its two home nodes (``origin_order``: the origin list rotated by
the chunk's hash), so the three nodes hold about 2/3 of the chunks each; a home
node that does not answer is skipped and the chunk falls to the next node.
Finally the operator signs the manifest with its own key (design review N4) and
the Raft leader checks the signature and W = 2 before it writes the version.

A rollback is a *new* version whose files equal an old one (N3): its chunks are
already everywhere, so it costs no transfer and the version number still rises.
"""

from __future__ import annotations

import asyncio
import json
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from fleetcast.config import Timing
from fleetcast.crypto import Signer
from fleetcast.net.base import NetError, Network, RemoteError, pb
from fleetcast.origin_client import OriginClient, origin_order
from fleetcast.package import Package
from fleetcast.state import parse_summary

W = 2


@dataclass
class PublishResult:
    version: int
    sent_chunks: int
    sent_bytes: int
    skipped_chunks: int
    raft_index: int


Progress = Callable[[int, int], None]  # (chunks placed on W origin nodes, chunks to place)


async def upload_chunks(
    net: Network, me: str, origins: list[str], package: Package, timing: Timing,
    parallel: int = 4, progress: Progress | None = None,
) -> tuple[int, int, int]:
    hashes = package.hashes
    holders: dict[str, set[str]] = {digest: set() for digest in hashes}
    reachable: list[str] = []
    for node in origins:
        try:
            reply = await net.call(me, node, "Origin/HasChunks", pb.HasChunksRequest(hashes=hashes),
                                   timing.rpc_timeout * 4)
        except (NetError, RemoteError):
            continue
        reachable.append(node)
        for digest, present in zip(hashes, reply.present):
            if present:
                holders[digest].add(node)
    if len(reachable) < W:
        raise RuntimeError(f"only {len(reachable)} origin nodes reachable; need {W}")

    skipped = sum(1 for digest in hashes if len(holders[digest]) >= W)
    sent_chunks = 0
    sent_bytes = 0
    limit = asyncio.Semaphore(parallel)
    to_place = len(hashes) - skipped
    placed = 0
    if progress is not None:
        progress(0, to_place)

    async def place(digest: str) -> None:
        nonlocal sent_chunks, sent_bytes, placed
        # Home nodes first; skip a node that did not answer HasChunks or already holds it.
        targets = [node for node in origin_order(digest, origins)
                   if node in reachable and node not in holders[digest]]
        data = None
        for node in targets:
            if len(holders[digest]) >= W:
                break
            data = data if data is not None else package.chunk(digest)
            async with limit:
                try:
                    await net.call(me, node, "Origin/PutChunk", pb.PutChunkRequest(hash=digest, data=data),
                                   timing.chunk_timeout)
                except (NetError, RemoteError):
                    continue
            holders[digest].add(node)
            sent_chunks += 1
            sent_bytes += len(data)
        if len(holders[digest]) < W:
            raise RuntimeError(f"chunk {digest[:12]} reached only {len(holders[digest])} nodes")
        placed += 1
        if progress is not None:
            progress(placed, to_place)

    await asyncio.gather(*(place(d) for d in hashes if len(holders[d]) < W))
    return sent_chunks, sent_bytes, skipped


async def publish(
    net: Network, me: str, origins: list[str], package: Package, timing: Timing,
    operator: Signer, approve: bool = False, notes: str = "", progress: Progress | None = None,
) -> PublishResult:
    sent_chunks, sent_bytes, skipped = await upload_chunks(net, me, origins, package, timing,
                                                           progress=progress)
    client = OriginClient(me, net, origins, timing)
    manifest: dict[str, Any] = dict(package.manifest)
    if notes:
        manifest["notes"] = notes
    result = await client.submit_signed(operator.sign("manifest", manifest))
    if approve:
        await approve_version(client, operator, manifest["version"],
                              "manual approval (first release / operator)")
    return PublishResult(
        version=manifest["version"], sent_chunks=sent_chunks, sent_bytes=sent_bytes,
        skipped_chunks=skipped, raft_index=result.get("raft_index", 0),
    )


async def approve_version(client: OriginClient, operator: Signer, version: int,
                          reason: str = "manual") -> dict[str, Any]:
    """Operator approval. It names the baseline (the current version it replaces)."""
    view = parse_summary((await client.get_state(confirmed=True)).state_json)
    doc = {"version": int(version), "baseline": int(view.get("current") or 0), "reason": reason}
    return await client.submit_signed(operator.sign("approve", doc))


async def revoke_version(client: OriginClient, operator: Signer, version: int,
                         reason: str = "manual") -> dict[str, Any]:
    return await client.submit_signed(
        operator.sign("revoke", {"version": int(version), "reason": reason})
    )


async def rollback(
    net: Network, me: str, origins: list[str], timing: Timing, operator: Signer,
    to_version: int, approve: bool = True,
) -> PublishResult:
    """Publish version latest+1 with the files of ``to_version`` (no special command)."""
    client = OriginClient(me, net, origins, timing)
    view = parse_summary((await client.get_state(confirmed=True)).state_json)
    info = (view.get("versions") or {}).get(str(to_version))
    if info is None:
        raise RuntimeError(f"v{to_version} is no longer retained; publish its package instead")
    old = json.loads(info["manifest"]["body"])
    version = max(int(v) for v in view.get("known_versions", [0])) + 1
    manifest = {k: v for k, v in old.items() if k != "kind"}
    manifest.update(version=version, label=f"v{version} (= v{to_version})",
                    rollback_of=int(to_version))
    result = await client.submit_signed(operator.sign("manifest", manifest))
    if approve:
        await approve_version(client, operator, version, f"rollback to the files of v{to_version}")
    return PublishResult(version=version, sent_chunks=0, sent_bytes=0,
                         skipped_chunks=len(manifest["chunks"]),
                         raft_index=result.get("raft_index", 0))


async def signed_rollback(client: OriginClient, signer: Signer, source: int, target: int,
                          request_id: str, by: Any = None, name: str = "", alert_id: str = "",
                          at: int | None = None, expires: int | None = None) -> dict[str, Any]:
    """A person's rollback (Telegram button, the console's "Duyệt thay"): one Raft ``rollback``
    command, signed with the rollback key (or the operator key). Raft creates version latest+1
    with the files of ``target`` (``FleetState._apply_rollback``); the same ``request_id`` twice
    is applied once. ``expires`` (epoch ms): the leader refuses the command after it."""
    doc = {"from": int(source), "to": int(target), "request_id": str(request_id),
           "alert_id": str(alert_id or request_id), "by": by, "name": str(name or ""),
           "at": int(at if at is not None else time.time() * 1000)}
    if expires:
        doc["expires"] = int(expires)
    return await client.submit_signed(signer.sign("rollback", doc))


async def signed_quarantine(client: OriginClient, signer: Signer, node: str, request_id: str,
                            by: Any = None, name: str = "", alert_id: str = "", reason: str = "",
                            at: int | None = None, expires: int | None = None) -> dict[str, Any]:
    """Take one machine out of service (Raft ``quarantine``), signed like ``signed_rollback``."""
    doc = {"node": str(node), "request_id": str(request_id), "alert_id": str(alert_id or request_id),
           "by": by, "name": str(name or ""), "reason": str(reason or ""),
           "at": int(at if at is not None else time.time() * 1000)}
    if expires:
        doc["expires"] = int(expires)
    return await client.submit_signed(signer.sign("quarantine", doc))


async def read_package_file(net: Network, me: str, origins: list[str], timing: Timing,
                            manifest: dict[str, Any], path: str) -> bytes | None:
    """One small file of a released version, read from the origin (every chunk re-hashed).

    None when the version has no such file. The dashboard uses it to build the next demo
    release on top of the current one and to show the chat page the live price table.
    """
    from fleetcast.util import sha256_hex

    entry = next((e for e in manifest.get("files", []) if e.get("path") == path), None)
    if entry is None:
        return None
    client = OriginClient(me, net, origins, timing)
    parts = []
    for digest in entry["chunks"]:
        data = await client.get_chunk(digest, timing.rpc_timeout * 4)
        if sha256_hex(data) != digest:
            raise ValueError(f"chunk {digest[:12]} of {path} failed its hash check")
        parts.append(data)
    data = b"".join(parts)
    if sha256_hex(data) != entry["sha256"]:
        raise ValueError(f"{path} does not match its manifest hash")
    return data
