"""Consistent V2 backup helpers and 5-step fail-closed cluster epoch recovery (B/H01).

Enforces V2_DESIGN.md §9.1 and V2_CORRECTNESS.md §5:
- SQLite ledgers are snapshotted via SQLite's Online Backup API (never raw WAL file copy).
- Restored databases MUST enter cluster_control.mode='RECOVERING' before opening.
- Recovery installs a new external recovery_epoch, verifies bytes before adoption,
  closes terminal/tombstone/in-flight allocations, quarantines unknown post-backup bytes
  without deleting or publishing them, and rebuilds node_budgets & admission_counters.
"""

import hashlib
import json
import os
import re
import sqlite3
import time
from datetime import datetime, timezone
from pathlib import Path
from uuid import UUID, uuid4

from sqlalchemy import text

from storage.v2.ledger import Ledger, PreconditionError, Scope, fsync_directory

_SCHEMA_RE = re.compile(r"^[a-z][a-z0-9_]{0,62}$")


def _validate_schema(schema: str) -> str:
    if not isinstance(schema, str) or not _SCHEMA_RE.fullmatch(schema):
        raise ValueError(f"Invalid PostgreSQL schema name: {schema!r}")
    return schema


def parse_volume_mappings(specs: list[str]) -> dict[str, Path]:
    """Parse CLI --volume node_id=/path entries into a validated mapping."""
    mapping: dict[str, Path] = {}
    for item in specs:
        if "=" not in item:
            raise ValueError(f"Invalid --volume mapping (expected node_id=path): {item}")
        node_id, raw_path = item.split("=", 1)
        node_id = node_id.strip()
        path_str = raw_path.strip()
        if not node_id or not path_str:
            raise ValueError(f"Invalid --volume mapping (empty node_id or path): {item}")
        mapping[node_id] = Path(path_str).resolve()
    return mapping


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _sha256_file(path: Path) -> tuple[int, str]:
    size = 0
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while block := handle.read(262144):
            size += len(block)
            digest.update(block)
    return size, digest.hexdigest()


def backup_sqlite_ledger(source_db: Path, dest_db: Path) -> dict:
    """Snapshot a WAL-mode SQLite ledger safely using SQLite's Online Backup API."""
    source_db = Path(source_db).resolve()
    dest_db = Path(dest_db).resolve()
    if not source_db.is_file():
        raise FileNotFoundError(f"Missing SQLite ledger: {source_db}")
    dest_db.parent.mkdir(parents=True, exist_ok=True)
    tmp_db = dest_db.with_suffix(".sqlite3.tmp")
    tmp_db.unlink(missing_ok=True)

    src_uri = f"file:{source_db.as_posix()}?mode=ro"
    src = sqlite3.connect(src_uri, uri=True, timeout=10.0)
    dst = sqlite3.connect(tmp_db)
    try:
        src.backup(dst)
        dst.commit()
    finally:
        dst.close()
        src.close()

    with tmp_db.open("rb") as handle:
        os.fsync(handle.fileno())
    tmp_db.replace(dest_db)
    if os.name == "posix":
        fsync_directory(dest_db.parent)
    size, digest = _sha256_file(dest_db)
    return {"path": str(dest_db), "size_bytes": size, "sha256": digest}


