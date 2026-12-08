"""Unit and local TCP checks for H1 database HA helpers and multi-origin JsonClient."""

import asyncio
import gc
import json
import socket
import weakref
from types import SimpleNamespace
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import OperationalError

from metadata.v2.db import (
    build_engine,
    clear_sync_rep_warning,
    consume_sync_rep_warning,
    engine_failover_disconnects,
    env_flag,
    is_sync_rep_cancel_warning,
    parse_database_url,
)
from metadata.v2.http import JsonClient
from metadata.v2.repository import DomainError
from metadata.v2.worker import Worker, WorkerConfig


def test_parse_database_url_single_and_multihost():
    single = "postgresql+psycopg://dfs_v2:pw@postgres:5432/dfs_v2"
    url, extra = parse_database_url(single)
    assert url == single
    assert extra == {}

    multi = (
        "postgresql+psycopg://dfs_v2:pw@pg-router-1:5432,pg-router-2:5433/dfs_v2"
        "?target_session_attrs=read-write"
    )
    url, extra = parse_database_url(multi)
    assert url == "postgresql+psycopg://dfs_v2:pw@/dfs_v2?target_session_attrs=read-write"
    assert extra == {"host": "pg-router-1,pg-router-2", "port": "5432,5433"}

    default_port = "postgresql+psycopg://u:p@h1,h2:6432/db"
    url, extra = parse_database_url(default_port)
    assert url == "postgresql+psycopg://u:p@/db"
    assert extra == {"host": "h1,h2", "port": "5432,6432"}

    ipv6 = "postgresql+psycopg://u:p@[::1]:5432,[::1]/db"
    url, extra = parse_database_url(ipv6)
    assert extra == {"host": "::1,::1", "port": "5432,5432"}

    for invalid in (
        "not-a-url",
        "postgresql+psycopg://u:p@h1:5432,/db",
        "postgresql+psycopg://u:p@h1:99999,h2:5432/db",
        "postgresql+psycopg://u:p@h1:abc,h2:5432/db",
        "postgresql+psycopg://u:p@[::1,h2:5432/db",
    ):
        with pytest.raises(ValueError):
            parse_database_url(invalid)


def test_env_flag_parsing(monkeypatch):
    monkeypatch.delenv("V2_TEST_FLAG", raising=False)
    assert env_flag("V2_TEST_FLAG", False) is False
    assert env_flag("V2_TEST_FLAG", True) is True
    for raw in ("1", "true", "TRUE", "yes", "on"):
        monkeypatch.setenv("V2_TEST_FLAG", raw)
        assert env_flag("V2_TEST_FLAG", False) is True
    for raw in ("0", "false", "FALSE", "no", "off"):
        monkeypatch.setenv("V2_TEST_FLAG", raw)
        assert env_flag("V2_TEST_FLAG", True) is False
    monkeypatch.setenv("V2_TEST_FLAG", "maybe")
    with pytest.raises(ValueError):
        env_flag("V2_TEST_FLAG", False)


def test_sync_rep_cancel_warning_detection():
    assert is_sync_rep_cancel_warning(
        SimpleNamespace(
            message_primary="canceling wait for synchronous replication due to user request",
            message_detail="The transaction has already committed locally, "
            "but might not have been replicated to the standby.",
        )
    )
    assert is_sync_rep_cancel_warning(
        SimpleNamespace(
            message_primary="something else",
            message_detail="The transaction might not have been replicated to the standby.",
        )
    )
    assert not is_sync_rep_cancel_warning(
        SimpleNamespace(message_primary="there is no transaction in progress", message_detail=None)
    )
    assert not is_sync_rep_cancel_warning(None)


