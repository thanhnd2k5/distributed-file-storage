"""Gate B/H01 integration test: consistent backup, DB restore, epoch fencing & quarantine.

Exercises real PostgreSQL 16, 3 POSIX gRPC Storage nodes with WAL SQLite ledgers,
SQLite Online Backup API, old_epoch fencing, explicit adoption/close, post-backup
orphan quarantine, capacity ledger rebuild, post-recovery auto-repair, and explicit
quarantine purge.
"""

import hashlib
import importlib.util
import os
import sqlite3
from pathlib import Path
from uuid import UUID, uuid4

import grpc
import pytest
import v2_storage_pb2 as pb
import v2_storage_pb2_grpc as rpc
from sqlalchemy import text

from metadata.v2.db import build_engine
from metadata.v2.migrate import migrate
from metadata.v2.recovery import (
    backup_storage_volume,
    enter_db_recovery_mode,
    parse_volume_mappings,
    purge_quarantined_allocations,
    reconcile_restored_cluster,
    snapshot_cluster_metadata,
)
from metadata.v2.repository import AllocationEvidence, DomainError, Policy, Repository
from metadata.v2.storage_client import StorageClient
from metadata.v2.worker import Worker, WorkerConfig
from storage.v2.ledger import Ledger, PreconditionError, Scope
from storage.v2.server import create_server

TABLES_IN_FK_ORDER = (
    "v2_schema_version",
    "cluster_control",
    "admission_counters",
    "files",
    "upload_sessions",
    "upload_parts",
    "manifest_parts",
    "storage_nodes",
    "node_incarnations",
    "node_health_polls",
    "node_budgets",
    "allocations",
    "write_attempts",
    "jobs",
    "idempotency_records",
    "download_leases",
)


def _start_node(root: Path, scope: Scope, domain: str, *, provision: bool = False):
    ledger = Ledger(root, scope, provision=provision, chunk_limit=1024 * 1024)
    server, port, executor = create_server(ledger, failure_domain=domain)
    server.start()
    return {
        "root": root,
        "scope": scope,
        "domain": domain,
        "ledger": ledger,
        "server": server,
        "port": port,
        "executor": executor,
    }


def _stop_node(node: dict):
    node["server"].stop(0).wait()
    node["executor"].shutdown(wait=True)
    node["ledger"].close()


def _store_allocation(port: int, dest: dict, data: bytes) -> AllocationEvidence:
    digest = hashlib.sha256(data).hexdigest()
    scope = pb.NodeScope(
        namespace_id=str(dest["namespace_id"]),
        recovery_epoch=str(dest["recovery_epoch"]),
        node_id=dest["node_id"],
        node_incarnation=str(dest["incarnation"]),
    )
    key = pb.AllocationKey(scope=scope, allocation_id=str(dest["allocation_id"]))
    chunk = pb.ChunkSpec(
        chunk_id=str(dest["chunk_id"]),
        size_bytes=len(data),
        checksum_sha256=digest,
    )
    with grpc.insecure_channel(f"127.0.0.1:{port}") as ch:
        stub = rpc.StorageServiceStub(ch)
        stub.PrepareAllocation(
            pb.PrepareAllocationRequest(key=key, generation=dest["generation"], chunk=chunk),
            timeout=5,
        )

        def frames():
            yield pb.StoreChunkFrame(
                header=pb.StoreChunkHeader(key=key, generation=dest["generation"], chunk=chunk)
            )
            yield pb.StoreChunkFrame(block=pb.DataBlock(offset=0, data=data))

        rec = stub.StoreChunk(frames(), timeout=5).allocation
    assert rec.state == pb.STORED
    return AllocationEvidence(
        namespace_id=UUID(rec.key.scope.namespace_id),
        recovery_epoch=UUID(rec.key.scope.recovery_epoch),
        node_id=rec.key.scope.node_id,
        incarnation=UUID(rec.key.scope.node_incarnation),
        allocation_id=UUID(rec.key.allocation_id),
        generation=rec.generation,
        chunk_id=UUID(rec.chunk.chunk_id),
        size_bytes=rec.chunk.size_bytes,
        checksum_sha256=rec.chunk.checksum_sha256,
        state="STORED",
        actual_size=rec.actual_size_bytes,
        actual_hash=rec.actual_checksum_sha256,
    )


