"""In-process simulated network: the laptop-sized stand-in for 20 containers.

Supports everything the fault buttons need: kill/restart a node, cut a group in
two, block a single link, add delay to a machine (Toxiproxy-like), limit a
machine's upload rate (token bucket) and corrupt the next chunk it serves.
Handlers run as their own tasks, like a real server: a caller that times out
does not cancel the work on the other side, but killing the callee does.

Physical sites (``configure_sites``): every node belongs to a site (a room's
LAN, or "dc" for the origin and services). Bytes that cross sites are counted,
and large messages leaving a room's site share one egress link per site
(``inter_rate``), so "bytes between rooms" can be measured and limited (E1/E2).
The "dc" site is not limited: the origin's own upload limit already models it.
"""

from __future__ import annotations

import asyncio
import random
from collections import defaultdict

from google.protobuf.message import Message

from fleetcast.net.base import DATA_METHODS, METHODS, Handler, NetError, Network, RemoteError
from fleetcast.net.rate import RateLimiter
from fleetcast.util import raise_if_cancelled

BIG = 16 * 1024  # messages smaller than this skip the rate limiter


class SimNetwork(Network):
    def __init__(self, latency: float = 0.0005, jitter: float = 0.0002, seed: int = 0):
        self.latency = latency
        self.jitter = jitter
        self.rng = random.Random(seed)
        self.handlers: dict[str, dict[str, Handler]] = {}
        self.partition: dict[str, str] = {}
        self.blocked: set[frozenset[str]] = set()
        self.delay: dict[str, float] = defaultdict(float)
        self.limiters: dict[str, RateLimiter] = {}
        self.corrupt_next: dict[str, int] = defaultdict(int)
        self.inflight: dict[str, set[asyncio.Task]] = defaultdict(set)
        self.bytes_out: dict[str, int] = defaultdict(int)
        self.calls = 0
        # physical sites: traffic accounting and the shared inter-site link
        self.site_of: dict[str, str] = {}
        self.inter_rate = 0.0
        self.site_limiters: dict[str, RateLimiter] = {}
        self.cross_site_bytes = 0
        self.cross_room_bytes = 0  # between two room sites (neither end is "dc"), all messages
        self.cross_room_data_bytes = 0  # the same, large messages only (chunk payloads)
        self.site_bytes: dict[tuple[str, str], int] = defaultdict(int)

    # ------------------------------------------------------------ control --
    async def serve(self, node_id: str, handlers: dict[str, Handler]) -> None:
        self.handlers[node_id] = handlers

    async def unserve(self, node_id: str) -> None:
        self.handlers.pop(node_id, None)
        for task in list(self.inflight.pop(node_id, set())):
            task.cancel()

    def limiter(self, node_id: str) -> RateLimiter:
        if node_id not in self.limiters:
            self.limiters[node_id] = RateLimiter(0.0)
        return self.limiters[node_id]

    def configure_sites(self, site_of: dict[str, str], inter_rate: float = 0.0) -> None:
        """Assign nodes to physical sites. Unknown ids (clients like "_client") are "dc"."""
        self.site_of = dict(site_of)
        self.inter_rate = inter_rate
        self.site_limiters = {}

    def site(self, node_id: str) -> str:
        return self.site_of.get(node_id, "dc")

    async def _send(self, sender: str, receiver: str, size: int, data: bool = True) -> None:
        """One payload from ``sender`` to ``receiver``: node link (chunk payloads only,
        ``DATA_METHODS``), then the site link."""
        if size >= BIG and data:
            await self.limiter(sender).send(size)
        self.bytes_out[sender] += size
        if not self.site_of:
            return
        a, b = self.site(sender), self.site(receiver)
        if a == b:
            return
        if size >= BIG and self.inter_rate > 0 and a != "dc":
            if a not in self.site_limiters:
                self.site_limiters[a] = RateLimiter(self.inter_rate)
            await self.site_limiters[a].send(size)
        self.cross_site_bytes += size
        self.site_bytes[(a, b)] += size
        if a != "dc" and b != "dc":
            self.cross_room_bytes += size
            if size >= BIG:
                self.cross_room_data_bytes += size

    def set_rate(self, node_id: str, rate_bps: float) -> None:
        self.limiter(node_id).rate = rate_bps

    def set_delay(self, node_id: str, seconds: float) -> None:
        self.delay[node_id] = seconds

    def split(self, *sides: list[str]) -> None:
        """Put each list of nodes in its own partition (nodes not listed stay in "")."""
        for label, side in enumerate(sides, start=1):
            for node in side:
                self.partition[node] = f"p{label}"

    def block(self, a: str, b: str) -> None:
        self.blocked.add(frozenset((a, b)))

    def unblock_node(self, node_id: str) -> None:
        self.blocked = {pair for pair in self.blocked if node_id not in pair}

    def heal(self) -> None:
        self.partition.clear()
        self.blocked.clear()

    def reachable(self, a: str, b: str) -> bool:
        if frozenset((a, b)) in self.blocked:
            return False
        return self.partition.get(a, "") == self.partition.get(b, "")

    # --------------------------------------------------------------- call --
    def _hop(self, node: str) -> float:
        return self.latency + self.rng.random() * self.jitter + self.delay.get(node, 0.0)

    async def call(
        self, src: str, dst: str, method: str, request: Message, timeout: float
    ) -> Message:
        self.calls += 1
        try:
            response = await asyncio.wait_for(self._deliver(src, dst, method, request), timeout)
        except asyncio.TimeoutError as exc:
            raise_if_cancelled()
            raise NetError(f"timeout {src}->{dst} {method}") from exc
        raise_if_cancelled()  # see util.wait_event: 3.11 wait_for may drop a cancellation
        return response

    async def _deliver(self, src: str, dst: str, method: str, request: Message) -> Message:
        if method not in METHODS:
            raise RemoteError("UNIMPLEMENTED", method)
        await asyncio.sleep(self._hop(src))
        if not self.reachable(src, dst):
            await asyncio.Event().wait()  # lost in a partition: only the timeout ends it
        if src not in self.handlers and not src.startswith("_"):
            # A killed node's leftover task cannot send ("_" marks external clients).
            raise NetError(f"{src} is down")
        node_handlers = self.handlers.get(dst)
        if node_handlers is None:
            raise NetError(f"{dst} is down")
        handler = node_handlers.get(method)
        if handler is None:
            raise RemoteError("UNIMPLEMENTED", f"{dst} does not serve {method}")
        await self._send(src, dst, request.ByteSize(), method in DATA_METHODS)

        task = asyncio.ensure_future(handler(request))
        bucket = self.inflight[dst]
        bucket.add(task)
        task.add_done_callback(bucket.discard)
        try:
            response = await asyncio.shield(task)
        except asyncio.CancelledError:
            current = asyncio.current_task()
            if current is not None and current.cancelling():
                raise  # the caller itself is being cancelled: never swallow that
            raise NetError(f"{dst} died while handling {method}") from None

        if method.endswith("GetChunk") and self.corrupt_next.get(dst, 0) > 0:
            self.corrupt_next[dst] -= 1
            data = bytearray(response.data)
            if data:
                data[len(data) // 2] ^= 0xFF
            response = type(response)(hash=response.hash, data=bytes(data))
        # the pace is between fleet nodes; the operator (caller id "_…") reads at full speed
        await self._send(dst, src, response.ByteSize(), method in DATA_METHODS and not src.startswith("_"))
        await asyncio.sleep(self._hop(dst))
        if dst not in self.handlers:
            raise NetError(f"{dst} died before replying")
        if not self.reachable(src, dst):
            await asyncio.Event().wait()
        return response