def snapshot_cluster_metadata(engine, *, schema: str = "public") -> dict:
    """Read a consistent primary snapshot of cluster identity and AVAILABLE manifest allocations."""
    _validate_schema(schema)
    with engine.connect() as conn:
        trans = conn.begin()
        try:
            conn.execute(text("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY"))
            conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
            conn.execute(text("SET LOCAL statement_timeout='15s'"))
            in_recovery = bool(conn.execute(text("SELECT pg_is_in_recovery()")).scalar_one())
            if in_recovery:
                raise RuntimeError("Backup metadata snapshot requires the PostgreSQL primary")
            pg_lsn = str(conn.execute(text("SELECT pg_current_wal_lsn()::text")).scalar_one())
            control = (
                conn.execute(
                    text(
                        "SELECT namespace_id, recovery_epoch, mode "
                        "FROM cluster_control WHERE singleton=1"
                    )
                )
                .mappings()
                .one()
            )
            nodes = [
                {
                    "node_id": r["node_id"],
                    "failure_domain": r["failure_domain"],
                    "active_incarnation": str(r["active_incarnation"]),
                    "health_state": r["health_state"],
                    "enabled": bool(r["enabled"]),
                    "allocatable_bytes": int(r["allocatable_bytes"]),
                    "charged_bytes": int(r["charged_bytes"]),
                }
                for r in conn.execute(
                    text(
                        """
                        SELECT n.node_id, n.failure_domain, n.active_incarnation,
                               n.health_state, n.enabled,
                               b.allocatable_bytes, b.charged_bytes
                        FROM storage_nodes n
                        JOIN node_budgets b
                          ON b.node_id = n.node_id AND b.incarnation = n.active_incarnation
                        ORDER BY n.node_id
                        """
                    )
                )
                .mappings()
                .all()
            ]
            files = [
                {
                    "file_id": str(r["file_id"]),
                    "version_id": str(r["version_id"]),
                    "original_name": r["original_name"],
                    "size_bytes": int(r["size_bytes"]),
                    "expected_sha256": r["expected_sha256"],
                    "actual_sha256": r["actual_sha256"],
                }
                for r in conn.execute(
                    text(
                        """
                        SELECT file_id, version_id, original_name, size_bytes,
                               expected_sha256, actual_sha256
                        FROM files
                        WHERE state = 'AVAILABLE'
                        ORDER BY created_at ASC, file_id ASC
                        """
                    )
                )
                .mappings()
                .all()
            ]
            allocations = [
                {
                    "allocation_id": str(r["allocation_id"]),
                    "chunk_id": str(r["chunk_id"]),
                    "file_id": str(r["file_id"]),
                    "node_id": r["node_id"],
                    "incarnation": str(r["incarnation"]),
                    "recovery_epoch": str(r["recovery_epoch"]),
                    "size_bytes": int(r["size_bytes"]),
                    "checksum_sha256": r["checksum_sha256"],
                    "state": r["state"],
                    "replica_health": r["replica_health"],
                }
                for r in conn.execute(
                    text(
                        """
                        SELECT a.allocation_id, a.chunk_id, f.file_id, a.node_id,
                               a.incarnation, a.recovery_epoch, p.size_bytes,
                               p.checksum_sha256, a.state, a.replica_health
                        FROM files f
                        JOIN manifest_parts mp ON mp.version_id = f.version_id
                        JOIN upload_parts p ON p.chunk_id = mp.chunk_id
                        JOIN allocations a ON a.chunk_id = p.chunk_id
                        WHERE f.state = 'AVAILABLE' AND a.state = 'STORED'
                        ORDER BY a.node_id, a.allocation_id
                        """
                    )
                )
                .mappings()
                .all()
            ]
            trans.commit()
        except BaseException:
            if trans.is_active:
                trans.rollback()
            raise
    return {
        "captured_at": _now_iso(),
        "schema": schema,
        "pg_lsn": pg_lsn,
        "namespace_id": str(control["namespace_id"]),
        "recovery_epoch": str(control["recovery_epoch"]),
        "cluster_mode": control["mode"],
        "nodes": nodes,
        "available_files": files,
        "referenced_allocations": allocations,
    }


def backup_storage_volume(
    source_root: Path, dest_root: Path, expected_allocations: list[dict]
) -> dict:
    """Create a self-contained verified backup of one Storage volume's ledger and chunks."""
    source_root = Path(source_root).resolve()
    dest_root = Path(dest_root).resolve()
    chunks_dest = dest_root / "chunks"
    chunks_dest.mkdir(parents=True, exist_ok=True)

    ledger_info = backup_sqlite_ledger(source_root / "ledger.sqlite3", dest_root / "ledger.sqlite3")
    copied = []
    missing = []
    corrupt = []

    for item in expected_allocations:
        alloc_id = item["allocation_id"]
        src = source_root / "chunks" / alloc_id
        if not src.is_file():
            missing.append(alloc_id)
            continue
        dst = chunks_dest / alloc_id
        tmp = chunks_dest / f".{alloc_id}.tmp"
        size = 0
        digest = hashlib.sha256()
        with src.open("rb") as fin, tmp.open("wb") as fout:
            while block := fin.read(262144):
                size += len(block)
                digest.update(block)
                fout.write(block)
            fout.flush()
            os.fsync(fout.fileno())
        actual_hash = digest.hexdigest()
        if size != item["size_bytes"] or actual_hash != item["checksum_sha256"]:
            tmp.unlink(missing_ok=True)
            corrupt.append(
                {
                    "allocation_id": alloc_id,
                    "expected_size": item["size_bytes"],
                    "actual_size": size,
                    "expected_sha256": item["checksum_sha256"],
                    "actual_sha256": actual_hash,
                }
            )
            continue
        tmp.replace(dst)
        copied.append({"allocation_id": alloc_id, "size_bytes": size, "sha256": actual_hash})

    if os.name == "posix":
        fsync_directory(chunks_dest)
    return {
        "source_root": str(source_root),
        "dest_root": str(dest_root),
        "ledger": ledger_info,
        "copied_count": len(copied),
        "missing_allocations": missing,
        "corrupt_allocations": corrupt,
    }


