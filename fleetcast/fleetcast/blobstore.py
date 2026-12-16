"""Content-addressed chunk storage: a chunk's name is the SHA-256 of its bytes.

DS4 §6.2.5 (self-certifying names). The disk layout reuses the DFS V1 storage
node rules: write to a temp file in the same directory, fsync, then atomic
rename; stale temp files are removed at start-up. The store itself never trusts
a caller: ``put`` refuses data whose hash differs from the name unless the
caller explicitly asked to skip the check (the ``no_rehash`` bug of E7).
"""

from __future__ import annotations

import os
import re
import threading
import uuid
from abc import ABC, abstractmethod
from pathlib import Path

from fleetcast.util import is_hash, sha256_hex

TEMP = re.compile(r"\.put-[0-9a-f]{32}\.tmp")


class HashMismatch(ValueError):
    pass


class BlobStore(ABC):
    @abstractmethod
    def has(self, digest: str) -> bool: ...

    @abstractmethod
    def get(self, digest: str) -> bytes | None: ...

    @abstractmethod
    def _write(self, digest: str, data: bytes) -> None: ...

    @abstractmethod
    def delete(self, digest: str) -> bool: ...

    @abstractmethod
    def hashes(self) -> set[str]: ...

    @abstractmethod
    def used_bytes(self) -> int: ...

    def put(self, digest: str, data: bytes, verify: bool = True) -> bool:
        """Store; return False if it was already present. Raises HashMismatch."""
        if not is_hash(digest):
            raise ValueError(f"not a chunk name: {digest!r}")
        if verify and sha256_hex(data) != digest:
            raise HashMismatch(digest)
        if self.has(digest):
            return False
        self._write(digest, data)
        return True

    def read_at(self, digest: str, offset: int, length: int) -> bytes | None:
        """``length`` bytes from ``offset`` of a stored chunk, or None if it is not here."""
        data = self.get(digest)
        return None if data is None else data[offset:offset + length]

    def corrupted(self) -> list[str]:
        """Names whose bytes no longer hash to the name (invariant I2 scan)."""
        bad = []
        for digest in sorted(self.hashes()):
            data = self.get(digest)
            if data is None or sha256_hex(data) != digest:
                bad.append(digest)
        return bad


class MemoryBlobStore(BlobStore):
    def __init__(self) -> None:
        self._data: dict[str, bytes] = {}

    def has(self, digest: str) -> bool:
        return digest in self._data

    def get(self, digest: str) -> bytes | None:
        return self._data.get(digest)

    def _write(self, digest: str, data: bytes) -> None:
        self._data[digest] = data

    def delete(self, digest: str) -> bool:
        return self._data.pop(digest, None) is not None

    def hashes(self) -> set[str]:
        return set(self._data)

    def used_bytes(self) -> int:
        return sum(len(value) for value in self._data.values())


class DiskBlobStore(BlobStore):
    def __init__(self, directory: str | Path):
        self.directory = Path(directory)
        self.directory.mkdir(parents=True, exist_ok=True)
        self._lock = threading.Lock()
        self._names: dict[str, int] = {}
        for entry in os.scandir(self.directory):
            if TEMP.fullmatch(entry.name):
                os.unlink(entry.path)
            elif entry.name.endswith(".chunk") and is_hash(entry.name[:-6]):
                self._names[entry.name[:-6]] = entry.stat().st_size

    def _path(self, digest: str) -> Path:
        return self.directory / f"{digest}.chunk"

    def has(self, digest: str) -> bool:
        return digest in self._names

    def get(self, digest: str) -> bytes | None:
        if digest not in self._names:
            return None
        try:
            return self._path(digest).read_bytes()
        except FileNotFoundError:
            return None

    def read_at(self, digest: str, offset: int, length: int) -> bytes | None:
        if digest not in self._names:
            return None
        try:
            with self._path(digest).open("rb") as handle:
                handle.seek(offset)
                return handle.read(length)
        except FileNotFoundError:
            return None

    def _write(self, digest: str, data: bytes) -> None:
        temp = self.directory / f".put-{uuid.uuid4().hex}.tmp"
        with self._lock:
            try:
                with temp.open("xb") as handle:
                    handle.write(data)
                    handle.flush()
                    os.fsync(handle.fileno())
                os.replace(temp, self._path(digest))
                self._names[digest] = len(data)
            finally:
                temp.unlink(missing_ok=True)

    def delete(self, digest: str) -> bool:
        with self._lock:
            if self._names.pop(digest, None) is None:
                return False
            self._path(digest).unlink(missing_ok=True)
            return True

    def hashes(self) -> set[str]:
        return set(self._names)

    def used_bytes(self) -> int:
        return sum(self._names.values())
