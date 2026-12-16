"""Transport contract shared by the simulator and the gRPC transport.

A node exposes handlers keyed by ``"Service/Method"`` (names from
proto/fleetcast.proto). Callers use ``network.call(src, dst, method, request,
timeout)``. Two error families:

* ``NetError``: the message did not make it (node down, partition, timeout).
  The caller may retry elsewhere; the outcome of the remote side is unknown.
* ``RemoteError``: the handler ran and refused with an application ``code``.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Awaitable, Callable

from google.protobuf.message import Message
from google.protobuf.message_factory import GetMessageClass

from fleetcast.gen import fleetcast_pb2 as pb

Handler = Callable[[Message], Awaitable[Message]]

PACKAGE = "fleetcast.v1"


def _method_table() -> dict[str, tuple[type[Message], type[Message]]]:
    table: dict[str, tuple[type[Message], type[Message]]] = {}
    for service in pb.DESCRIPTOR.services_by_name.values():
        for method in service.methods:
            table[f"{service.name}/{method.name}"] = (
                GetMessageClass(method.input_type),
                GetMessageClass(method.output_type),
            )
    return table


METHODS = _method_table()
# Chunk payloads: the only messages a node's upload cap (net/rate.py) queues. Control messages
# (Raft, state summaries, beats, votes) never wait behind chunks, however large: on a link paced
# to a few KiB/s for a demo, a 20 KiB state summary must not stall the Raft leader.
DATA_METHODS = frozenset({"Peer/GetChunk", "Peer/Push", "Origin/GetChunk", "Origin/PutChunk"})


class NetError(Exception):
    """Transport failure: unreachable, refused or timed out."""


class RemoteError(Exception):
    def __init__(self, code: str, message: str = ""):
        super().__init__(f"{code}: {message}" if message else code)
        self.code = code
        self.message = message


class AppError(RemoteError):
    """Raised by handlers to refuse a request with a stable code."""


class Network(ABC):
    @abstractmethod
    async def call(
        self, src: str, dst: str, method: str, request: Message, timeout: float
    ) -> Message: ...

    @abstractmethod
    async def serve(self, node_id: str, handlers: dict[str, Handler]) -> None: ...

    @abstractmethod
    async def unserve(self, node_id: str) -> None: ...

    def limiter(self, node_id: str):  # pragma: no cover - overridden
        return None

    async def close(self) -> None:
        return None


def apply_upload_limit(net: Network, node_id: str, rate_bps: float) -> None:
    """Install the spec's upload limit, unless a fault already set one (kept across restart)."""
    limiter = net.limiter(node_id)
    if limiter is not None and rate_bps > 0 and limiter.rate == 0:
        limiter.rate = rate_bps


def apply_fault(net: Network, node_id: str, request) -> None:
    """Control/SetFault for the simulator and the gRPC transport alike."""
    delay = getattr(net, "delay", None)
    if delay is not None and request.delay_s >= 0:
        delay[node_id] = request.delay_s
    limiter = net.limiter(node_id)
    if limiter is not None and request.rate_bps:
        limiter.rate = 0.0 if request.rate_bps < 0 else request.rate_bps
    corrupt = getattr(net, "corrupt_next", None)
    if corrupt is not None and request.corrupt_next:
        corrupt[node_id] += 1
    if request.unblock_all and hasattr(net, "unblock_node"):
        net.unblock_node(node_id)
    if request.block and hasattr(net, "block"):
        for other in request.block:
            net.block(node_id, other)


def control_handlers(net: Network, node_id: str, log=None) -> dict:
    async def set_fault(request):
        apply_fault(net, node_id, request)
        if log is not None:
            log.emit(
                "fault_set",
                delay_s=request.delay_s,
                rate_bps=request.rate_bps,
                corrupt_next=request.corrupt_next,
                block=list(request.block),
                unblock_all=request.unblock_all,
            )
        return pb.Ack(ok=True)

    return {"Control/SetFault": set_fault}