def enter_db_recovery_mode(engine, *, schema: str = "public") -> dict:
    """Fail-closed gate: force restored DB into cluster_control.mode='RECOVERING'."""
    _validate_schema(schema)
    with engine.begin() as conn:
        conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        conn.execute(text("SET LOCAL lock_timeout='5s'"))
        conn.execute(text("SET LOCAL statement_timeout='15s'"))
        row = (
            conn.execute(
                text(
                    "UPDATE cluster_control "
                    "SET mode = 'RECOVERING', updated_at = clock_timestamp() "
                    "WHERE singleton = 1 "
                    "RETURNING namespace_id, recovery_epoch, mode"
                )
            )
            .mappings()
            .one()
        )
    return {
        "namespace_id": str(row["namespace_id"]),
        "recovery_epoch": str(row["recovery_epoch"]),
        "mode": row["mode"],
    }


def _read_ledger_rows(ledger: Ledger) -> dict[str, dict]:
    rows = {}
    after = 0
    while True:
        batch = ledger._db.execute(
            "SELECT * FROM allocations WHERE inventory_sequence > ? "
            "ORDER BY inventory_sequence LIMIT 256",
            (after,),
        ).fetchall()
        if not batch:
            break
        for raw in batch:
            item = dict(raw)
            after = item["inventory_sequence"]
            rows[item["allocation_id"]] = item
    return rows


def _load_recovery_inputs(
    engine, *, schema: str, new_epoch: UUID
) -> tuple[UUID, UUID, list[dict], dict[str, dict[str, dict]]]:
    with engine.connect() as conn:
        trans = conn.begin()
        try:
            conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
            control = (
                conn.execute(
                    text(
                        "SELECT namespace_id, recovery_epoch, mode "
                        "FROM cluster_control WHERE singleton=1"
                    )
                )
                .mappings()
                .one()
            )
            if control["mode"] != "RECOVERING":
                raise RuntimeError(
                    "Cluster DB must be in mode='RECOVERING' before running epoch reconciliation"
                )
            namespace_id = control["namespace_id"]
            old_epoch = control["recovery_epoch"]
            if old_epoch == new_epoch:
                raise ValueError("new_epoch must differ from restored DB recovery_epoch")

            nodes = [
                dict(r)
                for r in conn.execute(
                    text(
                        """
                        SELECT n.node_id, n.active_incarnation, n.failure_domain, n.enabled,
                               i.recovery_epoch AS inc_epoch, i.state AS inc_state
                        FROM storage_nodes n
                        JOIN node_incarnations i
                          ON i.node_id = n.node_id AND i.incarnation = n.active_incarnation
                        ORDER BY n.node_id
                        """
                    )
                )
                .mappings()
                .all()
            ]
            alloc_rows = [
                dict(r)
                for r in conn.execute(
                    text(
                        """
                        SELECT a.allocation_id, a.chunk_id, a.node_id, a.incarnation,
                               a.recovery_epoch, a.generation, a.charged_bytes, a.state,
                               a.replica_health, p.size_bytes, p.checksum_sha256,
                               s.upload_id, s.state AS session_state,
                               f.file_id, f.state AS file_state
                        FROM allocations a
                        JOIN upload_parts p ON p.chunk_id = a.chunk_id
                        JOIN upload_sessions s ON s.upload_id = p.upload_id
                        JOIN files f ON f.file_id = s.file_id
                        ORDER BY a.node_id, a.allocation_id
                        """
                    )
                )
                .mappings()
                .all()
            ]
            trans.commit()
        except BaseException:
            if trans.is_active:
                trans.rollback()
            raise

    db_allocs_by_node: dict[str, dict[str, dict]] = {}
    for row in alloc_rows:
        db_allocs_by_node.setdefault(row["node_id"], {})[str(row["allocation_id"])] = row
    return namespace_id, old_epoch, nodes, db_allocs_by_node


def _open_ledger_for_recovery(
    root: Path,
    *,
    namespace_id: str,
    old_epoch_str: str,
    new_epoch_str: str,
    node_id: str,
    inc_str: str,
) -> tuple[Ledger, bool]:
    old_scope = Scope(namespace_id, old_epoch_str, node_id, inc_str)
    try:
        return Ledger(root, old_scope, maintenance=True), False
    except PreconditionError:
        new_scope = Scope(namespace_id, new_epoch_str, node_id, inc_str)
        ledger = Ledger(root, new_scope, maintenance=True)
        try:
            maint = ledger._db.execute("SELECT mode, pending_epoch FROM maintenance").fetchone()
            if maint is None or tuple(maint) != ("ACTIVE", None):
                raise PreconditionError("Volume already activated with pending maintenance state")
            return ledger, True
        except BaseException:
            ledger.close()
            raise


