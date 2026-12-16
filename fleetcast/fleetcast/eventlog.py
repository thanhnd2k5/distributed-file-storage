"""JSONL event log (contract: docs/log.md).

Every process/role writes one line per state change:
``{"ts": <epoch ms>, "node": "A1", "seq": 17, "ev": "version_switch", ...}``.
``seq`` is per node and strictly increasing, also across restarts (it is
recovered from the tail of the node's own file). Every event also carries ``ri``:
the Raft index of the state the node knew when it wrote the event (design review
N7). Per-node ``seq`` is only a local order; the Raft index is the shared clock.
"""

from __future__ import annotations

import json
import threading
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fleetcast.util import now_ms


class LogSink:
    """Collects events from many nodes: optional directory of JSONL files + memory."""

    def __init__(self, directory: str | Path | None = None, keep_memory: bool = True):
        self.directory = Path(directory) if directory else None
        if self.directory:
            self.directory.mkdir(parents=True, exist_ok=True)
        self.keep_memory = keep_memory
        self.events: list[dict[str, Any]] = []
        self._files: dict[str, Any] = {}
        self._lock = threading.Lock()
        self.subscribers: list[Callable[[dict[str, Any]], None]] = []

    def last_seq(self, node: str) -> int:
        if self.keep_memory:
            for event in reversed(self.events):
                if event["node"] == node:
                    return int(event["seq"])
        if self.directory:
            path = self.directory / f"{node}.jsonl"
            if path.exists():
                last = 0
                with path.open("r", encoding="utf-8") as handle:
                    for line in handle:
                        line = line.strip()
                        if line:
                            try:
                                last = int(json.loads(line)["seq"])
                            except (ValueError, KeyError):
                                continue
                return last
        return 0

    def write(self, event: dict[str, Any]) -> None:
        with self._lock:
            if self.keep_memory:
                self.events.append(event)
            if self.directory:
                handle = self._files.get(event["node"])
                if handle is None:
                    path = self.directory / f"{event['node']}.jsonl"
                    handle = path.open("a", encoding="utf-8")
                    self._files[event["node"]] = handle
                handle.write(json.dumps(event, ensure_ascii=False, separators=(",", ":")) + "\n")
                handle.flush()
        for callback in list(self.subscribers):
            try:
                callback(event)
            except Exception:  # noqa: BLE001 - observers must never break a node
                pass

    def close(self) -> None:
        with self._lock:
            for handle in self._files.values():
                handle.close()
            self._files.clear()


class EventLog:
    """One node's log. Cheap to create; seq continues from the sink's last value."""

    def __init__(self, node: str, sink: LogSink):
        self.node = node
        self.sink = sink
        self.seq = sink.last_seq(node)
        self._lock = threading.Lock()
        self.index_fn: Callable[[], int] | None = None  # the Raft index this node knows

    def emit(self, ev: str, **fields: Any) -> dict[str, Any]:
        with self._lock:
            self.seq += 1
            event = {"ts": round(now_ms(), 3), "node": self.node, "seq": self.seq, "ev": ev}
            if self.index_fn is not None:
                try:
                    event["ri"] = int(self.index_fn())
                except Exception:  # noqa: BLE001 - logging must never break a node
                    event["ri"] = 0
            event.update(fields)
        self.sink.write(event)
        return event


def read_log_dir(directory: str | Path) -> list[dict[str, Any]]:
    """Load every ``*.jsonl`` file; events keep their per-node file order."""
    events: list[dict[str, Any]] = []
    for path in sorted(Path(directory).glob("*.jsonl")):
        with path.open("r", encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line:
                    continue
                try:
                    events.append(json.loads(line))
                except json.JSONDecodeError:
                    continue  # a torn last line of a killed process
    return events


class LogTail:
    """New lines of every ``*.jsonl`` in a directory since the last call (services outside the core,
    like the post-release monitor and the Telegram bot, read each other's events this way).

    ``from_end``: start at the current end of each file that exists now (skip history); files
    that appear later are read from their start.
    """

    def __init__(self, directory: str | Path, from_end: bool = True):
        self.directory = Path(directory)
        self.offsets: dict[Path, int] = {}
        self.partial: dict[Path, str] = {}
        if from_end and self.directory.is_dir():
            for path in self.directory.glob("*.jsonl"):
                try:
                    self.offsets[path] = path.stat().st_size
                except OSError:
                    continue

    def read(self) -> list[dict[str, Any]]:
        fresh: list[dict[str, Any]] = []
        if not self.directory.is_dir():
            return fresh
        for path in sorted(self.directory.glob("*.jsonl")):
            start = self.offsets.get(path, 0)
            try:
                size = path.stat().st_size
            except OSError:
                continue
            if size < start:
                start = 0  # truncated or replaced
            if size == start:
                continue
            with path.open("rb") as handle:
                handle.seek(start)
                chunk = handle.read()
            self.offsets[path] = start + len(chunk)
            text = self.partial.pop(path, "") + chunk.decode("utf-8", errors="replace")
            lines = text.split("\n")
            if not text.endswith("\n"):
                self.partial[path] = lines.pop()
            for line in lines:
                line = line.strip()
                if not line:
                    continue
                try:
                    fresh.append(json.loads(line))
                except json.JSONDecodeError:
                    continue
        fresh.sort(key=lambda e: e.get("ts") or 0)
        return fresh
