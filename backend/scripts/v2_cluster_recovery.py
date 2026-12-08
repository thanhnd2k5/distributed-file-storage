"""Cluster-wide offline recovery CLI implementing V2_DESIGN.md §9.1 (B/H01).

Subcommands:
- enter-recovery: forces restored DB into cluster_control.mode='RECOVERING' (fail-closed).
- reconcile: installs a new recovery_epoch across Storage volumes & DB, adopts valid
  AVAILABLE replicas, fences terminal/in-flight allocations, quarantines post-backup orphans,
  rebuilds node_budgets & admission_counters, and emits recovery_report.json.
- purge-quarantine: explicit operator command to reclaim confirmed old-epoch orphan bytes.
"""

import argparse
import json
import os
from pathlib import Path
from uuid import UUID, uuid4

from metadata.v2.db import build_engine
from metadata.v2.recovery import (
    enter_db_recovery_mode,
    parse_volume_mappings,
    purge_quarantined_allocations,
    reconcile_restored_cluster,
)
from storage.v2.ledger import Scope


def main():
    parser = argparse.ArgumentParser(description="V2 cluster-wide offline recovery CLI (B/H01).")
    sub = parser.add_subparsers(dest="command", required=True)

    p_enter = sub.add_parser("enter-recovery", help="Force restored DB into mode='RECOVERING'.")
    p_enter.add_argument("--schema", default=os.environ.get("V2_DATABASE_SCHEMA", "public"))

    p_rec = sub.add_parser("reconcile", help="Reconcile restored DB with Storage volumes.")
    p_rec.add_argument("--new-epoch", help="Explicit new recovery_epoch UUID (default: generate)")
    p_rec.add_argument(
        "--volume",
        action="append",
        default=[],
        help="Offline Storage volume mapping NODE_ID=PATH (repeatable)",
    )
    p_rec.add_argument("--schema", default=os.environ.get("V2_DATABASE_SCHEMA", "public"))
    p_rec.add_argument(
        "--backup-manifest", help="Optional backup_manifest.json for report metadata"
    )
    p_rec.add_argument("--report-path", help="Optional output path for recovery_report.json")

    p_purge = sub.add_parser(
        "purge-quarantine", help="Explicitly delete operator-approved old-epoch orphan allocations."
    )
    p_purge.add_argument("--volume", required=True, help="Offline Storage volume path")
    p_purge.add_argument("--node-id", required=True)
    p_purge.add_argument("--incarnation", required=True)
    p_purge.add_argument("--namespace-id", default=os.environ.get("V2_NAMESPACE_ID"))
    p_purge.add_argument("--active-epoch", default=os.environ.get("V2_RECOVERY_EPOCH"))
    p_purge.add_argument("--allocation", action="append", required=True)

    args = parser.parse_args()

    if args.command == "enter-recovery":
        engine = build_engine(os.environ["V2_DATABASE_URL"], pool_size=2, connect_timeout=5)
        try:
            result = enter_db_recovery_mode(engine, schema=args.schema)
        finally:
            engine.dispose()
        print(json.dumps(result, indent=2))
        return

    if args.command == "reconcile":
        new_epoch = UUID(args.new_epoch) if args.new_epoch else uuid4()
        volumes = parse_volume_mappings(args.volume)
        recovery_point = None
        if args.backup_manifest:
            raw_m = json.loads(Path(args.backup_manifest).read_text(encoding="utf-8"))
            recovery_point = {
                "backup_id": raw_m.get("backup_id"),
                "captured_at": raw_m.get("metadata", {}).get("captured_at"),
                "pg_lsn": raw_m.get("metadata", {}).get("pg_lsn"),
            }
        engine = build_engine(os.environ["V2_DATABASE_URL"], pool_size=2, connect_timeout=5)
        try:
            report = reconcile_restored_cluster(
                engine,
                new_epoch=new_epoch,
                volume_map=volumes,
                schema=args.schema,
                recovery_point=recovery_point,
            )
        finally:
            engine.dispose()
        if args.report_path:
            out = Path(args.report_path)
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_text(json.dumps(report, indent=2), encoding="utf-8")
        print(json.dumps(report, indent=2))
        return

    if args.command == "purge-quarantine":
        if not args.namespace_id or not args.active_epoch:
            parser.error("--namespace-id and --active-epoch are required")
        scope = Scope(args.namespace_id, args.active_epoch, args.node_id, args.incarnation)
        result = purge_quarantined_allocations(Path(args.volume), scope, args.allocation)
        print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