def _quarantined_disk_bytes(root: Path, alloc_id_str: str, disk: dict) -> int:
    total = 0
    chunk_path = root / "chunks" / alloc_id_str
    if chunk_path.is_file():
        total += chunk_path.stat().st_size
    temp_name = disk.get("temp_name")
    if temp_name:
        temp_path = root / "tmp" / temp_name
        if temp_path.is_file():
            total += temp_path.stat().st_size
    return total


def _reconcile_node_volume(
    ledger: Ledger,
    root: Path,
    *,
    node_id: str,
    new_epoch_str: str,
    already_activated: bool,
    db_for_node: dict[str, dict],
    outcomes: dict,
) -> None:
    if not already_activated:
        ledger.begin_recovery(new_epoch_str)
    disk_rows = _read_ledger_rows(ledger)

    for alloc_id_str, rec in db_for_node.items():
        alloc_uuid = rec["allocation_id"]
        disk = disk_rows.get(alloc_id_str)
        file_state = rec["file_state"]
        db_state = rec["state"]

        if file_state == "AVAILABLE" and db_state == "STORED":
            verified = (
                disk is not None
                and disk["state"] == "STORED"
                and disk["chunk_id"] == str(rec["chunk_id"])
                and disk["size_bytes"] == rec["size_bytes"]
                and disk["checksum_sha256"] == rec["checksum_sha256"]
                and ledger.verify_final(disk)
            )
            if verified:
                if not already_activated:
                    ledger.adopt(alloc_id_str, close=False)
                outcomes["adopted_ids"].append(alloc_uuid)
            else:
                chunk_exists = (root / "chunks" / alloc_id_str).exists()
                if not already_activated:
                    was_corrupt_stored = (
                        disk is not None and disk["state"] == "STORED" and chunk_exists
                    )
                    if disk is not None:
                        ledger.adopt(alloc_id_str, close=True)
                else:
                    # On Phase 2/3 retry, a corrupt STORED file has state='DELETED' and epoch=new.
                    was_corrupt_stored = (
                        disk is not None
                        and disk["epoch"] == new_epoch_str
                        and disk["state"] == "DELETED"
                        and chunk_exists
                    )
                target = outcomes["corrupt_ids"] if was_corrupt_stored else outcomes["missing_ids"]
                target.append(alloc_uuid)
        elif db_state == "RELEASED":
            if not already_activated:
                if disk is not None and disk["state"] != "DELETED":
                    ledger.adopt(alloc_id_str, close=True)
                    outcomes["closed_ids"].append(alloc_uuid)
            elif disk is not None and disk["epoch"] == new_epoch_str and disk["state"] == "DELETED":
                outcomes["closed_ids"].append(alloc_uuid)
        else:
            # Close every non-(AVAILABLE & STORED), non-RELEASED allocation: aborted/in-flight
            # sessions, DELETING/DELETED/FAILED files, or interrupted repair/DELETE_PENDING rows.
            if not already_activated and disk is not None:
                ledger.adopt(alloc_id_str, close=True)
            outcomes["closed_ids"].append(alloc_uuid)

    node_quarantined_bytes = 0
    for alloc_id_str, disk in disk_rows.items():
        if alloc_id_str in db_for_node or disk["state"] == "DELETED":
            continue
        disk_bytes = _quarantined_disk_bytes(root, alloc_id_str, disk)
        node_quarantined_bytes += disk_bytes
        outcomes["quarantined_bytes"] += disk_bytes
        outcomes["quarantined_allocations"].append(
            {
                "node_id": node_id,
                "allocation_id": alloc_id_str,
                "chunk_id": disk["chunk_id"],
                "storage_state": disk["state"],
                "storage_epoch": disk["epoch"],
                "size_bytes": disk["size_bytes"],
                "disk_bytes": disk_bytes,
            }
        )
    if node_quarantined_bytes > 0:
        outcomes["quarantined_bytes_by_node"][node_id] = node_quarantined_bytes


