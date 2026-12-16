"""Real transport: gRPC (asyncio) with services served from the proto descriptor.

One process may host several node ids (light-machine mode), each with its own
port. Application refusals travel as FAILED_PRECONDITION with a JSON detail
``{"code": ..., "message": ...}``; transport problems become ``NetError``.
"""

from __future__ import annotations

import asyncio
import json
from collections import defaultdict
from typing import NoReturn

import grpc
from google.protobuf.message import Message

from fleetcast.net.base import (
    DATA_METHODS,
    METHODS,
    PACKAGE,
    AppError,
    Handler,
    NetError,
    Network,
    RemoteError,
)
from fleetcast.net.rate import RateLimiter

MAX_MESSAGE = 64 * 1024 * 1024
BIG = 16 * 1024

CHANNEL_OPTIONS = [
    ("grpc.max_send_message_length", MAX_MESSAGE),
    ("grpc.max_receive_message_length", MAX_MESSAGE),
    # Corporate/Windows proxy variables made loopback gRPC hang in DFS V1.
    ("grpc.enable_http_proxy", 0),
    ("grpc.keepalive_time_ms", 10_000),
    # gRPC's default reconnect backoff grows to 120 s: a machine restarted after a few minutes
    # down stayed "tắt" on the dashboard for ~50 s although it was already serving. Retry often:
    # a connect attempt to a dead address is cheap, and every node here is on one host or LAN.
    ("grpc.initial_reconnect_backoff_ms", 500),
    ("grpc.min_reconnect_backoff_ms", 500),
    ("grpc.max_reconnect_backoff_ms", 2_000),
]


WRONG_NODE = "wrong node"


