"""F4 budgeted scrub, fenced CORRUPT/MISSING observation, and repair handoff on PG/gRPC/POSIX."""

import signal
import sqlite3
import subprocess
import sys
import time
from threading import Event, Thread

import grpc
import v2_storage_pb2 as pb
import v2_storage_pb2_grpc as rpc
from test_v2_c1 import claim, upload
from test_v2_c2 import due, expire_jobs, job_state
from test_v2_e2 import accounting
from test_v2_f2_integration import (
    f2_cluster as f2_cluster,
)
from test_v2_f2_integration import (
    make_available,
    read_verified_bytes,
    run_single,
    store_blocks,
    until,
)
from test_v2_metadata import foundation as foundation
from test_v2_metadata import sql

from metadata.v2.repository import Policy
from metadata.v2.storage_client import StorageClient, key_for
from metadata.v2.worker import Worker, WorkerConfig


def _crash_scrub_worker(repo, point, target):
    script = """
import os, signal, sys
from uuid import UUID
from sqlalchemy import create_engine
from metadata.v2.repository import Policy, Repository
from metadata.v2.worker import Worker
def hook(p):
    if p == sys.argv[5]:
        os.kill(os.getpid(), signal.SIGKILL)
engine = create_engine(os.environ["TEST_DATABASE_URL"], connect_args={"connect_timeout": 5})
repo = Repository(
    engine,
    UUID(sys.argv[1]),
    UUID(sys.argv[2]),
    schema=sys.argv[3],
    policy=Policy(chunk_size_bytes=5, replication_factor=2, min_distinct_domains=2),
)
w = Worker(repo, hook=hook)
job = repo.claim_jobs(w.owner, 1, kinds=("SCRUB",), target=UUID(sys.argv[4]))[0]
w.execute(job)
"""
    proc = subprocess.run(
        [
            sys.executable,
            "-c",
            script,
            str(repo.namespace_id),
            str(repo.epoch),
            repo.schema,
            str(target),
            point,
        ],
        timeout=15,
    )
    assert proc.returncode == -signal.SIGKILL