def _reconcile_storage_volumes(
    *,
    namespace_id: UUID,
    nodes: list[dict],
    db_allocs_by_node: dict[str, dict[str, dict]],
    volume_map: dict[str, Path],
    new_epoch_str: str,
) -> dict:
    outcomes: dict = {
        "reconciled_nodes": [],
        "quarantined_nodes": [],
        "adopted_ids": [],
        "closed_ids": [],
        "missing_ids": [],
        "corrupt_ids": [],
        "quarantined_allocations": [],
        "quarantined_bytes": 0,
        "quarantined_bytes_by_node": {},
    }
    prepared_ledgers: list[tuple[str, Ledger, bool]] = []
    try:
        # Phase 1: open, verify, adopt/close, and tally quarantined bytes across ALL nodes first.
        for node in nodes:
            node_id = node["node_id"]
            if node_id not in volume_map:
                outcomes["quarantined_nodes"].append(node_id)
                continue
            inc_str = str(node["active_incarnation"])
            root = Path(volume_map[node_id]).resolve()
            ledger, already_activated = _open_ledger_for_recovery(
                root,
                namespace_id=str(namespace_id),
                old_epoch_str=str(node["inc_epoch"]),
                new_epoch_str=new_epoch_str,
                node_id=node_id,
                inc_str=inc_str,
            )
            prepared_ledgers.append((node_id, ledger, already_activated))
            db_for_node = {
                aid: rec
                for aid, rec in db_allocs_by_node.get(node_id, {}).items()
                if str(rec["incarnation"]) == inc_str
            }
            _reconcile_node_volume(
                ledger,
                root,
                node_id=node_id,
                new_epoch_str=new_epoch_str,
                already_activated=already_activated,
                db_for_node=db_for_node,
                outcomes=outcomes,
            )

        # Phase 2: only activate new_epoch once every reachable volume succeeded in Phase 1.
        for node_id, ledger, already_activated in prepared_ledgers:
            if not already_activated:
                ledger.activate_epoch(new_epoch_str)
            outcomes["reconciled_nodes"].append(node_id)
    finally:
        for _node_id, ledger, _already in prepared_ledgers:
            ledger.close()

    return outcomes


