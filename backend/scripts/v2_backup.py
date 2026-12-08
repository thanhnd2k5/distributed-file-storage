"""Consistent V2 cluster backup CLI (PostgreSQL metadata + SQLite Online Backup + chunks).

Supports creating a self-contained recovery-point bundle from:
- V2_DATABASE_URL (pg_dump custom format + metadata snapshot manifest)
- Local POSIX Storage volume directories via --volume node-1=/path/to/vol1
"""

import argparse
import json
import os
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from sqlalchemy.engine import URL, make_url

from metadata.v2.db import build_engine, parse_database_url
from metadata.v2.recovery import (
    _sha256_file,
    _validate_schema,
    backup_storage_volume,
    parse_volume_mappings,
    snapshot_cluster_metadata,
)


def _pg_dump_invocation(raw_url: str) -> tuple[str, dict[str, str]]:
    """Build a password-free pg_dump libpq URL plus subprocess env overrides."""
    normalized, host_args = parse_database_url(raw_url)
    parsed = make_url(normalized)
    env_overrides: dict[str, str] = {}
    if parsed.password is not None:
        env_overrides["PGPASSWORD"] = parsed.password
    pg_url = URL.create(
        drivername="postgresql",
        username=parsed.username,
        password=None,
        host=parsed.host,
        port=parsed.port,
        database=parsed.database,
        query=parsed.query,
    ).render_as_string(hide_password=False)
    if host_args:
        sep = "&" if "?" in pg_url else "?"
        pg_url += f"{sep}host={host_args['host']}&port={host_args['port']}"
    return pg_url, env_overrides


def main():
    parser = argparse.ArgumentParser(description="Create a consistent V2 cluster backup bundle.")
    parser.add_argument("--output-dir", required=True, help="Target directory for backup bundle")
    parser.add_argument(
        "--volume",
        action="append",
        default=[],
        help="Storage volume mapping NODE_ID=PATH (repeatable)",
    )
    parser.add_argument("--schema", default=os.environ.get("V2_DATABASE_SCHEMA", "public"))
    parser.add_argument("--skip-pg-dump", action="store_true", help="Skip pg_dump binary call")
    args = parser.parse_args()

    schema = _validate_schema(args.schema)
    url = os.environ["V2_DATABASE_URL"]
    volumes = parse_volume_mappings(args.volume)
    backup_id = datetime.now(timezone.utc).strftime("v2-backup-%Y%m%dT%H%M%SZ")
    bundle_dir = Path(args.output_dir).resolve() / backup_id
    bundle_dir.mkdir(parents=True, exist_ok=True)

    engine = build_engine(url, pool_size=2, connect_timeout=5)
    try:
        manifest = snapshot_cluster_metadata(engine, schema=schema)
    finally:
        engine.dispose()

    dump_path = bundle_dir / "metadata.pgdump"
    dump_size_bytes: int | None = None
    dump_sha256: str | None = None
    if not args.skip_pg_dump:
        pg_url, env_overrides = _pg_dump_invocation(url)
        dump_env = os.environ.copy()
        dump_env.update(env_overrides)
        proc = subprocess.run(
            [
                "pg_dump",
                "--format=custom",
                "--no-owner",
                "--no-privileges",
                f"--schema={schema}",
                f"--file={dump_path}",
                pg_url,
            ],
            env=dump_env,
            capture_output=True,
            text=True,
            timeout=120,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"pg_dump failed ({proc.returncode}): {proc.stderr}")
        dump_size_bytes, dump_sha256 = _sha256_file(dump_path)

    by_node: dict[str, list[dict]] = {}
    for alloc in manifest["referenced_allocations"]:
        by_node.setdefault(alloc["node_id"], []).append(alloc)

    storage_reports = {}
    for node_id, src_root in volumes.items():
        storage_reports[node_id] = backup_storage_volume(
            src_root, bundle_dir / "storage" / node_id, by_node.get(node_id, [])
        )

    bundle_manifest = {
        "backup_id": backup_id,
        "bundle_dir": str(bundle_dir),
        "pg_dump_file": str(dump_path) if not args.skip_pg_dump else None,
        "pg_dump_size_bytes": dump_size_bytes,
        "pg_dump_sha256": dump_sha256,
        "metadata": manifest,
        "storage": storage_reports,
    }
    manifest_file = bundle_dir / "backup_manifest.json"
    manifest_file.write_text(json.dumps(bundle_manifest, indent=2), encoding="utf-8")
    print(json.dumps(bundle_manifest, indent=2))


if __name__ == "__main__":
    main()
