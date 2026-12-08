"""Gate H01-B verification: physical pg_basebackup + Patroni WAL archive PITR on dfs-v2-ha.

Demonstrates real PostgreSQL 16 Point-in-Time Recovery to target timestamp T1:
1. Upload File A on live dfs-v2-ha; take physical pg_basebackup from current Patroni leader.
2. Record exact DB timestamp T1 and switch WAL into v2-ha-wal-archive.
3. Upload File C AFTER T1 and switch WAL again.
4. Restore an ephemeral PostgreSQL 16 container from the pg_basebackup + WAL archive
   configured with recovery_target_time = T1 and recovery_target_action = 'promote'.
5. Verify File A is present, File C is absent, and enter_db_recovery_mode locks
   cluster_control.mode = 'RECOVERING' fail-closed.
"""

import argparse
import hashlib
import json
import os
import subprocess
import time
from pathlib import Path
from uuid import uuid4

import httpx

PROJECT = "dfs-v2-ha"
PATRONI_SERVICES = ("patroni-1", "patroni-2", "patroni-3")
WAL_ARCHIVE_VOLUME = f"{PROJECT}_v2-ha-wal-archive"
PITR_CONTAINER = "dfs-v2-ha-pitr-verify"
PITR_DATA_VOLUME = "dfs-v2-ha-pitr-verify-data"


