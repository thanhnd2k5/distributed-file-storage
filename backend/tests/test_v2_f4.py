"""Targeted F4 unit tests for scrub config, two-tier ReadBudget, and StorageClient.scrub."""

import hashlib
import time
from contextlib import nullcontext
from threading import Event
from uuid import uuid4

import grpc
import pytest
import v2_storage_pb2 as pb
import v2_storage_pb2_grpc as rpc

from metadata.v2.repository import JobLease
from metadata.v2.runtime import worker_config
from metadata.v2.storage_client import ScrubResult, StorageClient, key_for
from metadata.v2.worker import KINDS, ReadBudget, Work, Worker, WorkerConfig


class _RpcError(grpc.RpcError):
    def __init__(self, code, details="boom"):
        super().__init__(details)
        self._code = code
        self._details = details

    def code(self):
        return self._code

    def details(self):
        return self._details


def _sample_alloc(data=b"hello-f4-scrub"):
    digest = hashlib.sha256(data).hexdigest()
    return {
        "allocation_id": uuid4(),
        "chunk_id": uuid4(),
        "namespace_id": uuid4(),
        "recovery_epoch": uuid4(),
        "node_id": "node-1",
        "incarnation": uuid4(),
        "generation": 1,
        "size_bytes": len(data),
        "checksum_sha256": digest,
        "endpoint": "127.0.0.1:59999",
        "failure_domain": "domain-1",
    }


def _work(stopping=None, *, read_budget=None, secondary_budget=None, lost=False):
    class _Repo:
        def renew_job(self, lease, seconds):
            return not lost

    stopping = stopping or Event()
    lease = JobLease(
        job_id=uuid4(),
        owner=uuid4(),
        token=1,
    )
    return Work(
        _Repo(),
        lease,
        WorkerConfig(job_seconds=30, renew_seconds=10, shutdown_seconds=2),
        stopping,
        read_budget=read_budget,
        secondary_budget=secondary_budget,
    )


def _valid_frames(alloc, data, *, corrupt_bytes=False, corrupt_footer=False):
    spec = pb.ChunkSpec(
        chunk_id=str(alloc["chunk_id"]),
        size_bytes=alloc["size_bytes"],
        checksum_sha256=alloc["checksum_sha256"],
    )
    payload = (b"X" + data[1:]) if corrupt_bytes else data
    actual_digest = "0" * 64 if corrupt_footer else hashlib.sha256(payload).hexdigest()
    record = pb.AllocationRecord(
        key=key_for(alloc),
        generation=alloc["generation"],
        state=pb.STORED,
        chunk=spec,
        actual_size_bytes=len(payload),
        actual_checksum_sha256=actual_digest,
    )
    yield pb.GetChunkFrame(header=record)
    yield pb.GetChunkFrame(block=pb.DataBlock(offset=0, data=payload))
    yield pb.GetChunkFrame(
        footer=pb.GetChunkFooter(
            actual_size_bytes=len(payload),
            actual_checksum_sha256=actual_digest,
        )
    )


def test_kinds_and_scrub_config_validation():
    assert KINDS == ("CLEANUP", "RECONCILE", "FINALIZE", "REPAIR", "SCRUB")
    assert WorkerConfig(jobs_per_kind=4).jobs_per_kind == 4
    with pytest.raises(ValueError):
        WorkerConfig(jobs_per_kind=5)


@pytest.mark.parametrize("value", [0, -1, True, 1.5])
def test_scrub_bytes_per_second_requires_positive_int(value):
    with pytest.raises(ValueError):
        WorkerConfig(scrub_bytes_per_second=value)


@pytest.mark.parametrize("value", [0, -1, float("nan"), float("inf"), True])
@pytest.mark.parametrize("field", ["scrub_scan_seconds", "scrub_interval_seconds"])
def test_scrub_intervals_require_finite_positive_seconds(field, value):
    with pytest.raises(ValueError):
        WorkerConfig(**{field: value})


def test_worker_config_env_parses_scrub_settings(monkeypatch):
    monkeypatch.setenv("V2_WORKER_SCRUB_BYTES_PER_SECOND", "4096")
    monkeypatch.setenv("V2_WORKER_SCRUB_SCAN_SECONDS", "2.5")
    monkeypatch.setenv("V2_WORKER_SCRUB_INTERVAL_SECONDS", "120.0")
    cfg = worker_config()
    assert cfg.scrub_bytes_per_second == 4096
    assert cfg.scrub_scan_seconds == 2.5
    assert cfg.scrub_interval_seconds == 120.0


def test_worker_caps_scrub_budget_by_read_bytes_per_second():
    class _Repo:
        pass

    w = Worker(
        _Repo(),
        config=WorkerConfig(read_bytes_per_second=65536, scrub_bytes_per_second=16 * 1024**2),
    )
    try:
        assert w.scrub_budget.rate == 65536
        assert w.read_budget.rate == 65536
    finally:
        w.close()