class GrpcNetwork(Network):
    def __init__(self, addresses: dict[str, str], bind_host: str = "0.0.0.0"):
        self.addresses = dict(addresses)
        self.bind_host = bind_host
        self.servers: dict[str, grpc.aio.Server] = {}
        self.channels: dict[str, grpc.aio.Channel] = {}
        self.limiters: dict[str, RateLimiter] = {}
        self.delay: dict[str, float] = defaultdict(float)
        self.corrupt_next: dict[str, int] = defaultdict(int)
        # In-code block table (design review: no Docker network surgery on WSL2):
        # a pair here drops every call between the two nodes, both directions.
        self.blocked: set[frozenset[str]] = set()

    def limiter(self, node_id: str) -> RateLimiter:
        if node_id not in self.limiters:
            self.limiters[node_id] = RateLimiter(0.0)
        return self.limiters[node_id]

    # ------------------------------------------------------------ server --
    async def serve(self, node_id: str, handlers: dict[str, Handler]) -> None:
        by_service: dict[str, dict[str, grpc.RpcMethodHandler]] = defaultdict(dict)
        for name, handler in handlers.items():
            service, method = name.split("/")
            request_type, response_type = METHODS[name]
            by_service[service][method] = grpc.unary_unary_rpc_method_handler(
                self._wrap(node_id, name, handler),
                request_deserializer=request_type.FromString,
                response_serializer=response_type.SerializeToString,
            )
        server = grpc.aio.server(options=CHANNEL_OPTIONS)
        for service, methods in by_service.items():
            server.add_generic_rpc_handlers(
                (grpc.method_handlers_generic_handler(f"{PACKAGE}.{service}", methods),)
            )
        port = self.addresses[node_id].rsplit(":", 1)[1]
        server.add_insecure_port(f"{self.bind_host}:{port}")
        await server.start()
        self.servers[node_id] = server

    def _wrap(self, node_id: str, name: str, handler: Handler):
        async def run(request: Message, context: grpc.aio.ServicerContext) -> Message:
            metadata = dict(context.invocation_metadata() or ())
            src, dst = metadata.get("x-src", ""), metadata.get("x-dst", "")
            if dst and dst != node_id:
                # The caller's channel still points at an address that now belongs to another
                # node (see call()); nothing runs here, the caller reconnects and retries.
                await context.abort(grpc.StatusCode.UNAVAILABLE, f"{WRONG_NODE}: {node_id}, not {dst}")
            if src and frozenset((src, node_id)) in self.blocked:
                await context.abort(grpc.StatusCode.UNAVAILABLE, "blocked by fault table")
            try:
                response = await handler(request)
            except AppError as exc:
                await context.abort(
                    grpc.StatusCode.FAILED_PRECONDITION,
                    json.dumps({"code": exc.code, "message": exc.message}),
                )
            if self.delay.get(node_id):
                await asyncio.sleep(self.delay[node_id])
            if name.endswith("GetChunk") and self.corrupt_next.get(node_id, 0) > 0:
                self.corrupt_next[node_id] -= 1
                data = bytearray(response.data)
                if data:
                    data[len(data) // 2] ^= 0xFF
                response = type(response)(hash=response.hash, data=bytes(data))
            size = response.ByteSize()
            # the pace is between fleet nodes; the operator (caller id "_…") reads at full speed
            if size >= BIG and name in DATA_METHODS and not src.startswith("_"):
                await self.limiter(node_id).send(size)
            return response

        return run

    async def unserve(self, node_id: str) -> None:
        server = self.servers.pop(node_id, None)
        if server is not None:
            await server.stop(grace=0.2)

    # ------------------------------------------------------------ client --
    def _channel(self, dst: str) -> grpc.aio.Channel:
        channel = self.channels.get(dst)
        if channel is None:
            if dst not in self.addresses:
                raise NetError(f"no address for {dst}")
            channel = grpc.aio.insecure_channel(self.addresses[dst], options=CHANNEL_OPTIONS)
            self.channels[dst] = channel
        return channel

    def _forget(self, dst: str) -> None:
        channel = self.channels.pop(dst, None)
        if channel is not None:
            asyncio.ensure_future(channel.close())

    async def call(
        self, src: str, dst: str, method: str, request: Message, timeout: float
    ) -> Message:
        request_type, response_type = METHODS[method]
        if frozenset((src, dst)) in self.blocked:
            await asyncio.sleep(min(timeout, 0.05))
            raise NetError(f"blocked {src}->{dst} {method}")
        size = request.ByteSize()
        if size >= BIG and method in DATA_METHODS:
            await self.limiter(src).send(size)
        for attempt in range(2):
            stub = self._channel(dst).unary_unary(
                f"/{PACKAGE}.{method}",
                request_serializer=request_type.SerializeToString,
                response_deserializer=response_type.FromString,
            )
            try:
                return await stub(request, timeout=timeout,
                                  metadata=(("x-src", src), ("x-dst", dst)))
            except grpc.aio.AioRpcError as exc:
                stale = exc.code() == grpc.StatusCode.UNIMPLEMENTED or (
                    exc.code() == grpc.StatusCode.UNAVAILABLE
                    and (exc.details() or "").startswith(WRONG_NODE)
                )
                if not stale:
                    self._raise(exc, src, dst, method)
                # Every node listens on the same port, so when Docker recreates containers an
                # old IP can come back on another node. The channel kept the address it had
                # resolved and reached that node instead: the dashboard's customer questions
                # got UNIMPLEMENTED from a machine where gw-1 used to be. A new channel
                # resolves the name again. The node refused before running anything, so a
                # second try is safe.
                self._forget(dst)
                if attempt:
                    self._raise(exc, src, dst, method)
        raise AssertionError("unreachable")

    @staticmethod
    def _raise(exc: grpc.aio.AioRpcError, src: str, dst: str, method: str) -> NoReturn:
        if exc.code() == grpc.StatusCode.FAILED_PRECONDITION:
            try:
                detail = json.loads(exc.details() or "{}")
            except json.JSONDecodeError:
                detail = {"code": "REMOTE", "message": exc.details() or ""}
            raise RemoteError(detail.get("code", "REMOTE"), detail.get("message", ""))
        if exc.code() == grpc.StatusCode.UNIMPLEMENTED:
            raise RemoteError("UNIMPLEMENTED", method) from exc
        raise NetError(f"{exc.code().name} {src}->{dst} {method}") from exc

    def block(self, a: str, b: str) -> None:
        self.blocked.add(frozenset((a, b)))

    def unblock_node(self, node_id: str) -> None:
        self.blocked = {pair for pair in self.blocked if node_id not in pair}

    async def close(self) -> None:
        for node_id in list(self.servers):
            await self.unserve(node_id)
        for channel in self.channels.values():
            await channel.close()
        self.channels.clear()