def _apply_db_reconciliation(
    engine,
    *,
    schema: str,
    old_epoch: UUID,
    new_epoch: UUID,
    outcomes: dict,
) -> tuple[int, list[str], list[dict], list[dict]]:
    with engine.begin() as conn:
        conn.execute(text(f'SET LOCAL search_path TO "{schema}"'))
        conn.execute(text("SET LOCAL lock_timeout='5s'"))
        conn.execute(text("SET LOCAL statement_timeout='30s'"))

        ctl = (
            conn.execute(
                text(
                    "SELECT mode, recovery_epoch FROM cluster_control WHERE singleton=1 FOR UPDATE"
                )
            )
            .mappings()
            .one()
        )
        if ctl["mode"] != "RECOVERING" or ctl["recovery_epoch"] != old_epoch:
            raise RuntimeError("cluster_control changed concurrently during reconciliation")

        released_leases = int(
            conn.execute(
                text(
                    "UPDATE download_leases "
                    "SET state = 'RELEASED', released_at = clock_timestamp() "
                    "WHERE state = 'ACTIVE'"
                )
            ).rowcount
            or 0
        )

        aborted_sessions = [
            str(r)
            for r in conn.execute(
                text(
                    "UPDATE upload_sessions "
                    "SET state = 'FAILED', active_claims = 0, "
                    "    error_code = 'RECOVERY_ABORTED', "
                    "    admission_released_at = "
                    "        COALESCE(admission_released_at, clock_timestamp()) "
                    "WHERE state IN ('OPEN', 'FINALIZING') "
                    "RETURNING upload_id"
                )
            ).scalars()
        ]
        if aborted_sessions:
            aborted_uuids = [UUID(u) for u in aborted_sessions]
            conn.execute(
                text(
                    "UPDATE files SET state = 'FAILED', revision = revision + 1 "
                    "WHERE file_id IN ("
                    "  SELECT file_id FROM upload_sessions WHERE upload_id = ANY(:ids)"
                    ") AND state IN ('UPLOADING', 'VERIFYING')"
                ),
                {"ids": aborted_uuids},
            )
            conn.execute(
                text(
                    "UPDATE upload_parts "
                    "SET claim_held = FALSE, claim_token = NULL, claim_owner = NULL, "
                    "    claim_expires_at = NULL, revision = revision + 1 "
                    "WHERE upload_id = ANY(:ids)"
                ),
                {"ids": aborted_uuids},
            )
            # FINALIZE jobs set target_id=file_id while RECONCILE jobs set target_id=chunk_id.
            conn.execute(
                text(
                    "UPDATE jobs SET state = 'DONE', lease_owner = NULL, lease_expires_at = NULL, "
                    "    last_error = 'RECOVERY_ABORTED' "
                    "WHERE kind IN ('FINALIZE', 'RECONCILE') "
                    "  AND state IN ('READY', 'RUNNING', 'RETRY') "
                    "  AND ("
                    "      target_id = ANY(:ids) "
                    "      OR target_id IN ("
                    "          SELECT file_id FROM upload_sessions WHERE upload_id = ANY(:ids)"
                    "      ) "
                    "      OR target_id IN ("
                    "          SELECT chunk_id FROM upload_parts WHERE upload_id = ANY(:ids)"
                    "      )"
                    "  )"
                ),
                {"ids": aborted_uuids},
            )

        conn.execute(
            text(
                "UPDATE jobs SET state = 'READY', lease_owner = NULL, lease_expires_at = NULL, "
                "    run_after = clock_timestamp() "
                "WHERE state = 'RUNNING'"
            )
        )

        reconciled_nodes = outcomes["reconciled_nodes"]
        if reconciled_nodes:
            conn.execute(
                text(
                    "UPDATE node_incarnations "
                    "SET recovery_epoch = :new_epoch, state = 'ACTIVE' "
                    "WHERE (node_id, incarnation) IN ("
                    "  SELECT node_id, active_incarnation FROM storage_nodes "
                    "  WHERE node_id = ANY(:nodes)"
                    ")"
                ),
                {"new_epoch": new_epoch, "nodes": reconciled_nodes},
            )
            conn.execute(
                text(
                    "UPDATE storage_nodes "
                    "SET health_state = 'ACTIVE', health_generation = health_generation + 1 "
                    "WHERE node_id = ANY(:nodes) AND enabled = TRUE"
                ),
                {"nodes": reconciled_nodes},
            )
            conn.execute(
                text(
                    "UPDATE node_health_polls "
                    "SET ticket_expires_at = NULL, next_poll_at = clock_timestamp(), "
                    "    consecutive_failures = 0, consecutive_successes = 0 "
                    "WHERE node_id = ANY(:nodes)"
                ),
                {"nodes": reconciled_nodes},
            )

        quarantined_nodes = outcomes["quarantined_nodes"]
        if quarantined_nodes:
            conn.execute(
                text(
                    "UPDATE node_incarnations "
                    "SET state = 'QUARANTINED' "
                    "WHERE (node_id, incarnation) IN ("
                    "  SELECT node_id, active_incarnation FROM storage_nodes "
                    "  WHERE node_id = ANY(:nodes)"
                    ")"
                ),
                {"nodes": quarantined_nodes},
            )
            conn.execute(
                text(
                    "UPDATE storage_nodes "
                    "SET health_state = 'QUARANTINED', health_generation = health_generation + 1 "
                    "WHERE node_id = ANY(:nodes)"
                ),
                {"nodes": quarantined_nodes},
            )

        for health_label, id_key in (
            ("VERIFIED", "adopted_ids"),
            ("MISSING", "missing_ids"),
            ("CORRUPT", "corrupt_ids"),
        ):
            ids = outcomes[id_key]
            if ids:
                conn.execute(
                    text(
                        "UPDATE allocations "
                        "SET recovery_epoch = :new_epoch, replica_health = :health, "
                        "    observation_generation = observation_generation + 1, "
                        "    observed_at = clock_timestamp() "
                        "WHERE allocation_id = ANY(:ids)"
                    ),
                    {"new_epoch": new_epoch, "health": health_label, "ids": ids},
                )

        closed_ids = outcomes["closed_ids"]
        if closed_ids:
            conn.execute(
                text(
                    "UPDATE write_attempts "
                    "SET state = 'CLOSED', "
                    "    finished_at = COALESCE(finished_at, clock_timestamp()), "
                    "    error_code = COALESCE(error_code, 'RECOVERY_ABORTED') "
                    "WHERE allocation_id = ANY(:ids) "
                    "  AND state IN ('INTENDED', 'IN_FLIGHT', 'UNKNOWN')"
                ),
                {"ids": closed_ids},
            )
            pending_closed = [
                r
                for r in conn.execute(
                    text(
                        "UPDATE allocations "
                        "SET recovery_epoch = :new_epoch, state = 'DELETE_PENDING', "
                        "    generation = generation + 1 "
                        "WHERE allocation_id = ANY(:ids) AND state != 'RELEASED' "
                        "RETURNING allocation_id"
                    ),
                    {"new_epoch": new_epoch, "ids": closed_ids},
                ).scalars()
            ]
            for alloc_uuid in pending_closed:
                conn.execute(
                    text(
                        "INSERT INTO jobs "
                        "(job_id, kind, dedup_key, target_id, payload, state, run_after, "
                        " attempts, fencing_token) "
                        "VALUES (:jid, 'CLEANUP', :dedup, :target, CAST(:payload AS jsonb), "
                        "        'READY', clock_timestamp(), 0, 0) "
                        "ON CONFLICT DO NOTHING"
                    ),
                    {
                        "jid": uuid4(),
                        "dedup": f"allocation:{alloc_uuid}",
                        "target": alloc_uuid,
                        "payload": json.dumps({"allocation_id": str(alloc_uuid)}),
                    },
                )

        # Rebuild charged_bytes strictly from non-RELEASED rows, then deduct quarantined_bytes
        # from allocatable_bytes so new placements cannot reuse unpurged quarantined disk space.
        conn.execute(
            text(
                """
                UPDATE node_budgets b
                SET charged_bytes = COALESCE((
                    SELECT SUM(a.charged_bytes)
                    FROM allocations a
                    WHERE a.node_id = b.node_id
                      AND a.incarnation = b.incarnation
                      AND a.state != 'RELEASED'
                ), 0),
                    revision = b.revision + 1
                """
            )
        )
        for node_id, q_bytes in outcomes["quarantined_bytes_by_node"].items():
            conn.execute(
                text(
                    "UPDATE node_budgets "
                    "SET allocatable_bytes = GREATEST(charged_bytes, allocatable_bytes - :q), "
                    "    revision = revision + 1 "
                    "WHERE node_id = :node_id "
                    "  AND incarnation = ("
                    "      SELECT active_incarnation FROM storage_nodes WHERE node_id = :node_id"
                    "  )"
                ),
                {"node_id": node_id, "q": q_bytes},
            )

        conn.execute(
            text(
                """
                UPDATE admission_counters
                SET held_count = (
                    SELECT COUNT(*) FROM upload_sessions WHERE admission_released_at IS NULL
                ),
                    revision = revision + 1
                WHERE resource_key = 'upload_sessions'
                """
            )
        )

        file_health_rows = (
            conn.execute(
                text(
                    """
                    WITH part_health AS (
                        SELECT
                            f.file_id,
                            f.original_name,
                            s.replication_factor,
                            s.min_distinct_domains,
                            mp.chunk_id,
                            COUNT(a.allocation_id) FILTER (
                                WHERE a.state = 'STORED'
                                  AND a.replica_health NOT IN ('MISSING', 'CORRUPT')
                                  AND a.recovery_epoch = :new_epoch
                                  AND sn.enabled = TRUE
                                  AND sn.health_state = 'ACTIVE'
                                  AND ni.state = 'ACTIVE'
                                  AND ni.recovery_epoch = :new_epoch
                            )::int AS healthy_replicas,
                            COUNT(DISTINCT a.failure_domain_snapshot) FILTER (
                                WHERE a.state = 'STORED'
                                  AND a.replica_health NOT IN ('MISSING', 'CORRUPT')
                                  AND a.recovery_epoch = :new_epoch
                                  AND sn.enabled = TRUE
                                  AND sn.health_state = 'ACTIVE'
                                  AND ni.state = 'ACTIVE'
                                  AND ni.recovery_epoch = :new_epoch
                            )::int AS healthy_domains
                        FROM files f
                        JOIN upload_sessions s ON s.file_id = f.file_id
                        LEFT JOIN manifest_parts mp ON mp.version_id = f.version_id
                        LEFT JOIN allocations a ON a.chunk_id = mp.chunk_id
                        LEFT JOIN storage_nodes sn
                          ON sn.node_id = a.node_id AND sn.active_incarnation = a.incarnation
                        LEFT JOIN node_incarnations ni
                          ON ni.node_id = a.node_id AND ni.incarnation = a.incarnation
                        WHERE f.state = 'AVAILABLE'
                        GROUP BY f.file_id, f.original_name, s.replication_factor,
                                 s.min_distinct_domains, mp.chunk_id
                    )
                    SELECT
                        file_id,
                        original_name,
                        COALESCE(MIN(healthy_replicas), 0)::int AS min_replicas,
                        COALESCE(MIN(healthy_domains), 0)::int AS min_domains,
                        MAX(replication_factor)::int AS required_rf,
                        MAX(min_distinct_domains)::int AS required_domains,
                        COUNT(chunk_id)::int AS chunk_count
                    FROM part_health
                    GROUP BY file_id, original_name
                    ORDER BY file_id
                    """
                ),
                {"new_epoch": new_epoch},
            )
            .mappings()
            .all()
        )

        rebuilt_budgets = [
            {
                "node_id": r["node_id"],
                "incarnation": str(r["incarnation"]),
                "allocatable_bytes": int(r["allocatable_bytes"]),
                "charged_bytes": int(r["charged_bytes"]),
            }
            for r in conn.execute(
                text(
                    "SELECT node_id, incarnation, allocatable_bytes, charged_bytes "
                    "FROM node_budgets ORDER BY node_id, incarnation"
                )
            )
            .mappings()
            .all()
        ]

        conn.execute(
            text(
                "UPDATE cluster_control "
                "SET recovery_epoch = :new_epoch, mode = 'ACTIVE', updated_at = clock_timestamp() "
                "WHERE singleton = 1"
            ),
            {"new_epoch": new_epoch},
        )
    return released_leases, aborted_sessions, file_health_rows, rebuilt_budgets


