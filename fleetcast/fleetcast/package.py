"""Release packages: fixed-size chunking, manifests and deltas (mechanism 1).

A package is a set of files. Each file is cut into fixed ``chunk_size`` pieces
(8 MiB by default); a chunk's name is its SHA-256. The manifest lists files and
their chunk names; comparing two manifests gives the chunks a machine still
needs (E3). With fixed-size chunks an in-place edit (a retrained layer)
changes only the chunks it touches; only an insertion or a deletion shifts the
chunks after it. Chunks are cut per file, so a new price table never changes a
weights chunk (design review issue 1).

The manifest also names the package kind (``package_kind``: model, container,
images, files) read from the optional ``fleetcast.json`` descriptor, for
display and for the validator; distribution never looks at it.
"""

from __future__ import annotations

import hashlib
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from fleetcast.blobstore import BlobStore
from fleetcast.descriptor import DESCRIPTOR_FILE, label_kind
from fleetcast.util import sha256_hex


@dataclass(frozen=True)
class ChunkLocation:
    path: Path | None
    offset: int
    size: int
    data: bytes | None = None  # in-memory packages

    def read(self) -> bytes:
        if self.data is not None:
            return self.data
        assert self.path is not None
        with self.path.open("rb") as handle:
            handle.seek(self.offset)
            return handle.read(self.size)


class Package:
    """A manifest plus where to read each chunk from (memory or local files)."""

    def __init__(self, manifest: dict[str, Any], locations: dict[str, ChunkLocation]):
        self.manifest = manifest
        self.locations = locations

    def chunk(self, digest: str) -> bytes:
        return self.locations[digest].read()

    @property
    def hashes(self) -> list[str]:
        return list(self.manifest["chunks"])


def _file_entries(
    files: Iterator[tuple[str, Path | None, bytes | None]], chunk_size: int
) -> tuple[list[dict[str, Any]], dict[str, ChunkLocation]]:
    entries: list[dict[str, Any]] = []
    locations: dict[str, ChunkLocation] = {}
    for rel, path, data in files:
        digest_all = hashlib.sha256()
        names: list[str] = []
        size = 0
        if data is not None:
            for offset in range(0, len(data), chunk_size):
                piece = data[offset : offset + chunk_size]
                digest = sha256_hex(piece)
                names.append(digest)
                locations.setdefault(digest, ChunkLocation(None, offset, len(piece), piece))
                digest_all.update(piece)
            size = len(data)
        else:
            assert path is not None
            with path.open("rb") as handle:
                offset = 0
                while True:
                    piece = handle.read(chunk_size)
                    if not piece:
                        break
                    digest = sha256_hex(piece)
                    names.append(digest)
                    locations.setdefault(digest, ChunkLocation(path, offset, len(piece)))
                    digest_all.update(piece)
                    offset += len(piece)
                size = offset
        entries.append(
            {"path": rel, "size": size, "sha256": digest_all.hexdigest(), "chunks": names}
        )
    return entries, locations


def _manifest(
    version: int, label: str, chunk_size: int, entries: list[dict[str, Any]], locations
) -> dict[str, Any]:
    unique: list[str] = []
    seen: set[str] = set()
    for entry in entries:
        for digest in entry["chunks"]:
            if digest not in seen:
                seen.add(digest)
                unique.append(digest)
    descriptor = next((e for e in entries if e["path"] == DESCRIPTOR_FILE), None)
    data = b"".join(locations[d].read() for d in descriptor["chunks"]) if descriptor else None
    return {
        "version": version,
        "label": label,
        "package_kind": label_kind(data),
        "chunk_size": chunk_size,
        "files": entries,
        "chunks": unique,
        "sizes": {digest: locations[digest].size for digest in unique},
        "total_bytes": sum(entry["size"] for entry in entries),
    }


def package_from_bytes(
    version: int, label: str, files: dict[str, bytes], chunk_size: int
) -> Package:
    items = ((rel, None, data) for rel, data in sorted(files.items()))
    entries, locations = _file_entries(items, chunk_size)
    return Package(_manifest(version, label, chunk_size, entries, locations), locations)