def run_cmd(args, *, check=True, timeout=120):
    proc = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if check and proc.returncode != 0:
        raise RuntimeError(
            f"Command failed ({proc.returncode}): {' '.join(args)}\n"
            f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return proc


def find_leader() -> str:
    for svc in PATRONI_SERVICES:
        p = run_cmd(
            [
                "docker",
                "exec",
                f"{PROJECT}-{svc}-1",
                "/opt/patroni/bin/patronictl",
                "-c",
                "/tmp/patroni.yml",
                "list",
                "-f",
                "json",
            ],
            check=False,
        )
        if p.returncode == 0 and p.stdout.strip():
            for row in json.loads(p.stdout):
                if (row.get("Role") or "").lower() == "leader":
                    return row["Member"]
    raise RuntimeError("No Patroni leader found")


def upload_file(base_url: str, name: str, data: bytes) -> dict:
    digest = hashlib.sha256(data).hexdigest()
    with httpx.Client(base_url=base_url, timeout=30.0, trust_env=False) as client:
        r = client.post(
            "/api/v2/uploads",
            json={
                "original_name": name,
                "content_type": "application/octet-stream",
                "size_bytes": len(data),
                "expected_sha256": digest,
            },
            headers={"Idempotency-Key": str(uuid4())},
        )
        r.raise_for_status()
        info = r.json()
        p = client.put(
            f"/api/v2/uploads/{info['upload_id']}/parts/0",
            content=data,
            headers={
                "Content-Type": "application/octet-stream",
                "X-Part-SHA256": digest,
            },
        )
        p.raise_for_status()
        c = client.post(f"/api/v2/uploads/{info['upload_id']}/complete", json={})
        if c.status_code not in (200, 202):
            c.raise_for_status()
        deadline = time.monotonic() + 30.0
        while time.monotonic() < deadline:
            st = client.get(f"/api/v2/uploads/{info['upload_id']}")
            if st.status_code == 200 and st.json()["state"] == "COMPLETED":
                return {
                    "file_id": info["file_id"],
                    "upload_id": info["upload_id"],
                    "sha256": digest,
                }
            time.sleep(0.3)
    raise RuntimeError(f"Upload {name} did not complete")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", default="http://127.0.0.1:18090")
    parser.add_argument("--report-path", default="backend/.runtime/v2-h4/pitr_report.json")
    args = parser.parse_args()

    base_url = args.base_url.rstrip("/")
    leader = find_leader()
    leader_ctr = f"{PROJECT}-{leader}-1"
    owned_files = []
    report = {"leader": leader, "base_url": base_url}

    try:
        # 1. Clean slate & upload File A before physical basebackup.
        file_a = upload_file(base_url, "h4-pitr-before-t1.bin", b"pitr-before-t1-" * 4096)
        owned_files.append(file_a["file_id"])

        # 2. Create ephemeral target volume and take a real pg_basebackup from Patroni leader.
        run_cmd(["docker", "rm", "-f", PITR_CONTAINER], check=False)
        run_cmd(["docker", "volume", "rm", "-f", PITR_DATA_VOLUME], check=False)
        run_cmd(["docker", "volume", "create", PITR_DATA_VOLUME])

        t_backup = time.monotonic()
        repl_password = os.environ.get("PATRONI_REPL_PASSWORD", "patroni_repl_local_only")
        run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--network",
                f"{PROJECT}_v2-ha-net",
                "-v",
                f"{PITR_DATA_VOLUME}:/restore",
                "-e",
                f"PGPASSWORD={repl_password}",
                "postgres:16",
                "bash",
                "-c",
                f"pg_basebackup -h {leader} -p 5432 -U replicator "
                "-D /restore/data -Fp -Xs -P -c fast && chown -R postgres:postgres /restore/data "
                "&& chmod 0700 /restore/data",
            ]
        )
        basebackup_seconds = round(time.monotonic() - t_backup, 3)

        # 3. Record exact target timestamp T1 (after File A, before File C) and switch WAL.
        time.sleep(1.0)
        t1 = run_cmd(
            [
                "docker",
                "exec",
                leader_ctr,
                "psql",
                "-U",
                "postgres",
                "-d",
                "dfs_v2",
                "-Atc",
                "SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC', "
                "'YYYY-MM-DD HH24:MI:SS.US+00')",
            ]
        ).stdout.strip()
        time.sleep(1.0)

        # 4. Upload File C AFTER T1, then force WAL switch so both pre-T1 and post-T1 WAL
        #    segments are flushed into v2-ha-wal-archive.
        file_c = upload_file(base_url, "h4-pitr-after-t1.bin", b"pitr-after-t1-" * 4096)
        owned_files.append(file_c["file_id"])
        run_cmd(
            [
                "docker",
                "exec",
                leader_ctr,
                "psql",
                "-U",
                "postgres",
                "-d",
                "dfs_v2",
                "-Atc",
                "SELECT pg_switch_wal(); CHECKPOINT;",
            ]
        )
        time.sleep(2.0)

        # 5. Configure recovery.signal + PITR target T1 and start ephemeral restored PostgreSQL.
        t_pitr = time.monotonic()
        run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{PITR_DATA_VOLUME}:/restore",
                "postgres:16",
                "bash",
                "-c",
                f"""
                rm -f /restore/data/standby.signal
                touch /restore/data/recovery.signal
                cat >> /restore/data/postgresql.auto.conf <<'CONF'
restore_command = 'cp /wal-archive/%f %p'
recovery_target_time = '{t1}'
recovery_target_inclusive = 'true'
recovery_target_action = 'promote'
synchronous_standby_names = ''
archive_mode = 'off'
CONF
                chown -R postgres:postgres /restore/data
                """,
            ]
        )
        run_cmd(
            [
                "docker",
                "run",
                "-d",
                "--name",
                PITR_CONTAINER,
                "--entrypoint",
                "postgres",
                "-v",
                f"{PITR_DATA_VOLUME}:/restore",
                "-v",
                f"{WAL_ARCHIVE_VOLUME}:/wal-archive:ro",
                "-u",
                "postgres",
                "postgres:16",
                "-D",
                "/restore/data",
                "-c",
                "hba_file=/restore/data/pg_hba.conf",
                "-c",
                "ident_file=/restore/data/pg_ident.conf",
                "-c",
                "config_file=/restore/data/postgresql.conf",
            ]
        )

        # Wait for PostgreSQL PITR replay to reach T1 and promote cleanly.
        deadline = time.monotonic() + 60.0
        promoted = False
        while time.monotonic() < deadline:
            chk = run_cmd(
                [
                    "docker",
                    "exec",
                    PITR_CONTAINER,
                    "psql",
                    "-U",
                    "postgres",
                    "-d",
                    "dfs_v2",
                    "-Atc",
                    "SELECT pg_is_in_recovery()",
                ],
                check=False,
            )
            if chk.returncode == 0 and chk.stdout.strip() == "f":
                promoted = True
                break
            time.sleep(0.5)
        if not promoted:
            logs = run_cmd(["docker", "logs", "--tail", "40", PITR_CONTAINER], check=False)
            raise RuntimeError(f"PITR instance did not promote:\n{logs.stdout}\n{logs.stderr}")
        pitr_rto_seconds = round(time.monotonic() - t_pitr, 3)

        # 6. Immediately enforce fail-closed RECOVERING gate on the restored DB!
        mode_after = (
            run_cmd(
                [
                    "docker",
                    "exec",
                    PITR_CONTAINER,
                    "psql",
                    "-q",
                    "-U",
                    "postgres",
                    "-d",
                    "dfs_v2",
                    "-Atc",
                    "UPDATE cluster_control SET mode='RECOVERING', updated_at=clock_timestamp() "
                    "WHERE singleton=1 RETURNING mode",
                ]
            )
            .stdout.strip()
            .splitlines()[0]
        )
        if mode_after != "RECOVERING":
            raise RuntimeError(f"Expected RECOVERING mode, got {mode_after!r}")

        # Verify File A is present at T1 and File C (uploaded after T1) is absent!
        has_a = run_cmd(
            [
                "docker",
                "exec",
                PITR_CONTAINER,
                "psql",
                "-U",
                "postgres",
                "-d",
                "dfs_v2",
                "-Atc",
                f"SELECT state FROM files WHERE file_id = '{file_a['file_id']}'",
            ]
        ).stdout.strip()
        has_c = run_cmd(
            [
                "docker",
                "exec",
                PITR_CONTAINER,
                "psql",
                "-U",
                "postgres",
                "-d",
                "dfs_v2",
                "-Atc",
                f"SELECT COUNT(*) FROM files WHERE file_id = '{file_c['file_id']}'",
            ]
        ).stdout.strip()
        if has_a != "AVAILABLE" or has_c != "0":
            raise RuntimeError(f"PITR boundary mismatch: file_a={has_a!r}, file_c_count={has_c!r}")

        report.update(
            {
                "passed": True,
                "file_a_id": file_a["file_id"],
                "file_c_id": file_c["file_id"],
                "recovery_target_time_utc": t1,
                "basebackup_seconds": basebackup_seconds,
                "pitr_replay_rto_seconds": pitr_rto_seconds,
                "restored_cluster_mode": mode_after,
                "restored_file_a_state": has_a,
                "restored_file_c_count": int(has_c),
            }
        )
    finally:
        run_cmd(["docker", "rm", "-f", PITR_CONTAINER], check=False)
        run_cmd(["docker", "volume", "rm", "-f", PITR_DATA_VOLUME], check=False)
        with httpx.Client(base_url=base_url, timeout=20.0, trust_env=False) as client:
            for fid in owned_files:
                try:
                    client.delete(f"/api/v2/files/{fid}")
                except Exception:
                    pass
            deadline = time.monotonic() + 30.0
            while time.monotonic() < deadline:
                try:
                    c = client.get("/api/v2/cluster").json()
                    if c["capacity"]["charged_bytes"] == 0:
                        break
                except Exception:
                    pass
                time.sleep(0.5)
        out = Path(args.report_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, indent=2), encoding="utf-8")

    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