def test_secondary_budget_paces_before_charging_shared_read_budget():
    read_budget = ReadBudget(10_000_000)
    scrub_budget = ReadBudget(2_000)  # 2 KB/s -> each 512 B schedules +0.256s
    order = []
    orig_read = read_budget.reserve
    orig_scrub = scrub_budget.reserve
    stopping = Event()

    def wrapped_scrub(size):
        order.append(("scrub", size))
        return orig_scrub(size)

    def wrapped_read(size):
        order.append(("read", size))
        return orig_read(size)

    read_budget.reserve = wrapped_read
    scrub_budget.reserve = wrapped_scrub
    work = _work(stopping, read_budget=read_budget, secondary_budget=scrub_budget)
    started = time.monotonic()
    work.consume(512)
    due_first = scrub_budget.due
    work.consume(512)
    elapsed = time.monotonic() - started
    due_before_stop = scrub_budget.due
    stopping.set()
    with pytest.raises(BaseException):
        work.consume(512)
    assert order == [("scrub", 512), ("read", 512), ("scrub", 512), ("read", 512)]
    assert elapsed >= 0.2
    assert due_before_stop > due_first
    assert scrub_budget.due >= due_before_stop


class _FakeStream:
    def __init__(self, iterator):
        self._iterator = iter(iterator)

    def __iter__(self):
        return self._iterator

    def cancel(self):
        return True


class _FakeFuture:
    def __init__(self, fn):
        self._fn = fn

    def result(self, timeout=None):
        return self._fn()

    def cancel(self):
        return True


class _UnaryMethod:
    def __init__(self, fn):
        self._fn = fn

    def __call__(self, req, timeout=None):
        return self._fn(req, timeout)

    def future(self, req, timeout=None):
        return _FakeFuture(lambda: self._fn(req, timeout))


class _FakeStub:
    def __init__(self, *, get_chunk, inspect=None, health=None):
        self._get_chunk = get_chunk
        self._inspect = inspect
        self._health = health
        self.inspect_calls = 0
        self.health_calls = 0
        self.InspectAllocation = _UnaryMethod(self._do_inspect)
        self.HealthCheck = _UnaryMethod(self._do_health)

    def GetChunk(self, req, timeout=None):
        return _FakeStream(self._get_chunk(req, timeout))

    def _do_inspect(self, req, timeout=None):
        self.inspect_calls += 1
        if self._inspect is None:
            raise AssertionError("InspectAllocation not expected")
        return self._inspect(req, timeout)

    def _do_health(self, req, timeout=None):
        self.health_calls += 1
        if self._health is None:
            raise AssertionError("HealthCheck not expected")
        return self._health(req, timeout)


def _wire_fake_stub(monkeypatch, stub):
    monkeypatch.setattr(StorageClient, "channel", staticmethod(lambda d: nullcontext(object())))
    monkeypatch.setattr(rpc, "StorageServiceStub", lambda channel: stub)


def test_scrub_verified_streams_bytes_through_work_consume(monkeypatch):
    data = b"verified-scrub-payload" * 10
    alloc = _sample_alloc(data)
    read_budget = ReadBudget(10_000_000)
    scrub_budget = ReadBudget(10_000_000)
    work = _work(read_budget=read_budget, secondary_budget=scrub_budget)
    stub = _FakeStub(get_chunk=lambda req, timeout: _valid_frames(alloc, data))
    _wire_fake_stub(monkeypatch, stub)
    res = StorageClient().scrub(alloc, work)
    assert res == ScrubResult("VERIFIED")
    assert stub.inspect_calls == 0
    assert stub.health_calls == 0


@pytest.mark.parametrize(
    ("code", "expected_outcome"),
    [
        (grpc.StatusCode.DATA_LOSS, "CORRUPT"),
        (grpc.StatusCode.ALREADY_EXISTS, "CORRUPT"),
        (grpc.StatusCode.NOT_FOUND, "MISSING"),
    ],
)
def test_scrub_maps_direct_grpc_errors(monkeypatch, code, expected_outcome):
    alloc = _sample_alloc(b"abc")
    stub = _FakeStub(
        get_chunk=lambda req, timeout: (_ for _ in ()).throw(_RpcError(code, code.name))
    )
    _wire_fake_stub(monkeypatch, stub)
    res = StorageClient().scrub(alloc, _work())
    assert res == ScrubResult(expected_outcome, code.name)