def test_build_engine_tracks_failover_sqlstate_and_notice_flag():
    disconnects = []
    engine = build_engine(
        "sqlite:///:memory:",
        ha_mode=False,
        on_disconnect=lambda: disconnects.append(1),
    )
    try:
        assert engine_failover_disconnects(engine) == 0
        with engine.connect() as conn:
            clear_sync_rep_warning(conn)
            assert consume_sync_rep_warning(conn) is False
            conn.info["sync_rep_canceled"] = True
            assert consume_sync_rep_warning(conn) is True
            assert consume_sync_rep_warning(conn) is False

        # Simulate a ReadOnlySqlTransaction (25006) error through SQLAlchemy's handle_error hook.
        class _FakeReadOnly(Exception):
            sqlstate = "25006"

        class _FakeUnique(Exception):
            sqlstate = "23505"

        ctx_ro = SimpleNamespace(
            original_exception=_FakeReadOnly("read only"),
            is_disconnect=False,
            invalidate_pool_on_disconnect=False,
        )
        engine.dialect.dispatch.handle_error(ctx_ro)
        assert ctx_ro.is_disconnect is True
        assert ctx_ro.invalidate_pool_on_disconnect is True
        assert engine_failover_disconnects(engine) == 1
        assert len(disconnects) == 1

        ctx_uq = SimpleNamespace(
            original_exception=_FakeUnique("duplicate"),
            is_disconnect=False,
            invalidate_pool_on_disconnect=False,
        )
        engine.dialect.dispatch.handle_error(ctx_uq)
        assert ctx_uq.is_disconnect is False
        assert engine_failover_disconnects(engine) == 1

        # Verify SQLite connection still executes cleanly after non-fatal hook check.
        with engine.connect() as conn:
            assert conn.execute(text("SELECT 1")).scalar_one() == 1
    finally:
        engine.dispose()

    # Invalid connect target raises OperationalError when attempting real connect.
    bad_engine = build_engine(
        "postgresql+psycopg://u:p@127.0.0.1:1/db",
        ha_mode=True,
        connect_timeout=1,
    )
    try:
        with pytest.raises(OperationalError):
            with bad_engine.connect():
                pass
    finally:
        bad_engine.dispose()


def _unused_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


async def _start_json_server(label: str, *, drop_after_read: bool = False):
    hits = []

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter):
        try:
            buf = bytearray()
            while b"\r\n\r\n" not in buf:
                chunk = await asyncio.wait_for(reader.read(4096), timeout=2.0)
                if not chunk:
                    break
                buf.extend(chunk)
            header_part, _, rest = bytes(buf).partition(b"\r\n\r\n")
            content_length = 0
            for line in header_part.split(b"\r\n")[1:]:
                if line.lower().startswith(b"content-length:"):
                    content_length = int(line.split(b":", 1)[1].strip())
            body = bytearray(rest)
            while len(body) < content_length:
                chunk = await asyncio.wait_for(reader.read(4096), timeout=2.0)
                if not chunk:
                    break
                body.extend(chunk)
            hits.append(header_part + b"\r\n\r\n" + bytes(body))
            if drop_after_read:
                writer.close()
                await writer.wait_closed()
                return
            payload = json.dumps({"server": label, "ok": True}).encode()
            response = (
                b"HTTP/1.1 200 OK\r\n"
                b"Content-Type: application/json\r\n"
                + f"Content-Length: {len(payload)}\r\n".encode()
                + b"Connection: close\r\n\r\n"
                + payload
            )
            writer.write(response)
            await writer.drain()
            if writer.can_write_eof():
                writer.write_eof()
        finally:
            writer.close()
            try:
                await writer.wait_closed()
            except OSError:
                pass

    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    return server, port, hits