def test_silent_bit_rot_detected_and_repaired_with_fallback_source(f2_cluster):
    repo, harness = f2_cluster
    repo.policy = Policy(chunk_size_bytes=5, replication_factor=3, min_distinct_domains=3)
    n0 = harness.add_node("node-0", domain="domain-0", budget=200, chunk_limit=10)
    n1 = harness.add_node("node-1", domain="domain-1", budget=200, chunk_limit=10)
    n2 = harness.add_node("node-2", domain="domain-2", budget=200, chunk_limit=10)

    data = b"hello"
    session = make_available(repo, data)
    n3 = harness.add_node("node-3", domain="domain-3", budget=200, chunk_limit=10)

    allocs = {
        r["node_id"]: r["allocation_id"]
        for r in sql(
            repo,
            "SELECT a.node_id, a.allocation_id FROM allocations a "
            "JOIN manifest_parts m USING (chunk_id) WHERE m.version_id=:v",
            v=session["version_id"],
        )
    }
    assert set(allocs) == {"node-0", "node-1", "node-2"}

    # Silently bit-rot node-0 and node-1 chunk bytes on disk without notifying metadata.
    for handle, nid in ((n0, "node-0"), (n1, "node-1")):
        p = handle.root / "chunks" / str(allocs[nid])
        p.write_bytes(b"X" + p.read_bytes()[1:])

    # Scrub node-0 first -> marks Storage SQLite CORRUPT & PG CORRUPT while retaining
    # charged_bytes, then hands off to REPAIR.
    worker = Worker(repo)
    try:
        scrub_job_id = repo.enqueue_scrub(allocs["node-0"])
        assert scrub_job_id is not None
        res = run_single(worker, "SCRUB", target=allocs["node-0"])
        assert res["recorded"] is True
        assert res["outcome"] == "CORRUPT"
        assert res["repair_job_id"] is not None
        assert job_state(repo, "SCRUB") == "DONE"

        with sqlite3.connect(n0.root / "ledger.sqlite3") as conn:
            sqlite_state = conn.execute(
                "SELECT state FROM allocations WHERE allocation_id=?",
                (str(allocs["node-0"]),),
            ).fetchone()[0]
        assert sqlite_state == "CORRUPT"

        pg_alloc = sql(
            repo,
            "SELECT state, replica_health, observed_at FROM allocations WHERE allocation_id=:id",
            id=allocs["node-0"],
        )[0]
        assert pg_alloc["state"] == "STORED"
        assert pg_alloc["replica_health"] == "CORRUPT"
        assert pg_alloc["observed_at"] is not None

        # Scrub node-1 as well -> detects CORRUPT on node-1, leaving node-2 as only healthy source.
        assert repo.enqueue_scrub(allocs["node-1"]) is not None
        res_n1 = run_single(worker, "SCRUB", target=allocs["node-1"])
        assert res_n1["recorded"] is True
        assert res_n1["outcome"] == "CORRUPT"

        # Repair falls back to healthy node-2 and restores onto node-3.
        chunk_id = sql(
            repo,
            "SELECT chunk_id FROM manifest_parts WHERE version_id=:v",
            v=session["version_id"],
        )[0]["chunk_id"]
        until(lambda: sql(repo, "SELECT state FROM jobs WHERE kind='REPAIR'"))
        repair_res = run_single(worker, "REPAIR", target=chunk_id)
        assert repair_res is not None
        assert job_state(repo, "REPAIR") == "DONE"

        assert read_verified_bytes(repo, session["file_id"]) == data
        assert sql(
            repo,
            "SELECT node_id FROM allocations "
            "WHERE chunk_id=:c AND replica_health='VERIFIED' ORDER BY node_id",
            c=chunk_id,
        ) == [{"node_id": "node-2"}, {"node_id": "node-3"}]

        # Corrupt both remaining replicas on disk, then scrub. The first scrub may
        # still see one VERIFIED peer and hand off REPAIR; once both are CORRUPT
        # that repair dies with no sources and the second scrub enqueues nothing.
        n3_aid = sql(
            repo,
            "SELECT allocation_id FROM allocations WHERE chunk_id=:c AND node_id='node-3'",
            c=chunk_id,
        )[0]["allocation_id"]
        for handle, aid in ((n2, allocs["node-2"]), (n3, n3_aid)):
            p = handle.root / "chunks" / str(aid)
            p.write_bytes(b"Z" + p.read_bytes()[1:])
        handed_off = []
        for aid in (allocs["node-2"], n3_aid):
            assert repo.enqueue_scrub(aid) is not None
            obs = run_single(worker, "SCRUB", target=aid)
            assert obs["recorded"] is True
            assert obs["outcome"] == "CORRUPT"
            handed_off.append(obs["repair_job_id"])
        assert handed_off[0] is not None
        assert handed_off[1] is None
        due(repo)
        while job_state(repo, "REPAIR") in ("READY", "RETRY"):
            assert run_single(worker, "REPAIR", target=chunk_id) is None
            due(repo)

        assert (
            sql(repo, "SELECT state FROM files WHERE file_id=:f", f=session["file_id"])[0]["state"]
            == "AVAILABLE"
        )
        assert not sql(
            repo,
            "SELECT job_id FROM jobs WHERE kind='REPAIR' AND state IN ('READY','RUNNING','RETRY')",
        )
        # All 4 allocations remain non-RELEASED and fully charged (retained charge on CORRUPT).
        accounting(repo, sessions=0, claims=0, charged=20)
    finally:
        worker.close()