def package_from_dir(version: int, label: str, directory: str | Path, chunk_size: int) -> Package:
    root = Path(directory)
    items = (
        (path.relative_to(root).as_posix(), path, None)
        for path in sorted(root.rglob("*"))
        if path.is_file()
    )
    entries, locations = _file_entries(items, chunk_size)
    return Package(_manifest(version, label, chunk_size, entries, locations), locations)


def missing_chunks(manifest: dict[str, Any], have: set[str]) -> list[str]:
    return [digest for digest in manifest["chunks"] if digest not in have]


def delta_bytes(old: dict[str, Any] | None, new: dict[str, Any]) -> int:
    """Bytes a machine holding ``old`` must fetch to obtain ``new``."""
    have = set(old["chunks"]) if old else set()
    return sum(new["sizes"][digest] for digest in new["chunks"] if digest not in have)


def _entry(manifest: dict[str, Any], rel: str) -> dict[str, Any]:
    for entry in manifest["files"]:
        if entry["path"] == rel:
            return entry
    raise FileNotFoundError(rel)


def read_range(manifest: dict[str, Any], rel: str, offset: int, length: int,
               store: BlobStore) -> bytes:
    """Bytes ``[offset, offset + length)`` of one package file, reading only those bytes.

    Each file is cut from its own offset 0 into ``chunk_size`` pieces (``_file_entries``), so
    byte ``pos`` lies in chunk ``pos // chunk_size`` of the file's list.
    """
    entry = _entry(manifest, rel)
    size = manifest["chunk_size"]
    end = min(offset + length, entry["size"])
    out = bytearray()
    pos = max(offset, 0)
    while pos < end:
        index, inner = divmod(pos, size)
        piece = store.read_at(entry["chunks"][index], inner, min(size - inner, end - pos))
        if piece is None:
            raise FileNotFoundError(f"chunk {entry['chunks'][index][:12]} of {rel} missing")
        if not piece:
            break
        out += piece
        pos += len(piece)
    return bytes(out)


class PackageReader:
    """One version's files from the chunk store: whole (``reader(rel)``) or a byte range.

    The assistant reads the demo weights only to look at each layer's 64-byte stamp. Reading
    the whole 64 MB file for that, on 12 machines at the same commit, took ~1.5 GB at once on a
    4 GB Docker VM: it swapped, heartbeats stalled, room leaders flapped and the readiness
    barrier aborted round after round.
    """

    def __init__(self, manifest: dict[str, Any], store: BlobStore):
        self.manifest = manifest
        self.store = store

    def __call__(self, rel: str) -> bytes:
        return read_file(self.manifest, rel, self.store)

    def size(self, rel: str) -> int | None:
        try:
            return int(_entry(self.manifest, rel)["size"])
        except FileNotFoundError:
            return None

    def read_at(self, rel: str, offset: int, length: int) -> bytes:
        return read_range(self.manifest, rel, offset, length, self.store)


def read_file(manifest: dict[str, Any], rel: str, store: BlobStore) -> bytes:
    for entry in manifest["files"]:
        if entry["path"] == rel:
            parts = []
            for digest in entry["chunks"]:
                data = store.get(digest)
                if data is None:
                    raise FileNotFoundError(f"chunk {digest[:12]} of {rel} missing")
                parts.append(data)
            return b"".join(parts)
    raise FileNotFoundError(rel)


def assemble(manifest: dict[str, Any], store: BlobStore, target: str | Path) -> Path:
    """Write the package files under ``target`` and verify each file's SHA-256."""
    root = Path(target)
    for entry in manifest["files"]:
        out = root / entry["path"]
        out.parent.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256()
        with out.open("wb") as handle:
            for name in entry["chunks"]:
                data = store.get(name)
                if data is None:
                    raise FileNotFoundError(name)
                digest.update(data)
                handle.write(data)
        if digest.hexdigest() != entry["sha256"]:
            raise ValueError(f"{entry['path']} does not match its manifest hash")
    return root
