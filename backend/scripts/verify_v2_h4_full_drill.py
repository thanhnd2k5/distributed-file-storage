"""Gate B/H01-C full operational drill on live dfs-v2-ha:
1. Run v2_backup.py (--skip-pg-dump) + pg_basebackup from active Patroni leader; capture T1.
2. Mutate cluster AFTER T1: upload File C (orphan), delete File B, corrupt 1 replica of File E.
3. Isolate HA API/Internal/Transfer/Worker/Storage containers so storage volumes are offline.
4. Restore PostgreSQL to T1 via WAL archive PITR in an ephemeral container.
5. Run v2_cluster_recovery.py (enter-recovery -> reconcile --new-epoch) on the PITR DB + live
   Storage volumes, producing recovery_report.json.
6. Launch recovered V2 runtime services (api, internal, transfer, worker, 3x storage) under
   new_epoch against the restored DB + reconciled volumes; verify File A bytes, File E auto-repair
   back to RF=2, File C absence from catalog, and explicit v2_cluster_recovery.py purge-quarantine.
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
HA_NETWORK = f"{PROJECT}_v2-ha-net"
PATRONI_SERVICES = ("patroni-1", "patroni-2", "patroni-3")
WAL_ARCHIVE_VOLUME = f"{PROJECT}_v2-ha-wal-archive"
NODE_VOLUMES = (
    f"{PROJECT}_v2-ha-node-1-data",
    f"{PROJECT}_v2-ha-node-2-data",
    f"{PROJECT}_v2-ha-node-3-data",
)
DRILL_NETWORK = "dfs-v2-ha-drill-net"
DRILL_PG_CONTAINER = "dfs-v2-ha-drill-pg"
DRILL_PG_VOLUME = "dfs-v2-ha-drill-pg-data"
DRILL_BUNDLE_VOLUME = "dfs-v2-ha-drill-bundle"
DRILL_RUNTIME_CONTAINERS = (
    "dfs-v2-ha-drill-storage-1",
    "dfs-v2-ha-drill-storage-2",
    "dfs-v2-ha-drill-storage-3",
    "dfs-v2-ha-drill-api",
    "dfs-v2-ha-drill-internal",
    "dfs-v2-ha-drill-transfer",
    "dfs-v2-ha-drill-worker",
)
NAMESPACE_ID = "44444444-4444-4444-8444-444444444444"
OLD_EPOCH = "55555555-5555-4555-8555-555555555555"
INC_1 = "66666666-6666-4666-8666-666666666601"
INC_2 = "66666666-6666-4666-8666-666666666602"
INC_3 = "66666666-6666-4666-8666-666666666603"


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
        ctr = f"{PROJECT}-{svc}-1"
        res = run_cmd(
            ["docker", "exec", ctr, "curl", "-sf", "http://127.0.0.1:8008/primary"],
            check=False,
            timeout=10,
        )
        if res.returncode == 0:
            return svc
    raise RuntimeError("Could not determine active Patroni leader")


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
            headers={"Content-Type": "application/octet-stream", "X-Part-SHA256": digest},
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
            time.sleep(0.25)
    raise RuntimeError(f"Upload {name} did not reach COMPLETED")


def _wait_container_healthy(name: str, timeout: float = 45.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        proc = run_cmd(["docker", "inspect", "-f", "{{.State.Health.Status}}", name], check=False)
        if proc.returncode == 0 and proc.stdout.strip() == "healthy":
            return
        time.sleep(0.5)
    logs = run_cmd(["docker", "logs", "--tail", "30", name], check=False)
    raise RuntimeError(f"Container {name} did not become healthy:\n{logs.stdout}\n{logs.stderr}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", default="http://127.0.0.1:18090")
    parser.add_argument("--compose-file", default="deploy/compose.v2-ha.yml")
    parser.add_argument("--env-file", default="deploy/.env.v2-ha.example")
    parser.add_argument("--report-path", default="backend/.runtime/v2-h4/full_drill_report.json")
    args = parser.parse_args()

    base_url = args.base_url.rstrip("/")
    leader = find_leader()
    leader_ctr = f"{PROJECT}-{leader}-1"
    new_epoch = str(uuid4())
    repl_pw = os.environ.get("PATRONI_REPL_PASSWORD", "patroni_repl_local_only")
    db_pw = os.environ.get("V2_POSTGRES_PASSWORD", "dfs_v2_ha_local_only")
    drill_db_url = f"postgresql+psycopg://dfs_v2:{db_pw}@{DRILL_PG_CONTAINER}:5432/dfs_v2"
    ha_db_url = f"postgresql+psycopg://dfs_v2:{db_pw}@{leader}:5432/dfs_v2"

    report: dict = {"leader_before": leader, "old_epoch": OLD_EPOCH, "new_epoch": new_epoch}

    data_a = b"drill-file-A-survives-" * 2048
    data_b = b"drill-file-B-deleted-after-t1-" * 2048
    data_e = b"drill-file-E-corrupt-one-replica-" * 2048
    data_c = b"drill-file-C-post-t1-orphan-" * 2048

    try:
        # Reset any leftover drill artifacts before starting.
        for ctr in (*DRILL_RUNTIME_CONTAINERS, DRILL_PG_CONTAINER):
            run_cmd(["docker", "rm", "-f", ctr], check=False)
        for vol in (DRILL_PG_VOLUME, DRILL_BUNDLE_VOLUME):
            run_cmd(["docker", "volume", "rm", "-f", vol], check=False)
        run_cmd(["docker", "network", "rm", DRILL_NETWORK], check=False)

        # 1. Seed pre-T1 files (A survives, B deleted post-T1, E corrupted post-T1).
        file_a = upload_file(base_url, "drill-file-a.bin", data_a)
        file_b = upload_file(base_url, "drill-file-b.bin", data_b)
        file_e = upload_file(base_url, "drill-file-e.bin", data_e)

        # Find one STORED allocation of File E directly from leader DB so we can corrupt it later.
        e_row = run_cmd(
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
                "SELECT a.allocation_id || '|' || a.node_id "
                "FROM allocations a "
                "JOIN manifest_parts mp ON mp.chunk_id = a.chunk_id "
                "JOIN files f ON f.version_id = mp.version_id "
                f"WHERE f.file_id = '{file_e['file_id']}' AND a.state = 'STORED' "
                "ORDER BY a.allocation_id LIMIT 1",
            ]
        ).stdout.strip()
        e_alloc_id, e_node_id = e_row.split("|", 1)
        e_alloc = {"allocation_id": e_alloc_id, "node_id": e_node_id}

        # 2. Hot backup via v2_backup.py (--skip-pg-dump) + physical pg_basebackup, then record T1.
        backup_proc = run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--network",
                HA_NETWORK,
                "-v",
                f"{DRILL_BUNDLE_VOLUME}:/bundle",
                "-v",
                f"{NODE_VOLUMES[0]}:/vols/node-1:ro",
                "-v",
                f"{NODE_VOLUMES[1]}:/vols/node-2:ro",
                "-v",
                f"{NODE_VOLUMES[2]}:/vols/node-3:ro",
                "-e",
                f"V2_DATABASE_URL={ha_db_url}",
                "dfs-v2-python:runtime",
                "python",
                "scripts/v2_backup.py",
                "--output-dir",
                "/bundle",
                "--skip-pg-dump",
                "--volume",
                "node-1=/vols/node-1",
                "--volume",
                "node-2=/vols/node-2",
                "--volume",
                "node-3=/vols/node-3",
            ]
        )
        backup_manifest = json.loads(backup_proc.stdout)
        manifest_container_path = f"{backup_manifest['bundle_dir']}/backup_manifest.json"
        report["backup_id"] = backup_manifest["backup_id"]

        run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--network",
                HA_NETWORK,
                "-v",
                f"{DRILL_PG_VOLUME}:/restore",
                "-e",
                f"PGPASSWORD={repl_pw}",
                "postgres:16",
                "bash",
                "-c",
                f"pg_basebackup -h {leader} -p 5432 -U replicator -D /restore/data -Fp -Xs -c fast "
                "&& chown -R postgres:postgres /restore/data && chmod 0700 /restore/data",
            ]
        )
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

        # 3. Post-T1 mutations on live cluster: File C uploaded, File B deleted, File E 1x corrupt.
        file_c = upload_file(base_url, "drill-file-c-orphan.bin", data_c)
        with httpx.Client(base_url=base_url, timeout=20.0, trust_env=False) as client:
            client.delete(f"/api/v2/files/{file_b['file_id']}").raise_for_status()
            deadline = time.monotonic() + 30.0
            while time.monotonic() < deadline:
                files = client.get("/api/v2/files").json()["items"]
                if not any(f["file_id"] == file_b["file_id"] for f in files):
                    break
                time.sleep(0.3)

        victim_vol_idx = int(e_alloc["node_id"].split("-")[1]) - 1
        run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{NODE_VOLUMES[victim_vol_idx]}:/vol",
                "dfs-v2-python:runtime",
                "python",
                "-c",
                f"from pathlib import Path; "
                f"p = Path('/vol/chunks/{e_alloc['allocation_id']}'); "
                f"p.write_bytes(b'\\x00' * p.stat().st_size)",
            ]
        )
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

        # 4. Stop HA serving & storage processes so storage ledgers are strictly offline.
        run_cmd(
            [
                "docker",
                "compose",
                "--env-file",
                args.env_file,
                "-f",
                args.compose_file,
                "stop",
                "ingress-1",
                "ingress-2",
                "api-1",
                "api-2",
                "internal-1",
                "internal-2",
                "transfer-1",
                "transfer-2",
                "worker-1",
                "worker-2",
                "storage-node-1",
                "storage-node-2",
                "storage-node-3",
            ]
        )

        # 5. Start PITR DB on isolated drill network and restore to T1.
        run_cmd(["docker", "network", "create", DRILL_NETWORK])
        run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "-v",
                f"{DRILL_PG_VOLUME}:/restore",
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
                DRILL_PG_CONTAINER,
                "--network",
                DRILL_NETWORK,
                "--entrypoint",
                "postgres",
                "-v",
                f"{DRILL_PG_VOLUME}:/restore",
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
        deadline = time.monotonic() + 60.0
        while time.monotonic() < deadline:
            chk = run_cmd(
                [
                    "docker",
                    "exec",
                    DRILL_PG_CONTAINER,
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
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("PITR DB did not promote in time")

        # 6. Execute v2_cluster_recovery.py enter-recovery & reconcile CLI against PITR DB + vols.
        enter_out = run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--network",
                DRILL_NETWORK,
                "-e",
                f"V2_DATABASE_URL={drill_db_url}",
                "dfs-v2-python:runtime",
                "python",
                "scripts/v2_cluster_recovery.py",
                "enter-recovery",
            ]
        )
        assert json.loads(enter_out.stdout)["mode"] == "RECOVERING"

        reconcile_out = run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--network",
                DRILL_NETWORK,
                "-e",
                f"V2_DATABASE_URL={drill_db_url}",
                "-v",
                f"{DRILL_BUNDLE_VOLUME}:/bundle",
                "-v",
                f"{NODE_VOLUMES[0]}:/vols/node-1",
                "-v",
                f"{NODE_VOLUMES[1]}:/vols/node-2",
                "-v",
                f"{NODE_VOLUMES[2]}:/vols/node-3",
                "dfs-v2-python:runtime",
                "python",
                "scripts/v2_cluster_recovery.py",
                "reconcile",
                "--new-epoch",
                new_epoch,
                "--backup-manifest",
                manifest_container_path,
                "--report-path",
                "/bundle/recovery_report.json",
                "--volume",
                "node-1=/vols/node-1",
                "--volume",
                "node-2=/vols/node-2",
                "--volume",
                "node-3=/vols/node-3",
            ]
        )
        rec_report = json.loads(reconcile_out.stdout)
        report["reconcile"] = {
            "old_epoch": rec_report["old_epoch"],
            "new_epoch": rec_report["new_epoch"],
            "reconciled_nodes": rec_report["reconciled_nodes"],
            "quarantined_bytes": rec_report["quarantined_bytes"],
            "quarantined_bytes_by_node": rec_report["quarantined_bytes_by_node"],
            "intact_count": len(rec_report["available_files_intact"]),
            "degraded_count": len(rec_report["available_files_degraded"]),
            "lost_count": len(rec_report["available_files_lost"]),
        }
        intact_ids = {x["file_id"] for x in rec_report["available_files_intact"]}
        degraded_ids = {x["file_id"] for x in rec_report["available_files_degraded"]}
        assert file_a["file_id"] in intact_ids
        assert file_e["file_id"] in degraded_ids
        assert rec_report["quarantined_bytes"] >= len(data_c) * 2
        assert len(rec_report["quarantined_bytes_by_node"]) >= 2

        # 7. Launch recovered runtime services at new_epoch on drill network and verify.
        node_specs = (
            ("dfs-v2-ha-drill-storage-1", "node-1", INC_1, "domain-a", 50061, NODE_VOLUMES[0]),
            ("dfs-v2-ha-drill-storage-2", "node-2", INC_2, "domain-b", 50062, NODE_VOLUMES[1]),
            ("dfs-v2-ha-drill-storage-3", "node-3", INC_3, "domain-c", 50063, NODE_VOLUMES[2]),
        )
        for cname, nid, inc, dom, port, vol in node_specs:
            run_cmd(
                [
                    "docker",
                    "run",
                    "-d",
                    "--name",
                    cname,
                    "--network",
                    DRILL_NETWORK,
                    "-v",
                    f"{vol}:/data/v2",
                    "-e",
                    f"V2_NAMESPACE_ID={NAMESPACE_ID}",
                    "-e",
                    f"V2_RECOVERY_EPOCH={new_epoch}",
                    "-e",
                    f"NODE_ID={nid}",
                    "-e",
                    f"V2_NODE_INCARNATION={inc}",
                    "-e",
                    f"FAILURE_DOMAIN={dom}",
                    "-e",
                    "V2_DATA_DIR=/data/v2",
                    "-e",
                    f"V2_GRPC_BIND=0.0.0.0:{port}",
                    "-e",
                    f"V2_GRPC_PORT={port}",
                    "--health-cmd",
                    "python scripts/check_v2_storage.py",
                    "--health-interval",
                    "2s",
                    "--health-timeout",
                    "3s",
                    "--health-retries",
                    "15",
                    "dfs-v2-python:runtime",
                    "python",
                    "-m",
                    "storage.v2.server",
                ]
            )
            _wait_container_healthy(cname)

        # Point storage_nodes in PITR DB to the drill storage hostnames before starting runtime.
        for nid, cname in (
            ("node-1", "dfs-v2-ha-drill-storage-1"),
            ("node-2", "dfs-v2-ha-drill-storage-2"),
            ("node-3", "dfs-v2-ha-drill-storage-3"),
        ):
            run_cmd(
                [
                    "docker",
                    "exec",
                    DRILL_PG_CONTAINER,
                    "psql",
                    "-U",
                    "postgres",
                    "-d",
                    "dfs_v2",
                    "-Atc",
                    f"UPDATE storage_nodes SET host='{cname}' WHERE node_id='{nid}'",
                ]
            )

        common_env = [
            "-e",
            f"V2_DATABASE_URL={drill_db_url}",
            "-e",
            f"V2_NAMESPACE_ID={NAMESPACE_ID}",
            "-e",
            f"V2_RECOVERY_EPOCH={new_epoch}",
            "-e",
            "V2_PORT=8080",
            "--health-cmd",
            'python -c "import urllib.request; '
            "urllib.request.urlopen('http://127.0.0.1:8080/health/ready', timeout=2)\"",
            "--health-interval",
            "2s",
            "--health-timeout",
            "3s",
            "--health-retries",
            "15",
        ]
        for cname, role in (
            ("dfs-v2-ha-drill-api", "api"),
            ("dfs-v2-ha-drill-internal", "internal"),
            ("dfs-v2-ha-drill-worker", "worker"),
        ):
            run_cmd(
                [
                    "docker",
                    "run",
                    "-d",
                    "--name",
                    cname,
                    "--network",
                    DRILL_NETWORK,
                    *common_env,
                    "-e",
                    f"V2_SERVICE_ROLE={role}",
                    "dfs-v2-python:runtime",
                    "python",
                    "-m",
                    "metadata.v2.runtime",
                ]
            )
            _wait_container_healthy(cname)
        run_cmd(
            [
                "docker",
                "run",
                "-d",
                "--name",
                "dfs-v2-ha-drill-transfer",
                "--network",
                DRILL_NETWORK,
                *common_env,
                "-e",
                "V2_SERVICE_ROLE=transfer",
                "-e",
                "V2_API_URL=http://dfs-v2-ha-drill-api:8080",
                "-e",
                "V2_INTERNAL_URL=http://dfs-v2-ha-drill-internal:8080",
                "dfs-v2-python:runtime",
                "python",
                "-m",
                "metadata.v2.runtime",
            ]
        )
        _wait_container_healthy("dfs-v2-ha-drill-transfer")

        verify_py = f"""
