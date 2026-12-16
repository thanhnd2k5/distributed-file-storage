"""Small helpers shared by every role."""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
from typing import Any

# Request ids of the post-release monitor's probe questions (fleetcast/monitor.py). The gateway
# logs their answers as ``probe_reply`` (never ``user_reply``): probes are not customers.
PROBE_PREFIX = "probe-"


def canonical_json(obj: Any) -> str:
    """The exact text that is hashed or signed: sorted keys, no spaces, UTF-8 safe."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


# Hashing an 8 MiB chunk takes ~10-20 ms; on the event loop that delays heartbeats and
# Raft messages (design review N8). hashlib releases the GIL, so a worker thread helps.
HASH_OFFLOAD = 1 << 20


async def sha256_hex_async(data: bytes) -> str:
    if len(data) < HASH_OFFLOAD:
        return sha256_hex(data)  # small chunks: a thread hop would cost more than it saves
    return await asyncio.to_thread(sha256_hex, data)


def now_ms() -> float:
    return time.time() * 1000.0


def is_hash(value: str) -> bool:
    return (
        isinstance(value, str)
        and len(value) == 64
        and all(c in "0123456789abcdef" for c in value)
    )


async def wait_event(event: asyncio.Event, timeout: float) -> bool:
    """Wait for ``event`` up to ``timeout``; True if it was set.

    Cancel-safe on Python 3.11: there ``asyncio.wait_for`` can swallow a
    cancellation that races with the inner wait finishing (bpo-42130). A loop
    like ``while running: wait_for(kick.wait())`` then never stops and
    ``asyncio.run`` hangs while cancelling leftover tasks.
    """
    try:
        await asyncio.wait_for(event.wait(), timeout)
        set_ = True
    except asyncio.TimeoutError:
        set_ = False
    raise_if_cancelled()
    return set_


def raise_if_cancelled() -> None:
    task = asyncio.current_task()
    if task is not None and task.cancelling():
        raise asyncio.CancelledError