def _upload_complete(repo: Repository, worker: Worker, name: str, data: bytes, *, ports: dict):
    digest = hashlib.sha256(data).hexdigest()
    created, _ = repo.create_upload(
        uuid4(),
        original_name=name,
        content_type="application/octet-stream",
        size_bytes=len(data),
        expected_sha256=digest,
    )
    upload_id = created["upload_id"]
    file_id = created["file_id"]
    claim = repo.claim_part(upload_id, 0, len(data), digest, uuid4())
    proofs = [_store_allocation(ports[d["node_id"]], d, data) for d in claim["destinations"]]
    repo.confirm_part(upload_id, 0, claim["claim_token"], claim["revision"], proofs)
    repo.complete_upload(upload_id)
    for _ in range(10):
        jobs = repo.claim_jobs(worker.owner, 4, kinds=("FINALIZE",))
        if not jobs:
            break
        for job in jobs:
            worker.execute(job)
    rec = repo.file_record(file_id)
    assert rec["state"] == "AVAILABLE"
    return {
        "file_id": file_id,
        "upload_id": upload_id,
        "chunk_id": claim["chunk_id"],
        "sha256": digest,
        "destinations": claim["destinations"],
    }


def _clone_schema_data(engine, src_schema: str, dst_schema: str, namespace_id: UUID, epoch: UUID):
    """Clone all V2 tables in src_schema into a freshly migrated dst_schema (snapshot/restore)."""
    with engine.begin() as conn:
        conn.execute(text(f'DROP SCHEMA IF EXISTS "{dst_schema}" CASCADE'))
        conn.execute(text(f'CREATE SCHEMA "{dst_schema}"'))
    migrate(engine, namespace_id, epoch, schema=dst_schema)
    with engine.begin() as conn:
        conn.execute(text("SET CONSTRAINTS ALL DEFERRED"))
        # Clear seed rows inserted by migrate() so exact snapshot rows are restored.
        conn.execute(text(f'DELETE FROM "{dst_schema}".admission_counters'))
        conn.execute(text(f'DELETE FROM "{dst_schema}".cluster_control'))
        conn.execute(text(f'DELETE FROM "{dst_schema}".v2_schema_version'))
        for tbl in TABLES_IN_FK_ORDER:
            conn.execute(
                text(f'INSERT INTO "{dst_schema}"."{tbl}" SELECT * FROM "{src_schema}"."{tbl}"')
            )


def _read_chunk_bytes(port: int, part_item: dict, dest: dict) -> bytes:
    scope = pb.NodeScope(
        namespace_id=str(dest["namespace_id"]),
        recovery_epoch=str(dest["recovery_epoch"]),
        node_id=dest["node_id"],
        node_incarnation=str(dest["incarnation"]),
    )
    key = pb.AllocationKey(scope=scope, allocation_id=str(dest["allocation_id"]))
    spec = pb.ChunkSpec(
        chunk_id=str(part_item["chunk_id"]),
        size_bytes=part_item["size_bytes"],
        checksum_sha256=part_item["checksum_sha256"],
    )
    out = bytearray()
    with grpc.insecure_channel(f"127.0.0.1:{port}") as ch:
        stub = rpc.StorageServiceStub(ch)
        for frame in stub.GetChunk(pb.GetChunkRequest(key=key, expected_chunk=spec), timeout=5):
            if frame.WhichOneof("payload") == "block":
                out.extend(frame.block.data)
    return bytes(out)