import hashlib, json, time, urllib.request
api = 'http://dfs-v2-ha-drill-api:8080'
tr = 'http://dfs-v2-ha-drill-transfer:8080'
def get_json(u):
    with urllib.request.urlopen(u, timeout=10.0) as r:
        return json.loads(r.read().decode())
def get_bytes(u):
    with urllib.request.urlopen(u, timeout=30.0) as r:
        assert r.status == 200
        return r.read()
cl = get_json(api + '/api/v2/cluster')
assert cl['cluster_mode'] == 'ACTIVE'
files = {{x['file_id'] for x in get_json(api + '/api/v2/files')['items']}}
assert '{file_a["file_id"]}' in files
assert '{file_c["file_id"]}' not in files
dl_a = get_bytes(tr + '/api/v2/files/{file_a["file_id"]}/download')
assert hashlib.sha256(dl_a).hexdigest() == '{file_a["sha256"]}'
deadline = time.monotonic() + 45.0
repaired = False
while time.monotonic() < deadline:
    chunks = get_json(api + '/api/v2/files/{file_e["file_id"]}/chunks')
    dests = chunks['items'][0]['replicas']
    healthy = [d for d in dests if d.get('replica_health') == 'VERIFIED']
    if len(healthy) >= 2 and len({{d['node_id'] for d in healthy}}) >= 2:
        repaired = True
        break
    time.sleep(0.5)
