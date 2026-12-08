"""Focused PostgreSQL integration tests for H1 sync-standby & notice commit guards."""

import hashlib
import os
from uuid import uuid4

import pytest
from sqlalchemy import text
from test_v2_metadata import sql

from metadata.v2.db import build_engine, engine_failover_disconnects
from metadata.v2.migrate import migrate
from metadata.v2.observability import collect_db_ha_metrics, public_cluster_summary, read_snapshot
from metadata.v2.repository import DomainError, Repository


@pytest.fixture
def h1_repo():
    url = os.environ.get("V2_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.skip("V2_TEST_DATABASE_URL is not configured")
    schema = f"test_v2_h1_{uuid4().hex}"
    namespace_id, epoch = uuid4(), uuid4()
    engine = build_engine(url, pool_size=4, connect_timeout=5, ha_mode=True)
    with engine.begin() as conn:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))
    try:
        migrate(engine, namespace_id, epoch, schema=schema)
        repo = Repository(
            engine,
            namespace_id,
            epoch,
            schema=schema,
            require_sync_standby=True,
            require_primary_reads=True,
        )
        yield repo
    finally:
        with engine.begin() as conn:
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        engine.dispose()


def test_h1_require_sync_standby_rejects_without_standby_and_keeps_recovery_priority(h1_repo):
    # Standalone PostgreSQL has 0 streaming sync standbys -> mutation must fail fast with 503.
    with pytest.raises(DomainError) as exc:
        h1_repo.create_upload(
            uuid4(),
            original_name="blocked.bin",
            content_type="application/octet-stream",
            size_bytes=4,
            expected_sha256=hashlib.sha256(b"abcd").hexdigest(),
        )
    assert exc.value.code == "METADATA_UNAVAILABLE"
    assert sql(h1_repo, "SELECT COUNT(*) AS n FROM files")[0]["n"] == 0
    assert sql(h1_repo, "SELECT COUNT(*) AS n FROM upload_sessions")[0]["n"] == 0

    # Recovery gate MUST still take precedence over sync-standby unavailability.
    sql(h1_repo, "UPDATE cluster_control SET mode='RECOVERING'")
    with pytest.raises(DomainError) as rec_exc:
        h1_repo.ready()
    assert rec_exc.value.code == "RECOVERY_REQUIRED"


def test_h1_sync_rep_cancel_warning_prevents_false_positive_commit(h1_repo):
    # Disable pre-check to test the wire-level psycopg NoticeHandler defense against TOCTOU.
    repo = Repository(
        h1_repo.engine,
        h1_repo.namespace_id,
        h1_repo.epoch,
        schema=h1_repo.schema,
        require_sync_standby=False,
        require_primary_reads=True,
    )
    with pytest.raises(DomainError) as exc:
        with repo.transaction() as db:
            db.execute(
                text(
                    "DO $$ BEGIN "
                    "RAISE WARNING "
                    "'canceling wait for synchronous replication due to user request'; "
                    "END $$;"
                )
            )
    assert exc.value.code == "METADATA_UNAVAILABLE"

    # Subsequent healthy transaction on a fresh connection succeeds cleanly.
    assert repo.ready() is True


def test_h1_primary_read_snapshot_and_db_ha_metrics(h1_repo):
    with read_snapshot(h1_repo) as (_, control):
        assert control["mode"] == "ACTIVE"

    summary = public_cluster_summary(h1_repo)
    assert summary["cluster_mode"] == "ACTIVE"
    # Public cluster summary must never leak internal DB endpoints or epochs.
    serialized = str(summary)
    assert str(h1_repo.epoch) not in serialized
    assert str(h1_repo.namespace_id) not in serialized

    gauges = {name: val for name, _labels, val in collect_db_ha_metrics(h1_repo)}
    assert gauges["v2_db_in_recovery"] == 0
    assert gauges["v2_db_sync_standbys"] == 0
    assert gauges["v2_db_failover_disconnects_total"] == engine_failover_disconnects(h1_repo.engine)
