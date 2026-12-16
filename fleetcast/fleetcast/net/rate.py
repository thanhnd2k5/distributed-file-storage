"""Upload rate limit per node (the "token bucket" of the spec).

On one laptop the network between containers is effectively unlimited, so each
node limits its own outgoing bytes in code. The model is a single FIFO link:
a send of n bytes occupies the link for n / rate seconds after the previous
send finishes. Changing ``rate`` affects later sends (demo: "slow machine 3").

A send cancelled while it waits (its caller gave up: timeout, deadline, a
dead peer) leaves the queue without using the link, and one cancelled while
it is on the link frees the rest of its time, as a closed TCP stream would.
Before, every send booked its slot up front and kept it when cancelled: on a
slow link the abandoned requests piled up until every request timed out.
"""

from __future__ import annotations

import asyncio


class RateLimiter:
    def __init__(self, rate_bps: float = 0.0):
        self.rate = rate_bps
        self._free_at = 0.0
        self._queue: asyncio.Lock | None = None  # FIFO: asyncio.Lock wakes waiters in order

    async def send(self, nbytes: int) -> None:
        if self.rate <= 0 or nbytes <= 0:
            return
        if self._queue is None:
            self._queue = asyncio.Lock()
        async with self._queue:
            if self.rate <= 0:
                return  # the limit was lifted while we waited
            loop = asyncio.get_running_loop()
            now = loop.time()
            start = max(now, self._free_at)
            self._free_at = start + nbytes / self.rate
            try:
                await asyncio.sleep(self._free_at - now)
            except asyncio.CancelledError:
                self._free_at = min(self._free_at, loop.time())
                raise
