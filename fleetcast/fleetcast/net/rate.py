"""Upload rate limit per node (the "token bucket" of the spec).

On one laptop the network between containers is effectively unlimited, so each
node limits its own outgoing bytes in code. The model is a single FIFO link:
a send of n bytes occupies the link for n / rate seconds after the previous
send finishes. Changing ``rate`` affects later sends (demo: "slow machine 3").
"""

from __future__ import annotations

import asyncio


class RateLimiter:
    def __init__(self, rate_bps: float = 0.0):
        self.rate = rate_bps
        self._free_at = 0.0

    async def send(self, nbytes: int) -> None:
        if self.rate <= 0 or nbytes <= 0:
            return
        loop = asyncio.get_running_loop()
        now = loop.time()
        start = max(now, self._free_at)
        self._free_at = start + nbytes / self.rate
        await asyncio.sleep(self._free_at - now)
