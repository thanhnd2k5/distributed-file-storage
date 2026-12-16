"""Client side of the origin cluster, shared by every other role.

Writes go to the Raft leader (following ``NOT_LEADER`` hints across an
election); reads may go to any origin node, preferring the leader.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

from google.protobuf.message import Message

from fleetcast.config import Timing
from fleetcast.net.base import NetError, Network, RemoteError, pb


class OriginUnavailable(Exception):
    pass


def origin_order(digest: str, origin_ids: list[str]) -> list[str]:
    """The origin nodes in the order to write and to read chunk ``digest``.

    The list rotated to start at ``int(digest[:8], 16) % len(origin_ids)``; its first two
    (W = 2) are the chunk's home nodes. The upload puts the chunk there (a dead home
    node's copy falls to the next one), readers ask in this order and the repair copies back
    to a home node first. Every caller must pass the same list in the same order, the spec's
    (``ClusterSpec.origin_ids()``), so all of them compute the same home nodes.
    """
    ids = list(origin_ids)
    if not ids:
        return ids
    try:
        start = int(digest[:8], 16) % len(ids)
    except ValueError:  # not a hex chunk name: keep the list as it is
        start = 0
    return ids[start:] + ids[:start]


class OriginClient:
    def __init__(self, me: str, net: Network, origin_ids: list[str], timing: Timing):
        self.me = me
        self.net = net
        self.origins = list(origin_ids)
        self.timing = timing
        self.leader_hint: str | None = None

    def _order(self) -> list[str]:
        order = list(self.origins)
        if self.leader_hint in order:
            order.remove(self.leader_hint)
            order.insert(0, self.leader_hint)
        return order

    async def call_leader(
        self, method: str, request: Message, timeout: float | None = None, rounds: int = 8
    ) -> Message:
        timeout = timeout or self.timing.rpc_timeout * 3
        last: Exception | None = None
        for attempt in range(rounds):
            tried: set[str] = set()
            queue = self._order()
            while queue:
                node = queue.pop(0)
                if node in tried:
                    continue
                tried.add(node)
                try:
                    reply = await self.net.call(self.me, node, method, request, timeout)
                except RemoteError as exc:
                    last = exc
                    if exc.code == "NOT_LEADER":
                        if exc.message and exc.message in self.origins:
                            self.leader_hint = exc.message
                            if exc.message not in tried:
                                queue.insert(0, exc.message)
                        continue
                    raise
                except NetError as exc:
                    last = exc
                    if self.leader_hint == node:
                        self.leader_hint = None
                    continue
                if isinstance(reply, pb.SubmitReply) and not reply.ok and reply.leader_hint:
                    self.leader_hint = reply.leader_hint
                    if reply.leader_hint not in tried:
                        queue.insert(0, reply.leader_hint)
                    continue
                if isinstance(reply, pb.SubmitReply) and not reply.ok and not reply.error:
                    # "not the leader, and no leader known yet": an election is running. That is
                    # not a refusal of the command; wait for the round and ask again.
                    last = RemoteError("NOT_LEADER", f"{node}: no leader known yet")
                    if self.leader_hint == node:
                        self.leader_hint = None
                    continue
                self.leader_hint = node
                return reply
            await asyncio.sleep(self.timing.raft_election_min * (1 + attempt * 0.5))
        raise OriginUnavailable(f"no origin leader for {method}: {last}")

    async def call_any(self, method: str, request: Message, timeout: float | None = None) -> Message:
        timeout = timeout or self.timing.rpc_timeout
        last: Exception | None = None
        for node in self._order():
            try:
                return await self.net.call(self.me, node, method, request, timeout)
            except (NetError, RemoteError) as exc:
                last = exc
        raise OriginUnavailable(f"no origin answered {method}: {last}")

    async def get_chunk(self, digest: str, timeout: float | None = None) -> bytes:
        """One chunk from the origin, asking its nodes in ``origin_order`` (home nodes first).
        The caller re-hashes the data."""
        timeout = timeout or self.timing.rpc_timeout
        request = pb.GetChunkRequest(hash=digest, requester=self.me)
        last: Exception | None = None
        for node in origin_order(digest, self.origins):
            try:
                reply = await self.net.call(self.me, node, "Origin/GetChunk", request, timeout)
            except (NetError, RemoteError) as exc:
                last = exc
                continue
            return reply.data
        raise OriginUnavailable(f"no origin node has {digest[:12]}: {last}")

    async def get_state(self, confirmed: bool = False) -> pb.StateReply:
        """Any origin node's applied state, or (confirmed) a ReadIndex read at the leader."""
        if confirmed:
            reply = await self.call_leader(
                "Origin/GetState", pb.StateRequest(requester=self.me, confirmed=True),
                timeout=self.timing.rpc_timeout * 3, rounds=2,
            )
        else:
            reply = await self.call_any("Origin/GetState", pb.StateRequest(requester=self.me))
        if reply.leader and reply.leader in self.origins:
            self.leader_hint = reply.leader
        return reply

    async def submit_signed(self, signed: dict[str, str], timeout: float | None = None) -> dict[str, Any]:
        """Send an operator-signed command ({"body", "sig"}) to the Raft leader."""
        reply = await self.call_leader(
            "Origin/Submit",
            pb.SubmitRequest(signed_json=json.dumps(signed)),
            timeout=timeout or self.timing.rpc_timeout * 10,
        )
        if not reply.ok:
            raise RemoteError("REJECTED", reply.error)
        result = json.loads(reply.result_json) if reply.result_json else {}
        result["raft_index"] = reply.index
        return result

    async def beat(self, request: pb.BeatMsg) -> pb.BeatReply | None:
        """One liveness beat to the Raft leader; None when no leader answered."""
        for _ in range(2):
            node = self.leader_hint or self.origins[0]
            try:
                reply = await self.net.call(self.me, node, "Origin/Beat", request,
                                            self.timing.rpc_timeout)
            except (NetError, RemoteError):
                self.leader_hint = self._next_after(node)
                continue
            if reply.ok:
                self.leader_hint = node
                return reply
            self.leader_hint = reply.leader if reply.leader in self.origins else self._next_after(node)
        return None

    def _next_after(self, node: str) -> str:
        if node not in self.origins:
            return self.origins[0]
        return self.origins[(self.origins.index(node) + 1) % len(self.origins)]