def test_json_client_multi_origin_connect_failover_and_no_replay():
    async def scenario():
        dead_port = _unused_port()
        srv_a, port_a, hits_a = await _start_json_server("a")
        srv_b, port_b, hits_b = await _start_json_server("b")
        srv_drop, port_drop, hits_drop = await _start_json_server("drop", drop_after_read=True)
        try:
            epoch = uuid4()

            # 1. Dead origin #1 fails at TCP connect -> transparently connects to live origin #2.
            client = JsonClient(
                f"http://127.0.0.1:{dead_port},http://127.0.0.1:{port_a}",
                f"http://127.0.0.1:{port_a}",
                epoch,
                timeout=5,
            )
            result = await client.call("GET", "/health/ready")
            assert result == {"server": "a", "ok": True}
            assert len(hits_a) == 1

            # 2. Round-robin across two healthy origins without sticky session.
            rr_client = JsonClient(
                f"http://127.0.0.1:{port_a},http://127.0.0.1:{port_b}",
                f"http://127.0.0.1:{port_a},http://127.0.0.1:{port_b}",
                epoch,
                timeout=3,
            )
            seen = set()
            for _ in range(4):
                res = await rr_client.call("GET", "/api/v2/config")
                seen.add(res["server"])
            assert seen == {"a", "b"}

            # 3. Crash AFTER TCP connect and request bytes sent MUST NOT replay on origin #2.
            before_b = len(hits_b)
            no_replay = JsonClient(
                f"http://127.0.0.1:{port_drop},http://127.0.0.1:{port_b}",
                f"http://127.0.0.1:{port_drop},http://127.0.0.1:{port_b}",
                epoch,
                timeout=3,
            )
            with pytest.raises(DomainError) as exc:
                await no_replay.call("POST", "/internal/v2/uploads/test/parts/0/confirm", {})
            assert exc.value.code == "METADATA_UNAVAILABLE"
            assert len(hits_drop) == 1
            assert len(hits_b) == before_b
        finally:
            for srv in (srv_a, srv_b, srv_drop):
                srv.close()
                await srv.wait_closed()

    asyncio.run(scenario())

    for bad in ("", " , ", "ftp://host:80", "http://host:80/subpath"):
        with pytest.raises(ValueError):
            JsonClient(bad, "http://127.0.0.1:8080", uuid4())


def test_worker_run_survives_transient_db_failover_and_stops_on_recovery_required():
    class _FakeRepo:
        def ready(self):
            return True

        def claim_health_poll(self, **_kwargs):
            return None

    worker = Worker(
        _FakeRepo(),
        config=WorkerConfig(poll_seconds=0.01, shutdown_seconds=2.0),
    )
    calls = []

    def flaky_tick():
        calls.append(len(calls))
        if len(calls) == 1:
            raise OperationalError("SELECT 1", {}, Exception("failover disconnect"))
        if len(calls) == 2:
            raise DomainError("METADATA_UNAVAILABLE")
        if len(calls) == 3:
            return
        raise DomainError("RECOVERY_REQUIRED")

    worker.tick = flaky_tick
    with pytest.raises(DomainError) as exc:
        worker.run()
    assert exc.value.code == "RECOVERY_REQUIRED"
    assert calls == [0, 1, 2, 3]
    rendered = worker.metrics.render()
    assert 'v2_worker_ticks_deferred_total{reason="db_error"} 1' in rendered
    assert 'v2_worker_ticks_deferred_total{reason="metadata_unavailable"} 1' in rendered


def test_pre_ping_disconnect_does_not_invalidate_pool_or_count_failover():
    disconnects = []
    engine = build_engine(
        "sqlite:///:memory:",
        ha_mode=True,
        on_disconnect=lambda: disconnects.append(1),
    )
    try:
        ctx_ping = SimpleNamespace(
            original_exception=OperationalError("SELECT 1", {}, Exception("closed by proxy")),
            is_disconnect=True,
            is_pre_ping=True,
            invalidate_pool_on_disconnect=True,
        )
        engine.dialect.dispatch.handle_error(ctx_ping)
        assert engine_failover_disconnects(engine) == 0
        assert disconnects == []
    finally:
        engine.dispose()


def test_build_engine_pool_recycle_defaults_and_weakref_gc():
    e_single = build_engine("sqlite:///:memory:", ha_mode=False)
    e_ha = build_engine("sqlite:///:memory:", ha_mode=True)
    e_multi = build_engine(
        "postgresql+psycopg://dfs_v2:pw@pg1:5432,pg2:5432/dfs_v2",
        ha_mode=False,
    )
    e_explicit = build_engine("sqlite:///:memory:", ha_mode=True, pool_recycle=120)
    try:
        assert e_single.pool._recycle == 300
        assert e_ha.pool._recycle == 45
        assert e_multi.pool._recycle == 45
        assert e_explicit.pool._recycle == 120
    finally:
        e_single.dispose()
        e_multi.dispose()
        e_explicit.dispose()

    weak = weakref.ref(e_ha)
    e_ha.dispose()
    del e_ha
    gc.collect()
    assert weak() is None