def test_scrub_maps_corrupt_stream_and_ack_to_corrupt(monkeypatch):
    data = b"good-bytes"
    alloc = _sample_alloc(data)
    stub = _FakeStub(get_chunk=lambda req, timeout: _valid_frames(alloc, data, corrupt_bytes=True))
    _wire_fake_stub(monkeypatch, stub)
    res = StorageClient().scrub(alloc, _work())
    assert res == ScrubResult("CORRUPT", "INVALID_STORAGE_ACK")

    # Missing footer yields INVALID_STORAGE_STREAM -> CORRUPT
    no_footer = list(_valid_frames(alloc, data))[:-1]
    stub_stream = _FakeStub(get_chunk=lambda req, timeout: iter(no_footer))
    _wire_fake_stub(monkeypatch, stub_stream)
    res2 = StorageClient().scrub(alloc, _work())
    assert res2 == ScrubResult("CORRUPT", "INVALID_STORAGE_STREAM")


@pytest.mark.parametrize(
    ("state", "include_chunk", "expected"),
    [
        (pb.DELETED, False, ScrubResult("MISSING", "ALLOCATION_DELETED")),
        (pb.CORRUPT, True, ScrubResult("CORRUPT", "STORAGE_MARKED_CORRUPT")),
    ],
)
def test_scrub_failed_precondition_inspects_deleted_without_chunk_and_corrupt(
    monkeypatch, state, include_chunk, expected
):
    alloc = _sample_alloc(b"abc")
    chunk = (
        pb.ChunkSpec(
            chunk_id=str(alloc["chunk_id"]),
            size_bytes=alloc["size_bytes"],
            checksum_sha256=alloc["checksum_sha256"],
        )
        if include_chunk
        else None
    )
    stub = _FakeStub(
        get_chunk=lambda req, timeout: (_ for _ in ()).throw(
            _RpcError(grpc.StatusCode.FAILED_PRECONDITION, "state")
        ),
        inspect=lambda req, timeout: pb.AllocationRecord(
            key=req.key,
            generation=alloc["generation"],
            state=state,
            chunk=chunk,
        ),
    )
    _wire_fake_stub(monkeypatch, stub)
    res = StorageClient().scrub(alloc, _work())
    assert res == expected
    assert stub.inspect_calls == 1
    assert stub.health_calls == 0


def test_scrub_failed_precondition_inspect_not_found_is_missing(monkeypatch):
    alloc = _sample_alloc(b"abc")
    stub = _FakeStub(
        get_chunk=lambda req, timeout: (_ for _ in ()).throw(
            _RpcError(grpc.StatusCode.FAILED_PRECONDITION, "missing")
        ),
        inspect=lambda req, timeout: (_ for _ in ()).throw(
            _RpcError(grpc.StatusCode.NOT_FOUND, "no row")
        ),
    )
    _wire_fake_stub(monkeypatch, stub)
    res = StorageClient().scrub(alloc, _work())
    assert res == ScrubResult("MISSING", "NOT_FOUND")
    assert stub.inspect_calls == 1
    assert stub.health_calls == 0


@pytest.mark.parametrize(
    ("wrong_scope", "recovery_required"),
    [
        (True, False),
        (False, True),
    ],
)
def test_scrub_failed_precondition_falls_back_to_health_for_scope_or_recovery(
    monkeypatch, wrong_scope, recovery_required
):
    alloc = _sample_alloc(b"abc")

    def health(req, timeout):
        scope = pb.NodeScope(
            namespace_id=str(uuid4() if wrong_scope else alloc["namespace_id"]),
            recovery_epoch=str(alloc["recovery_epoch"]),
            node_id=alloc["node_id"],
            node_incarnation=str(alloc["incarnation"]),
        )
        return pb.HealthCheckResponse(
            scope=scope,
            failure_domain=alloc["failure_domain"],
            writable=True,
            recovery_required=recovery_required,
            filesystem_capacity_bytes=100,
            filesystem_available_bytes=90,
            committed_bytes=0,
            temporary_bytes=0,
            ledger_bytes=0,
        )

    stub = _FakeStub(
        get_chunk=lambda req, timeout: (_ for _ in ()).throw(
            _RpcError(grpc.StatusCode.FAILED_PRECONDITION, "scope")
        ),
        inspect=lambda req, timeout: (_ for _ in ()).throw(
            _RpcError(grpc.StatusCode.FAILED_PRECONDITION, "scope")
        ),
        health=health,
    )
    _wire_fake_stub(monkeypatch, stub)
    res = StorageClient().scrub(alloc, _work())
    assert res.outcome == "SCOPE_MISMATCH"
    assert stub.inspect_calls == 1
    assert stub.health_calls == 1


@pytest.mark.parametrize(
    "code",
    [grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED],
)
def test_scrub_transient_errors_raise_without_marking_corrupt_or_missing(monkeypatch, code):
    alloc = _sample_alloc(b"abc")
    stub = _FakeStub(
        get_chunk=lambda req, timeout: (_ for _ in ()).throw(_RpcError(code, "transient"))
    )
    _wire_fake_stub(monkeypatch, stub)
    with pytest.raises(grpc.RpcError):
        StorageClient().scrub(alloc, _work())