def test_missing_vs_transient_network_errors(f2_cluster):
    repo, harness = f2_cluster
    repo.policy = Policy(chunk_size_bytes=5, replication_factor=2, min_distinct_domains=2)
    n0 = harness.add_node("node-0", domain="domain-0", budget=200, chunk_limit=10)
    harness.add_node("node-1", domain="domain-1", budget=200, chunk_limit=10)

    data = b"hello"
    session = make_available(repo, data)
    harness.add_node("node-2", domain="domain-2", budget=200, chunk_limit=10)

    n0_alloc = dict(
        sql(
            repo,
            "SELECT a.*, n.host, n.port "
            "FROM allocations a "
            "JOIN storage_nodes n USING (node_id) "
            "JOIN manifest_parts m USING (chunk_id) "
            "WHERE m.version_id=:v AND a.node_id='node-0'",
            v=session["version_id"],
        )[0],
        namespace_id=repo.namespace_id,
    )

    # Case 1: Transient UNAVAILABLE fails SCRUB up to max_attempts=2 -> DEAD,
    # keeping replica_health='VERIFIED', file='AVAILABLE', session='COMPLETED'.
    class _Unavailable(grpc.RpcError):
        def code(self):
            return grpc.StatusCode.UNAVAILABLE

        def details(self):
            return "transient"

    class _TransientProxy(StorageClient):
        def __init__(self, fail_event):
            super().__init__()
            self.fail_event = fail_event

        def scrub(self, d, work):
            if self.fail_event.is_set() and d["node_id"] == "node-0":
                raise _Unavailable()
            return super().scrub(d, work)

    fail_flag = Event()
    fail_flag.set()
    proxy = _TransientProxy(fail_flag)
    w_transient = Worker(
        repo,
        storage=proxy,
        config=WorkerConfig(max_attempts=2, poll_seconds=0.01),
    )
    try:
        transient_job = repo.enqueue_scrub(n0_alloc["allocation_id"])
        assert transient_job is not None
        assert run_single(w_transient, "SCRUB", target=n0_alloc["allocation_id"]) is None
        assert job_state(repo, "SCRUB") == "RETRY"
        due(repo)
        assert run_single(w_transient, "SCRUB", target=n0_alloc["allocation_id"]) is None
        assert job_state(repo, "SCRUB") == "DEAD"

        assert (
            sql(
                repo,
                "SELECT replica_health FROM allocations WHERE allocation_id=:id",
                id=n0_alloc["allocation_id"],
            )[0]["replica_health"]
            == "VERIFIED"
        )
        assert (
            sql(repo, "SELECT state FROM files WHERE file_id=:f", f=session["file_id"])[0]["state"]
            == "AVAILABLE"
        )
        assert (
            sql(
                repo, "SELECT state FROM upload_sessions WHERE upload_id=:u", u=session["upload_id"]
            )[0]["state"]
            == "COMPLETED"
        )

        # Simulate node-0 DOWN -> ACTIVE rejoin waking DEAD SCRUB back to READY, now succeeds.
        fail_flag.clear()
        n0.stop()
        for _ in range(3):
            sql(
                repo,
                "UPDATE node_health_polls SET next_poll_at=clock_timestamp() "
                "WHERE node_id='node-0'",
            )
            t = repo.claim_health_poll(node_id="node-0")
            obs = StorageClient().health(t, Event())
            repo.apply_health_poll(t, obs)
        n0.restart(repo)
        assert w_transient.poll_health(node_id="node-0") == "ACTIVE"
        assert job_state(repo, "SCRUB") in ("READY", "RETRY")
        due(repo)
        ok = run_single(w_transient, "SCRUB", target=n0_alloc["allocation_id"])
        assert ok["recorded"] is True and ok["outcome"] == "VERIFIED"
        assert job_state(repo, "SCRUB") == "DONE"
    finally:
        w_transient.close()

        # Case 2: Real DELETED tombstone on storage -> SCRUB marks MISSING and hands off REPAIR.
        # Refresh host/port after restart — NodeHandle may have rebound the gRPC port.
        n0_alloc.update(
            sql(
                repo,
                "SELECT host, port FROM storage_nodes WHERE node_id='node-0'",
            )[0]
        )
        with StorageClient.channel(n0_alloc) as channel:
            rpc.StorageServiceStub(channel).DeleteAllocation(
                pb.AllocationRequest(key=key_for(n0_alloc), generation=n0_alloc["generation"]),
                timeout=5,
            )
    worker = Worker(repo)
    try:
        sql(
            repo,
            "UPDATE allocations SET observed_at=NULL WHERE allocation_id=:id",
            id=n0_alloc["allocation_id"],
        )
        assert repo.enqueue_scrub(n0_alloc["allocation_id"]) is not None
        miss = run_single(worker, "SCRUB", target=n0_alloc["allocation_id"])
        assert miss["recorded"] is True and miss["outcome"] == "MISSING"
        assert job_state(repo, "SCRUB") == "DONE"
        assert (
            sql(
                repo,
                "SELECT replica_health FROM allocations WHERE allocation_id=:id",
                id=n0_alloc["allocation_id"],
            )[0]["replica_health"]
            == "MISSING"
        )
        assert run_single(worker, "REPAIR", target=n0_alloc["chunk_id"]) is not None
        assert job_state(repo, "REPAIR") == "DONE"
        assert read_verified_bytes(repo, session["file_id"]) == data
        accounting(repo, sessions=0, claims=0, charged=15)
    finally:
        worker.close()