def _summarize_file_health(
    file_health_rows: list[dict],
) -> tuple[list[dict], list[dict], list[dict]]:
    files_intact = []
    files_degraded = []
    files_lost = []
    for row in file_health_rows:
        entry = {
            "file_id": str(row["file_id"]),
            "original_name": row["original_name"],
            "chunk_count": row["chunk_count"],
            "min_replicas": row["min_replicas"],
            "min_domains": row["min_domains"],
            "required_rf": row["required_rf"],
            "required_domains": row["required_domains"],
        }
        if row["chunk_count"] == 0 or (
            row["min_replicas"] >= row["required_rf"]
            and row["min_domains"] >= row["required_domains"]
        ):
            files_intact.append(entry)
        elif row["min_replicas"] > 0:
            files_degraded.append(entry)
        else:
            files_lost.append(entry)
    return files_intact, files_degraded, files_lost


def reconcile_restored_cluster(
    engine,
    *,
    new_epoch: UUID,
    volume_map: dict[str, Path],
    schema: str = "public",
    recovery_point: dict | None = None,
) -> dict:
    """Execute the full 5-step fail-closed epoch reconciliation against a restored DB.

    Requires:
    - All API/Internal/Transfer/Worker/Storage serving processes are stopped and isolated.
    - Restored DB is already in cluster_control.mode='RECOVERING'.
    - volume_map maps reconciled node_id -> local POSIX Storage volume directory.
    """
    _validate_schema(schema)
    started = time.monotonic()
    new_epoch_str = str(new_epoch)
    namespace_id, old_epoch, nodes, db_allocs_by_node = _load_recovery_inputs(
        engine, schema=schema, new_epoch=new_epoch
    )
    outcomes = _reconcile_storage_volumes(
        namespace_id=namespace_id,
        nodes=nodes,
        db_allocs_by_node=db_allocs_by_node,
        volume_map=volume_map,
        new_epoch_str=new_epoch_str,
    )
    released_leases, aborted_sessions, file_health_rows, rebuilt_budgets = _apply_db_reconciliation(
        engine,
        schema=schema,
        old_epoch=old_epoch,
        new_epoch=new_epoch,
        outcomes=outcomes,
    )
    files_intact, files_degraded, files_lost = _summarize_file_health(file_health_rows)
    return {
        "completed_at": _now_iso(),
        "rto_seconds": round(time.monotonic() - started, 3),
        "recovery_point": recovery_point or {},
        "namespace_id": str(namespace_id),
        "old_epoch": str(old_epoch),
        "new_epoch": new_epoch_str,
        "reconciled_nodes": outcomes["reconciled_nodes"],
        "quarantined_nodes": outcomes["quarantined_nodes"],
        "adopted_allocations": len(outcomes["adopted_ids"]),
        "closed_allocations": len(outcomes["closed_ids"]),
        "missing_allocations": [str(u) for u in outcomes["missing_ids"]],
        "corrupt_allocations": [str(u) for u in outcomes["corrupt_ids"]],
        "aborted_sessions": aborted_sessions,
        "released_download_leases": released_leases,
        "quarantined_allocations": outcomes["quarantined_allocations"],
        "quarantined_bytes": outcomes["quarantined_bytes"],
        "quarantined_bytes_by_node": outcomes["quarantined_bytes_by_node"],
        "available_files_intact": files_intact,
        "available_files_degraded": files_degraded,
        "available_files_lost": files_lost,
        "rebuilt_budgets": rebuilt_budgets,
    }