def test_h01_a_full_backup_restore_epoch_quarantine_and_repair(tmp_path):
    url = os.environ.get("V2_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.skip("V2_TEST_DATABASE_URL is not configured")

    live_schema = f"test_v2_h4_live_{uuid4().hex[:12]}"
    backup_schema = f"test_v2_h4_bak_{uuid4().hex[:12]}"
    namespace_id = uuid4()
    old_epoch = uuid4()
    new_epoch = uuid4()

    engine = build_engine(url, pool_size=4, connect_timeout=5)
    with engine.begin() as conn:
        conn.execute(text(f'CREATE SCHEMA "{live_schema}"'))

    policy = Policy(
        chunk_size_bytes=262144,
        replication_factor=2,
        min_distinct_domains=2,
        max_parallel_parts=2,
        max_file_bytes=4 * 1024 * 1024,
    )
    node_specs = [
        ("node-1", "domain-a", uuid4()),
        ("node-2", "domain-b", uuid4()),
        ("node-3", "domain-c", uuid4()),
    ]
    running_nodes: dict[str, dict] = {}
    volumes: dict[str, Path] = {}

    try:
        migrate(engine, namespace_id, old_epoch, schema=live_schema)
        repo_old = Repository(engine, namespace_id, old_epoch, schema=live_schema, policy=policy)
        worker_old = Worker(
            repo_old,
            storage=StorageClient(),
            config=WorkerConfig(poll_seconds=0.05, shutdown_seconds=5.0),
        )

        # Start 3 real Storage nodes on 3 distinct failure domains.
        for nid, dom, inc in node_specs:
            vol = tmp_path / "volumes" / nid
            volumes[nid] = vol
            scope = Scope(str(namespace_id), str(old_epoch), nid, str(inc))
            node = _start_node(vol, scope, dom, provision=True)
            running_nodes[nid] = node
            repo_old.provision_node(
                nid,
                inc,
                host="127.0.0.1",
                port=node["port"],
                failure_domain=dom,
                budget=10 * 1024 * 1024,
            )
            repo_old.activate_node(
                nid, inc, observed_namespace=namespace_id, observed_epoch=old_epoch
            )

        ports = {nid: n["port"] for nid, n in running_nodes.items()}

        # Upload 3 files BEFORE backup-1:
        # - File A: stays healthy through disaster & restore.
        # - File B: deleted AFTER backup-1 (so restored DB still expects it, disk does not).
        # - File E: loses 1 of 2 replicas AFTER backup-1 (degraded -> auto-repaired after recovery).
        data_a = b"file-A-survives-" * 512
        data_b = b"file-B-deleted-after-backup-" * 512
        data_e = b"file-E-loses-one-replica-" * 512
        file_a = _upload_complete(repo_old, worker_old, "file-a.bin", data_a, ports=ports)
        file_b = _upload_complete(repo_old, worker_old, "file-b.bin", data_b, ports=ports)
        file_e = _upload_complete(repo_old, worker_old, "file-e.bin", data_e, ports=ports)

        # Also open an in-flight session S0 BEFORE backup-1 (must be aborted on recovery).
        data_s0 = b"session-s0-inflight-" * 256
        s0, _ = repo_old.create_upload(
            uuid4(),
            original_name="inflight-s0.bin",
            content_type="application/octet-stream",
            size_bytes=len(data_s0),
            expected_sha256=hashlib.sha256(data_s0).hexdigest(),
        )
        s0_claim = repo_old.claim_part(
            s0["upload_id"], 0, len(data_s0), hashlib.sha256(data_s0).hexdigest(), uuid4()
        )
        s0_proofs = [
            _store_allocation(ports[d["node_id"]], d, data_s0) for d in s0_claim["destinations"]
        ]
        repo_old.confirm_part(
            s0["upload_id"], 0, s0_claim["claim_token"], s0_claim["revision"], s0_proofs
        )
        # Hold an active download lease on File A at backup time (must be released on recovery).
        repo_old.acquire_read(file_a["file_id"])

        # ------------------------------------------------------------------
        # Step 1: Take consistent backup-1 (DB snapshot + SQLite Online Backup + verified chunks)
        # ------------------------------------------------------------------
        meta_snap = snapshot_cluster_metadata(engine, schema=live_schema)
        assert meta_snap["recovery_epoch"] == str(old_epoch)
        assert len(meta_snap["available_files"]) == 3
        _clone_schema_data(engine, live_schema, backup_schema, namespace_id, old_epoch)

        by_node = {}
        for alloc in meta_snap["referenced_allocations"]:
            by_node.setdefault(alloc["node_id"], []).append(alloc)
        backup_dir = tmp_path / "backup-1"
        for nid, vol in volumes.items():
            b_res = backup_storage_volume(vol, backup_dir / "storage" / nid, by_node.get(nid, []))
            assert b_res["missing_allocations"] == []
            assert b_res["corrupt_allocations"] == []
            # Verify SQLite online backup is a readable standalone database.
            with sqlite3.connect(backup_dir / "storage" / nid / "ledger.sqlite3") as check_db:
                ident = check_db.execute("SELECT node_id FROM node_identity").fetchone()
                assert ident == (nid,)

        # ------------------------------------------------------------------
        # Step 2: Post-backup activity (causes divergence between restored DB & live Storage)
        # ------------------------------------------------------------------
        # File C uploaded AFTER backup-1 (exists on Storage disk, absent from backup-1 DB).
        data_c = b"file-C-post-backup-orphan-" * 512
        file_c = _upload_complete(repo_old, worker_old, "file-c.bin", data_c, ports=ports)

        # File B deleted AFTER backup-1 -> Worker physically removes its bytes from Storage!
        repo_old.delete_file(file_b["file_id"])
        for _ in range(10):
            c_jobs = repo_old.claim_jobs(worker_old.owner, 8, kinds=("CLEANUP",))
            if not c_jobs:
                break
            for job in c_jobs:
                worker_old.execute(job)

        # Corrupt 1 of 2 replicas of File E on disk after backup-1.
        e_victim = file_e["destinations"][0]
        victim_chunk_path = volumes[e_victim["node_id"]] / "chunks" / str(e_victim["allocation_id"])
        victim_chunk_path.write_bytes(b"\x00" * len(data_e))

        # ------------------------------------------------------------------
        # Step 3: Isolate cluster, restore DB to backup-1, enforce mode='RECOVERING'
        # ------------------------------------------------------------------
        worker_old.close()
        for node in running_nodes.values():
            _stop_node(node)
        running_nodes.clear()

        entered = enter_db_recovery_mode(engine, schema=backup_schema)
        assert entered["mode"] == "RECOVERING"

        # Old-epoch repository MUST be blocked across all operations while RECOVERING.
        restored_old_repo = Repository(
            engine, namespace_id, old_epoch, schema=backup_schema, policy=policy
        )
        for op in (
            restored_old_repo.ready,
            lambda: restored_old_repo.delete_file(file_a["file_id"]),
            lambda: restored_old_repo.claim_jobs(uuid4()),
            lambda: restored_old_repo.create_upload(
                uuid4(),
                original_name="blocked.bin",
                content_type="application/octet-stream",
                size_bytes=4,
                expected_sha256=hashlib.sha256(b"test").hexdigest(),
            ),
        ):
            with pytest.raises(DomainError) as exc:
                op()
            assert exc.value.code == "RECOVERY_REQUIRED"

        # ------------------------------------------------------------------
        # Step 4: Execute 5-step epoch reconciliation -> new_epoch
        # ------------------------------------------------------------------
        rec_report = reconcile_restored_cluster(
            engine,
            new_epoch=new_epoch,
            volume_map=volumes,
            schema=backup_schema,
            recovery_point={"backup_id": "backup-1", "pg_lsn": meta_snap["pg_lsn"]},
        )

        assert rec_report["old_epoch"] == str(old_epoch)
        assert rec_report["new_epoch"] == str(new_epoch)
        assert sorted(rec_report["reconciled_nodes"]) == ["node-1", "node-2", "node-3"]
        assert rec_report["quarantined_nodes"] == []
        assert rec_report["released_download_leases"] == 1
        assert str(s0["upload_id"]) in rec_report["aborted_sessions"]

        intact_ids = {f["file_id"] for f in rec_report["available_files_intact"]}
        degraded_ids = {f["file_id"] for f in rec_report["available_files_degraded"]}
        lost_ids = {f["file_id"] for f in rec_report["available_files_lost"]}
        assert str(file_a["file_id"]) in intact_ids
        assert str(file_e["file_id"]) in degraded_ids
        assert str(file_b["file_id"]) in lost_ids

        # File C allocations (created after backup-1) MUST be quarantined, NEVER auto-deleted!
        c_alloc_ids = {str(d["allocation_id"]) for d in file_c["destinations"]}
        q_alloc_ids = {q["allocation_id"] for q in rec_report["quarantined_allocations"]}
        assert c_alloc_ids.issubset(q_alloc_ids)
        assert rec_report["quarantined_bytes"] >= len(data_c) * 2
        q_by_node = rec_report["quarantined_bytes_by_node"]
        expected_q_by_node: dict[str, int] = {}
        for d in file_c["destinations"]:
            expected_q_by_node[d["node_id"]] = expected_q_by_node.get(d["node_id"], 0) + len(data_c)
        assert q_by_node == expected_q_by_node
        for budget_row in rec_report["rebuilt_budgets"]:
            expected_alloc = max(
                budget_row["charged_bytes"],
                10 * 1024 * 1024 - expected_q_by_node.get(budget_row["node_id"], 0),
            )
            assert budget_row["allocatable_bytes"] == expected_alloc
        for d in file_c["destinations"]:
            orphan_path = volumes[d["node_id"]] / "chunks" / str(d["allocation_id"])
            assert orphan_path.is_file() and orphan_path.read_bytes() == data_c

        # ------------------------------------------------------------------
        # Step 5: Restart Storage + Repository + Worker under new_epoch & verify invariants
        # ------------------------------------------------------------------
        for nid, dom, inc in node_specs:
            scope_new = Scope(str(namespace_id), str(new_epoch), nid, str(inc))
            node = _start_node(volumes[nid], scope_new, dom, provision=False)
            running_nodes[nid] = node
            # Update port mapping in restored DB (ephemeral loopback test ports changed on restart).
            with engine.begin() as conn:
                conn.execute(text(f'SET LOCAL search_path TO "{backup_schema}"'))
                conn.execute(
                    text("UPDATE storage_nodes SET port = :p WHERE node_id = :n"),
                    {"p": node["port"], "n": nid},
                )
        ports_new = {nid: n["port"] for nid, n in running_nodes.items()}

        # Old-epoch repository is STILL fenced even after cluster_control returned to ACTIVE!
        with pytest.raises(DomainError) as exc_old:
            restored_old_repo.ready()
        assert exc_old.value.code == "RECOVERY_REQUIRED"

        # Old-epoch gRPC caller is fenced by Storage (FAILED_PRECONDITION).
        a_dest0 = file_a["destinations"][0]
        old_wire_scope = pb.NodeScope(
            namespace_id=str(namespace_id),
            recovery_epoch=str(old_epoch),
            node_id=a_dest0["node_id"],
            node_incarnation=str(a_dest0["incarnation"]),
        )
        with grpc.insecure_channel(f"127.0.0.1:{ports_new[a_dest0['node_id']]}") as ch:
            stub = rpc.StorageServiceStub(ch)
            with pytest.raises(grpc.RpcError) as rpc_err:
                stub.InspectAllocation(
                    pb.AllocationRequest(
                        key=pb.AllocationKey(
                            scope=old_wire_scope, allocation_id=str(a_dest0["allocation_id"])
                        ),
                        generation=1,
                    ),
                    timeout=5,
                )
            assert rpc_err.value.code() == grpc.StatusCode.FAILED_PRECONDITION

            # Quarantined post-backup File C allocation CANNOT be read or deleted under new_epoch!
            c_dest0 = file_c["destinations"][0]
            new_wire_scope_c = pb.NodeScope(
                namespace_id=str(namespace_id),
                recovery_epoch=str(new_epoch),
                node_id=c_dest0["node_id"],
                node_incarnation=str(c_dest0["incarnation"]),
            )
            with grpc.insecure_channel(f"127.0.0.1:{ports_new[c_dest0['node_id']]}") as ch_c:
                stub_c = rpc.StorageServiceStub(ch_c)
                with pytest.raises(grpc.RpcError) as del_err:
                    stub_c.DeleteAllocation(
                        pb.AllocationRequest(
                            key=pb.AllocationKey(
                                scope=new_wire_scope_c,
                                allocation_id=str(c_dest0["allocation_id"]),
                            ),
                            generation=1,
                        ),
                        timeout=5,
                    )
                assert del_err.value.code() == grpc.StatusCode.FAILED_PRECONDITION

        # New-epoch repository serves File A bit-exact!
        repo_new = Repository(engine, namespace_id, new_epoch, schema=backup_schema, policy=policy)
        assert repo_new.ready() is True
        lease_a = repo_new.acquire_read(file_a["file_id"])
        page_a = repo_new.read_manifest(lease_a["read_id"], lease_a["lease_token"])
        part_a = page_a["items"][0]
        first_dest_a = part_a["destinations"][0]
        got_a = _read_chunk_bytes(ports_new[first_dest_a["node_id"]], part_a, first_dest_a)
        assert got_a == data_a
        repo_new.release_read(lease_a["read_id"], lease_a["lease_token"])

        # File C does NOT appear in restored catalog!
        catalog_items, _ = repo_new.file_catalog()
        catalog_ids = {f["file_id"] for f in catalog_items}
        assert file_a["file_id"] in catalog_ids
        assert file_c["file_id"] not in catalog_ids

        # Worker under new_epoch cleans aborted S0 allocations AND auto-repairs degraded File E!
        worker_new = Worker(
            repo_new,
            storage=StorageClient(),
            config=WorkerConfig(
                poll_seconds=0.05,
                repair_scan_seconds=0.05,
                shutdown_seconds=5.0,
            ),
        )
        try:
            # Drain cleanup jobs (aborted S0) and run repair discovery/execution for File E.
            for _ in range(15):
                worker_new._scan_repairs()
                jobs = repo_new.claim_jobs(worker_new.owner, 8, kinds=("CLEANUP", "REPAIR"))
                if not jobs:
                    break
                for job in jobs:
                    worker_new.execute(job)
        finally:
            worker_new.close()

        # Verify File E now has 2 verified replicas on distinct nodes/domains under new_epoch.
        lease_e = repo_new.acquire_read(file_e["file_id"])
        page_e = repo_new.read_manifest(lease_e["read_id"], lease_e["lease_token"])
        part_e = page_e["items"][0]
        e_dests = part_e["destinations"]
        assert len(e_dests) == 2
        assert len({d["node_id"] for d in e_dests}) == 2
        for d in e_dests:
            assert _read_chunk_bytes(ports_new[d["node_id"]], part_e, d) == data_e
        repo_new.release_read(lease_e["read_id"], lease_e["lease_token"])
        cat_e = repo_new.catalog_manifest(file_e["file_id"])
        cat_replicas = cat_e["items"][0]["replicas"]
        assert len(cat_replicas) == 2
        assert all(r["replica_health"] == "VERIFIED" for r in cat_replicas)
        assert len({r["node_id"] for r in cat_replicas}) == 2

        # Verify aborted S0 allocations were cleaned and released by Worker under new_epoch.
        with engine.begin() as conn:
            conn.execute(text(f'SET LOCAL search_path TO "{backup_schema}"'))
            s0_unreleased = conn.execute(
                text(
                    "SELECT COUNT(*) FROM allocations a "
                    "JOIN upload_parts p USING (chunk_id) "
                    "WHERE p.upload_id = :u AND a.state != 'RELEASED'"
                ),
                {"u": s0["upload_id"]},
            ).scalar_one()
            assert s0_unreleased == 0

        # Verify capacity ledger and admission counter invariants match DB rows strictly.
        with engine.begin() as conn:
            conn.execute(text(f'SET LOCAL search_path TO "{backup_schema}"'))
            mismatches = conn.execute(
                text(
                    """
                    SELECT b.node_id, b.charged_bytes,
                           COALESCE(SUM(a.charged_bytes) FILTER (WHERE a.state != 'RELEASED'), 0)
                    FROM node_budgets b
                    LEFT JOIN allocations a
                      ON a.node_id = b.node_id AND a.incarnation = b.incarnation
                    GROUP BY b.node_id, b.incarnation, b.charged_bytes
                    HAVING b.charged_bytes != COALESCE(
                        SUM(a.charged_bytes) FILTER (WHERE a.state != 'RELEASED'), 0
                    )
                    """
                )
            ).all()
            assert mismatches == []
            held = conn.execute(
                text(
                    "SELECT held_count FROM admission_counters WHERE resource_key='upload_sessions'"
                )
            ).scalar_one()
            assert held == 0

        # Step 6: Verify explicit operator quarantine purge works ONLY on old-epoch orphans.
        for node in running_nodes.values():
            _stop_node(node)
        running_nodes.clear()

        c_dest0 = file_c["destinations"][0]
        scope_c_active = Scope(
            str(namespace_id), str(new_epoch), c_dest0["node_id"], str(c_dest0["incarnation"])
        )
        # Refuses to purge an active-epoch allocation.
        if a_dest0["node_id"] == c_dest0["node_id"]:
            with pytest.raises(PreconditionError, match="active epoch"):
                purge_quarantined_allocations(
                    volumes[c_dest0["node_id"]], scope_c_active, [str(a_dest0["allocation_id"])]
                )
        purged = purge_quarantined_allocations(
            volumes[c_dest0["node_id"]], scope_c_active, [str(c_dest0["allocation_id"])]
        )
        assert purged["purged_allocations"] == [str(c_dest0["allocation_id"])]
        assert purged["reclaimed_bytes"] == len(data_c)
        assert not (volumes[c_dest0["node_id"]] / "chunks" / str(c_dest0["allocation_id"])).exists()
    finally:
        for node in running_nodes.values():
            _stop_node(node)
        with engine.begin() as conn:
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{live_schema}" CASCADE'))
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{backup_schema}" CASCADE'))
        engine.dispose()


def test_h01_b_recovery_safety_finalize_repairs_and_idempotent_retry(tmp_path, monkeypatch):
    url = os.environ.get("V2_TEST_DATABASE_URL") or os.environ.get("TEST_DATABASE_URL")
    if not url:
        pytest.skip("V2_TEST_DATABASE_URL is not configured")

    schema = f"test_v2_h4_edge_{uuid4().hex[:12]}"
    namespace_id = uuid4()
    old_epoch = uuid4()
    new_epoch = uuid4()
    engine = build_engine(url, pool_size=4, connect_timeout=5)
    with engine.begin() as conn:
        conn.execute(text(f'CREATE SCHEMA "{schema}"'))

    policy = Policy(
        chunk_size_bytes=262144,
        replication_factor=2,
        min_distinct_domains=2,
        max_parallel_parts=2,
        max_file_bytes=4 * 1024 * 1024,
    )
    node_specs = [
        ("node-1", "domain-a", uuid4()),
        ("node-2", "domain-b", uuid4()),
    ]
    running_nodes: dict[str, dict] = {}
    volumes: dict[str, Path] = {}

    try:
        migrate(engine, namespace_id, old_epoch, schema=schema)
        repo = Repository(engine, namespace_id, old_epoch, schema=schema, policy=policy)
        worker = Worker(
            repo,
            storage=StorageClient(),
            config=WorkerConfig(poll_seconds=0.05, shutdown_seconds=5.0),
        )
        for nid, dom, inc in node_specs:
            vol = tmp_path / "vols" / nid
            volumes[nid] = vol
            scope = Scope(str(namespace_id), str(old_epoch), nid, str(inc))
            node = _start_node(vol, scope, dom, provision=True)
            running_nodes[nid] = node
            repo.provision_node(
                nid,
                inc,
                host="127.0.0.1",
                port=node["port"],
                failure_domain=dom,
                budget=8 * 1024 * 1024,
            )
            repo.activate_node(nid, inc, observed_namespace=namespace_id, observed_epoch=old_epoch)
        ports = {nid: n["port"] for nid, n in running_nodes.items()}

        # 1. Invalid schemas must be rejected before any SQL interpolation.
        for bad_schema in ("Public", "bad-schema", 'a"; DROP TABLE files; --', ""):
            with pytest.raises(ValueError, match="Invalid PostgreSQL schema"):
                snapshot_cluster_metadata(engine, schema=bad_schema)
            with pytest.raises(ValueError, match="Invalid PostgreSQL schema"):
                enter_db_recovery_mode(engine, schema=bad_schema)
            with pytest.raises(ValueError, match="Invalid PostgreSQL schema"):
                reconcile_restored_cluster(
                    engine, new_epoch=new_epoch, volume_map=volumes, schema=bad_schema
                )

        # 2. Available file with an interrupted RESERVED repair allocation + open write_attempt.
        data_ok = b"healthy-with-pending-repair-" * 256
        file_ok = _upload_complete(repo, worker, "ok-repair.bin", data_ok, ports=ports)
        repair_alloc_id = uuid4()
        repair_attempt_id = uuid4()
        target_node, _, target_inc = node_specs[0]
        with engine.begin() as conn:
            conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
            conn.execute(
                text(
                    "INSERT INTO allocations "
                    "(allocation_id, chunk_id, node_id, incarnation, recovery_epoch, "
                    " generation, failure_domain_snapshot, charged_bytes, state, "
                    " replica_health, observation_generation) "
                    "VALUES (:aid, :cid, :nid, :inc, :ep, 1, 'domain-a', :sz, 'RESERVED', "
                    "        'UNKNOWN', 0)"
                ),
                {
                    "aid": repair_alloc_id,
                    "cid": file_ok["chunk_id"],
                    "nid": target_node,
                    "inc": target_inc,
                    "ep": old_epoch,
                    "sz": len(data_ok),
                },
            )
            conn.execute(
                text(
                    "INSERT INTO write_attempts "
                    "(attempt_id, allocation_id, generation, owner_token, state, lease_expires_at) "
                    "VALUES (:att, :aid, 1, :own, 'IN_FLIGHT', clock_timestamp() + interval '60s')"
                ),
                {"att": repair_attempt_id, "aid": repair_alloc_id, "own": uuid4()},
            )

        # 3. Upload put into FINALIZING state with an active FINALIZE job (target_id=file_id).
        data_fin = b"finalizing-upload-aborted-" * 256
        fin_digest = hashlib.sha256(data_fin).hexdigest()
        s_fin, _ = repo.create_upload(
            uuid4(),
            original_name="fin.bin",
            content_type="application/octet-stream",
            size_bytes=len(data_fin),
            expected_sha256=fin_digest,
        )
        fin_claim = repo.claim_part(s_fin["upload_id"], 0, len(data_fin), fin_digest, uuid4())
        fin_proofs = [
            _store_allocation(ports[d["node_id"]], d, data_fin) for d in fin_claim["destinations"]
        ]
        repo.confirm_part(
            s_fin["upload_id"], 0, fin_claim["claim_token"], fin_claim["revision"], fin_proofs
        )
        repo.complete_upload(s_fin["upload_id"])

        worker.close()
        for node in running_nodes.values():
            _stop_node(node)
        running_nodes.clear()

        enter_db_recovery_mode(engine, schema=schema)

        # 4. Simulate Phase 1 failure on node-2: node-1 MUST NOT prematurely activate new_epoch!
        other_epoch = str(uuid4())
        inc_2 = str(node_specs[1][2])
        ledger_2 = Ledger(
            volumes["node-2"],
            Scope(str(namespace_id), str(old_epoch), "node-2", inc_2),
            maintenance=True,
        )
        try:
            ledger_2.begin_recovery(other_epoch)
        finally:
            ledger_2.close()

        with pytest.raises(PreconditionError, match="Different recovery already pending"):
            reconcile_restored_cluster(
                engine, new_epoch=new_epoch, volume_map=volumes, schema=schema
            )

        # Assert node-1 stayed at old_epoch despite completing Phase 1 before node-2 failed.
        with sqlite3.connect(volumes["node-1"] / "ledger.sqlite3") as db1:
            active_ep_1 = db1.execute("SELECT active_epoch FROM node_identity").fetchone()[0]
            assert active_ep_1 == str(old_epoch)

        # Clear synthetic lock on node-2.
        with sqlite3.connect(volumes["node-2"] / "ledger.sqlite3") as db2:
            db2.execute("UPDATE maintenance SET mode='ACTIVE', pending_epoch=NULL")
            db2.commit()

        # 5. Simulate crash right AFTER Phase 2 volume activation and BEFORE Phase 3 DB commit.
        import metadata.v2.recovery as recovery_mod

        orig_apply = recovery_mod._apply_db_reconciliation

        def _crash_once(*args, **kwargs):
            raise RuntimeError("simulated crash before DB cutover")

        monkeypatch.setattr(recovery_mod, "_apply_db_reconciliation", _crash_once)
        with pytest.raises(RuntimeError, match="simulated crash"):
            reconcile_restored_cluster(
                engine, new_epoch=new_epoch, volume_map=volumes, schema=schema
            )
        monkeypatch.setattr(recovery_mod, "_apply_db_reconciliation", orig_apply)

        # Volumes are now on new_epoch while DB is still RECOVERING at old_epoch; retry MUST work!
        report = reconcile_restored_cluster(
            engine, new_epoch=new_epoch, volume_map=volumes, schema=schema
        )
        assert sorted(report["reconciled_nodes"]) == ["node-1", "node-2"]
        assert str(s_fin["upload_id"]) in report["aborted_sessions"]
        # Both the 2 finalizing allocations AND the 1 RESERVED repair allocation must be closed.
        assert report["closed_allocations"] == 3

        with engine.begin() as conn:
            conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
            fin_job_state = conn.execute(
                text("SELECT state, last_error FROM jobs WHERE kind='FINALIZE' AND target_id=:fid"),
                {"fid": s_fin["file_id"]},
            ).one()
            assert tuple(fin_job_state) == ("DONE", "RECOVERY_ABORTED")

            att_state = conn.execute(
                text("SELECT state, error_code FROM write_attempts WHERE attempt_id=:aid"),
                {"aid": repair_attempt_id},
            ).one()
            assert tuple(att_state) == ("CLOSED", "RECOVERY_ABORTED")

            repair_row = conn.execute(
                text("SELECT state, recovery_epoch FROM allocations WHERE allocation_id=:aid"),
                {"aid": repair_alloc_id},
            ).one()
            assert repair_row[0] == "DELETE_PENDING"
            assert repair_row[1] == new_epoch
    finally:
        for node in running_nodes.values():
            _stop_node(node)
        with engine.begin() as conn:
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{schema}" CASCADE'))
        engine.dispose()


def test_backup_and_volume_mapping_helpers():
    parsed = parse_volume_mappings(["node-1= ./a/b ", "node-2=/tmp/vol2"])
    assert set(parsed.keys()) == {"node-1", "node-2"}
    assert parsed["node-2"].is_absolute()
    for bad in ("node-1", "=path", "node-1=   "):
        with pytest.raises(ValueError):
            parse_volume_mappings([bad])

    script_path = Path(__file__).resolve().parents[1] / "scripts" / "v2_backup.py"
    spec = importlib.util.spec_from_file_location("v2_backup_under_test", script_path)
    mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(mod)

    pg_url, env = mod._pg_dump_invocation(
        "postgresql+psycopg://dfs_v2:s3cr3t%21@pg1:5432,pg2:5433/dfs_v2"
        "?target_session_attrs=read-write"
    )
    assert "s3cr3t" not in pg_url
    assert env == {"PGPASSWORD": "s3cr3t!"}
    assert "host=pg1,pg2" in pg_url
    assert "port=5432,5433" in pg_url
    assert pg_url.startswith("postgresql://dfs_v2@")