def test_bounded_scrub_budget_observed_at_and_finalize_fairness(f2_cluster):
    repo, harness = f2_cluster
    # > 256 KiB chunk so scrub executes >= 2 budget reservations.
    chunk_bytes = 300_000
    repo.policy = Policy(chunk_size_bytes=chunk_bytes, replication_factor=2, min_distinct_domains=2)
    harness.add_node("node-0", domain="domain-0", budget=2_000_000, chunk_limit=chunk_bytes)
    harness.add_node("node-1", domain="domain-1", budget=2_000_000, chunk_limit=chunk_bytes)

    payload = (b"scrub-budget-payload-" * (chunk_bytes // 21 + 1))[:chunk_bytes]
    session = make_available(repo, payload)
    allocs = sql(
        repo,
        "SELECT a.allocation_id FROM allocations a JOIN manifest_parts m USING (chunk_id) "
        "WHERE m.version_id=:v ORDER BY a.allocation_id",
        v=session["version_id"],
    )
    assert len(allocs) == 2

    # First check: multi-block scrub obeys scrub_bytes_per_second (~0.5s @ 512 KiB/s)
    # and persists observed_at across fresh worker instances.
    w1 = Worker(
        repo,
        config=WorkerConfig(
            read_bytes_per_second=10_000_000,
            scrub_bytes_per_second=524_288,
            scrub_scan_seconds=1.0,
            scrub_interval_seconds=3600.0,
            poll_seconds=0.01,
        ),
    )
    try:
        for row in allocs:
            assert repo.enqueue_scrub(row["allocation_id"]) is not None
        started = time.monotonic()
        res0 = run_single(w1, "SCRUB", target=allocs[0]["allocation_id"])
        elapsed = time.monotonic() - started
        assert res0["recorded"] is True and res0["outcome"] == "VERIFIED"
        assert elapsed >= 0.35
        assert (
            sql(
                repo,
                "SELECT observed_at FROM allocations WHERE allocation_id=:id",
                id=allocs[0]["allocation_id"],
            )[0]["observed_at"]
            is not None
        )
        res1 = run_single(w1, "SCRUB", target=allocs[1]["allocation_id"])
        assert res1["recorded"] is True and res1["outcome"] == "VERIFIED"
        # Persisted observed_at prevents re-enqueueing within scrub_interval_seconds.
        assert repo.scrub_scan_page(limit=8, scrub_interval_seconds=3600.0) == []
    finally:
        w1.close()

    # Second check: slow background SCRUB does not starve concurrent FINALIZE sharing read_budget.
    sql(
        repo,
        "UPDATE allocations SET observed_at=NULL WHERE allocation_id=:id",
        id=allocs[0]["allocation_id"],
    )
    scrub_entered = Event()
    finalize_session = upload(repo, payload)
    part = claim(repo, finalize_session, data=payload)
    repo.confirm_part(
        finalize_session["upload_id"],
        0,
        part["claim_token"],
        part["revision"],
        store_blocks(part, payload),
    )
    repo.complete_upload(finalize_session["upload_id"])

    errors = []

    def bg_run():
        try:
            w_bg.run()
        except BaseException as exc:
            errors.append(exc)

    w_bg = Worker(
        repo,
        config=WorkerConfig(
            slots=2,
            finalize_slots=1,
            read_bytes_per_second=20_000_000,
            scrub_bytes_per_second=131_072,
            scrub_scan_seconds=1.0,
            scrub_interval_seconds=3600.0,
            poll_seconds=0.01,
        ),
        hook=lambda p: scrub_entered.set() if p == "scrub_authorized" else None,
    )
    assert repo.enqueue_scrub(allocs[0]["allocation_id"]) is not None
    thread = Thread(target=bg_run, name="f4-bg")
    thread.start()
    try:
        assert scrub_entered.wait(5)
        fin_start = time.monotonic()
        until(
            lambda: (
                sql(
                    repo, "SELECT state FROM files WHERE file_id=:f", f=finalize_session["file_id"]
                )[0]["state"]
                == "AVAILABLE"
            ),
            seconds=5.0,
        )
        assert time.monotonic() - fin_start < 1.0
        until(lambda: job_state(repo, "SCRUB") == "DONE", seconds=8.0)
        assert not errors, errors
    finally:
        w_bg.stopping.set()
        thread.join(8)
        assert not errors, errors
        w_bg.close()


def test_stale_observation_fencing_and_crash_and_shutdown_drain(f2_cluster):
    repo, harness = f2_cluster
    repo.policy = Policy(chunk_size_bytes=5, replication_factor=2, min_distinct_domains=2)
    n0 = harness.add_node("node-0", domain="domain-0", budget=200, chunk_limit=10)
    harness.add_node("node-1", domain="domain-1", budget=200, chunk_limit=10)

    # Scenario A: Lease reclaim fencing — stale worker cannot commit after token bumped.
    s_lease = make_available(repo, b"lease")
    aid_lease = sql(
        repo,
        "SELECT a.allocation_id FROM allocations a JOIN manifest_parts m USING (chunk_id) "
        "WHERE m.version_id=:v AND a.node_id='node-0'",
        v=s_lease["version_id"],
    )[0]["allocation_id"]
    p_lease = n0.root / "chunks" / str(aid_lease)
    p_lease.write_bytes(b"Z" + p_lease.read_bytes()[1:])
    entered, release = Event(), Event()
    w_stale = Worker(
        repo,
        hook=lambda p: (entered.set(), release.wait(10)) if p == "before_scrub_commit" else None,
    )
    w_winner = Worker(repo)
    try:
        assert repo.enqueue_scrub(aid_lease) is not None
        stale_job = repo.claim_jobs(w_stale.owner, 1, kinds=("SCRUB",), target=aid_lease)[0]
        stale_res = []
        t = Thread(target=lambda: stale_res.append(w_stale.execute(stale_job)))
        t.start()
        assert entered.wait(5)
        expire_jobs(repo)
        win = run_single(w_winner, "SCRUB", target=aid_lease)
        assert win["recorded"] is True and win["outcome"] == "CORRUPT"
        assert job_state(repo, "SCRUB") == "DONE"
        tok_after = sql(
            repo, "SELECT fencing_token FROM jobs WHERE job_id=:id", id=stale_job["job_id"]
        )[0]["fencing_token"]
        assert tok_after == stale_job["fencing_token"] + 1
        release.set()
        t.join(5)
        assert not t.is_alive() and len(stale_res) == 1
    finally:
        release.set()
        w_stale.close()
        w_winner.close()

    # Scenario B: Rejoin observation_generation fencing — valid job lease, but DOWN->ACTIVE
    # rejoin bumps observation_generation so in-flight stale CORRUPT observation is fenced.
    s_rejoin = make_available(repo, b"rejoi")
    aid_rejoin = sql(
        repo,
        "SELECT a.allocation_id FROM allocations a JOIN manifest_parts m USING (chunk_id) "
        "WHERE m.version_id=:v AND a.node_id='node-0'",
        v=s_rejoin["version_id"],
    )[0]["allocation_id"]
    p_rejoin = n0.root / "chunks" / str(aid_rejoin)
    good_bytes = p_rejoin.read_bytes()
    p_rejoin.write_bytes(b"B" + good_bytes[1:])
    entered2, release2 = Event(), Event()
    w_rejoin = Worker(
        repo,
        hook=lambda p: (entered2.set(), release2.wait(10)) if p == "before_scrub_commit" else None,
    )
    try:
        assert repo.enqueue_scrub(aid_rejoin) is not None
        job_r = repo.claim_jobs(w_rejoin.owner, 1, kinds=("SCRUB",), target=aid_rejoin)[0]
        res_r = []
        t2 = Thread(target=lambda: res_r.append(w_rejoin.execute(job_r)))
        t2.start()
        assert entered2.wait(5)
        # Force DOWN -> heal disk & SQLite -> ACTIVE rejoin bumping observation_generation.
        n0.stop()
        for _ in range(3):
            sql(
                repo,
                "UPDATE node_health_polls SET next_poll_at=clock_timestamp() "
                "WHERE node_id='node-0'",
            )
            tk = repo.claim_health_poll(node_id="node-0")
            repo.apply_health_poll(tk, StorageClient().health(tk, Event()))
        p_rejoin.write_bytes(good_bytes)
        with sqlite3.connect(n0.root / "ledger.sqlite3") as conn:
            conn.execute(
                "UPDATE allocations SET state='STORED' WHERE allocation_id=?",
                (str(aid_rejoin),),
            )
        n0.restart(repo)
        w_health = Worker(repo)
        try:
            assert w_health.poll_health(node_id="node-0") == "ACTIVE"
        finally:
            w_health.close()
        release2.set()
        t2.join(5)
        assert not t2.is_alive()
        assert res_r == [{"recorded": False, "outcome": "STALE", "repair_job_id": None}]
        assert (
            sql(
                repo,
                "SELECT replica_health FROM allocations WHERE allocation_id=:id",
                id=aid_rejoin,
            )[0]["replica_health"]
            == "VERIFIED"
        )
    finally:
        release2.set()
        w_rejoin.close()

    # Scenario C: Delete tombstone fencing — file deleted before before_scrub_commit.
    s_del = make_available(repo, b"delet")
    aid_del = sql(
        repo,
        "SELECT a.allocation_id FROM allocations a JOIN manifest_parts m USING (chunk_id) "
        "WHERE m.version_id=:v AND a.node_id='node-0'",
        v=s_del["version_id"],
    )[0]["allocation_id"]
    p_del = n0.root / "chunks" / str(aid_del)
    p_del.write_bytes(b"Q" + p_del.read_bytes()[1:])
    entered3, release3 = Event(), Event()
    w_del = Worker(
        repo,
        hook=lambda p: (entered3.set(), release3.wait(10)) if p == "before_scrub_commit" else None,
    )
    try:
        scrub_del_job_id = repo.enqueue_scrub(aid_del)
        assert scrub_del_job_id is not None
        job_d = repo.claim_jobs(w_del.owner, 1, kinds=("SCRUB",), target=aid_del)[0]
        t3 = Thread(target=lambda: w_del.execute(job_d))
        t3.start()
        assert entered3.wait(5)
        repo.delete_file(s_del["file_id"])
        release3.set()
        t3.join(5)
        assert not t3.is_alive()
        del_chunk = sql(
            repo, "SELECT chunk_id FROM manifest_parts WHERE version_id=:v", v=s_del["version_id"]
        )[0]["chunk_id"]
        assert not sql(
            repo, "SELECT job_id FROM jobs WHERE kind='REPAIR' AND target_id=:c", c=del_chunk
        )
    finally:
        release3.set()
        w_del.close()

    # Scenario D: SIGKILL crash at before_scrub_commit -> lease expires -> second worker completes.
    s_crash = make_available(repo, b"crash")
    aid_crash = sql(
        repo,
        "SELECT a.allocation_id FROM allocations a JOIN manifest_parts m USING (chunk_id) "
        "WHERE m.version_id=:v AND a.node_id='node-1'",
        v=s_crash["version_id"],
    )[0]["allocation_id"]
    crash_job_id = repo.enqueue_scrub(aid_crash)
    assert crash_job_id is not None
    _crash_scrub_worker(repo, "before_scrub_commit", aid_crash)
    expire_jobs(repo)
    w_recover = Worker(repo)
    try:
        rec = run_single(w_recover, "SCRUB", target=aid_crash)
        assert rec["recorded"] is True and rec["outcome"] == "VERIFIED"
        assert (
            sql(
                repo,
                "SELECT state,observed_at FROM allocations WHERE allocation_id=:id",
                id=aid_crash,
            )[0]["observed_at"]
            is not None
        )
    finally:
        w_recover.close()

    # Scenario E: Graceful worker.close() drains in-flight scrub GetChunk within shutdown_seconds.
    s_drain = make_available(repo, b"drain")
    aid_drain = sql(
        repo,
        "SELECT a.allocation_id FROM allocations a JOIN manifest_parts m USING (chunk_id) "
        "WHERE m.version_id=:v AND a.node_id='node-1'",
        v=s_drain["version_id"],
    )[0]["allocation_id"]
    sql(repo, "UPDATE allocations SET observed_at=NULL WHERE allocation_id=:id", id=aid_drain)
    assert repo.enqueue_scrub(aid_drain) is not None
    in_read = Event()

    class _BlockedScrub(StorageClient):
        def scrub(self, d, work):
            in_read.set()
            while True:
                work.check()
                time.sleep(0.01)

    w_close = Worker(
        repo,
        storage=_BlockedScrub(),
        config=WorkerConfig(shutdown_seconds=2, poll_seconds=0.01),
    )
    job_c = repo.claim_jobs(w_close.owner, 1, kinds=("SCRUB",), target=aid_drain)[0]
    closed_res = []
    t4 = Thread(target=lambda: closed_res.append(w_close.execute(job_c)))
    t4.start()
    try:
        assert in_read.wait(5)
        t_close = time.monotonic()
        w_close.close()
        t4.join(2)
        assert not t4.is_alive()
        assert time.monotonic() - t_close < 2.0
    finally:
        w_close.stopping.set()
        t4.join(5)
        w_close.close()