def purge_quarantined_allocations(
    volume_root: Path, scope: Scope, allocation_ids: list[str]
) -> dict:
    """Explicit operator action to unlink verified old-epoch quarantined orphan allocations.

    Never invoked automatically during cluster recovery. Refuses to touch any allocation
    belonging to the active recovery_epoch.
    """
    volume_root = Path(volume_root).resolve()
    ledger = Ledger(volume_root, scope, maintenance=True)
    purged = []
    reclaimed_bytes = 0
    try:
        for alloc_id in allocation_ids:
            row = ledger.lookup(alloc_id)
            if row["epoch"] == scope.recovery_epoch:
                raise PreconditionError(
                    f"Allocation {alloc_id} belongs to active epoch; refusing quarantine purge"
                )
            chunk_path = volume_root / "chunks" / alloc_id
            if chunk_path.is_file():
                reclaimed_bytes += chunk_path.stat().st_size
                chunk_path.unlink(missing_ok=True)
            if row["temp_name"]:
                (volume_root / "tmp" / row["temp_name"]).unlink(missing_ok=True)
            if os.name == "posix":
                fsync_directory(volume_root / "chunks")
                fsync_directory(volume_root / "tmp")
            with ledger.transaction() as db:
                db.execute(
                    "UPDATE allocations SET state='DELETED', temp_name=NULL, cleanup_complete=1 "
                    "WHERE allocation_id=?",
                    (alloc_id,),
                )
            purged.append(alloc_id)
    finally:
        ledger.close()
    return {"purged_allocations": purged, "reclaimed_bytes": reclaimed_bytes}