assert repaired, 'File E was not auto-repaired under new_epoch'
dl_e = get_bytes(tr + '/api/v2/files/{file_e["file_id"]}/download')
assert hashlib.sha256(dl_e).hexdigest() == '{file_e["sha256"]}'
print(json.dumps({{'verified_a': True, 'repaired_e': True, 'orphan_c_absent': True}}))
"""
        ver = run_cmd(
            [
                "docker",
                "run",
                "--rm",
                "--network",
                DRILL_NETWORK,
                "dfs-v2-python:runtime",
                "python",
                "-c",
                verify_py,
            ]
        )
        report["post_recovery_serving"] = json.loads(ver.stdout)

        # 8. Stop one drill storage node holding File C and test explicit purge-quarantine CLI.
        if rec_report["quarantined_allocations"]:
            q0 = rec_report["quarantined_allocations"][0]
            q_nid = q0["node_id"]
            q_idx = int(q_nid.split("-")[1]) - 1
            inc_map = {"node-1": INC_1, "node-2": INC_2, "node-3": INC_3}
            run_cmd(["docker", "rm", "-f", f"dfs-v2-ha-drill-storage-{q_idx + 1}"])
            purge_out = run_cmd(
                [
                    "docker",
                    "run",
                    "--rm",
                    "-v",
                    f"{NODE_VOLUMES[q_idx]}:/vol",
                    "dfs-v2-python:runtime",
                    "python",
                    "scripts/v2_cluster_recovery.py",
                    "purge-quarantine",
                    "--volume",
                    "/vol",
                    "--node-id",
                    q_nid,
                    "--incarnation",
                    inc_map[q_nid],
                    "--namespace-id",
                    NAMESPACE_ID,
                    "--active-epoch",
                    new_epoch,
                    "--allocation",
                    q0["allocation_id"],
                ]
            )
            report["purge_quarantine"] = json.loads(purge_out.stdout)
            assert report["purge_quarantine"]["reclaimed_bytes"] >= len(data_c)

        report["passed"] = True
    finally:
        for ctr in (*DRILL_RUNTIME_CONTAINERS, DRILL_PG_CONTAINER):
            run_cmd(["docker", "rm", "-f", ctr], check=False)
        for vol in (DRILL_PG_VOLUME, DRILL_BUNDLE_VOLUME):
            run_cmd(["docker", "volume", "rm", "-f", vol], check=False)
        run_cmd(["docker", "network", "rm", DRILL_NETWORK], check=False)
        out = Path(args.report_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
