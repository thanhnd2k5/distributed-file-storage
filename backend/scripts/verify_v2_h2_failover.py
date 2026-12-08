"""Gate H02 verification on live dfs-v2-ha stack.

Verifies:
- H02-A: Primary SIGKILL failover with RPO=0, measured RTO, and pg_rewind rejoin.
- H02-B: Strict synchronous durability when all standbys are down (no async fallback, 503).
- H02-C: Primary network partition fencing (zero split-brain dual writer) and clean rejoin.
"""

import argparse
import hashlib
import json
import subprocess
import time
from pathlib import Path
from uuid import uuid4

import httpx

COMPOSE_FILE = "deploy/compose.v2-ha.yml"
PROJECT = "dfs-v2-ha"
NETWORK = f"{PROJECT}_v2-ha-net"
PATRONI_SERVICES = ("patroni-1", "patroni-2", "patroni-3")


def run_cmd(args, *, check=True, timeout=60):
    proc = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if check and proc.returncode != 0:
        raise RuntimeError(
            f"Command failed ({proc.returncode}): {' '.join(args)}\n"
            f"STDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
        )
    return proc


def container_name(service: str) -> str:
    return f"{PROJECT}-{service}-1"


def http_req(method: str, url: str, *, payload=None, headers=None, timeout: float = 20.0):
    req_headers = dict(headers or {})
    content = None
    json_body = None
    if payload is not None:
        if isinstance(payload, (bytes, bytearray)):
            content = bytes(payload)
        else:
            json_body = payload
    with httpx.Client(timeout=timeout, trust_env=False) as client:
        resp = client.request(method, url, content=content, json=json_body, headers=req_headers)
        return resp.status_code, resp.content


def http_json(method: str, url: str, *, payload=None, headers=None, timeout: float = 20.0):
    status, raw = http_req(method, url, payload=payload, headers=headers, timeout=timeout)
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else None
    except ValueError:
        parsed = raw.decode("utf-8", errors="replace")
    return status, parsed


def patroni_members() -> list[dict]:
    last_err = None
    for svc in PATRONI_SERVICES:
        proc = run_cmd(
            [
                "docker",
                "exec",
                container_name(svc),
                "/opt/patroni/bin/patronictl",
                "-c",
                "/tmp/patroni.yml",
                "list",
                "-f",
                "json",
            ],
            check=False,
            timeout=15,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return json.loads(proc.stdout)
        last_err = proc.stderr
    raise RuntimeError(f"Unable to query patronictl from any node: {last_err}")


def find_roles(members: list[dict]) -> tuple[dict | None, list[dict], list[dict]]:
    leader = None
    syncs = []
    replicas = []
    for item in members:
        role = (item.get("Role") or "").lower()
        if role == "leader":
            leader = item
        elif role == "sync standby":
            syncs.append(item)
        else:
            replicas.append(item)
    return leader, syncs, replicas


def wait_cluster_healthy(expected_members: int = 3, timeout: float = 90.0) -> list[dict]:
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            members = patroni_members()
            last = members
            leader, syncs, _ = find_roles(members)
            running = [
                m for m in members if (m.get("State") or "").lower() in ("running", "streaming")
            ]
            timelines = {m.get("TL") for m in running if m.get("TL") is not None}
            lags_ok = all((m.get("Lag in MB") in (None, 0, "0")) for m in running)
            if (
                leader is not None
                and len(syncs) >= 1
                and len(running) == expected_members
                and len(timelines) == 1
                and lags_ok
            ):
                return members
        except Exception as exc:
            last = str(exc)
        time.sleep(1.0)
    raise RuntimeError(f"Patroni cluster did not converge within {timeout}s: {last}")


def upload_file(base_url: str, name: str, data: bytes, *, idempotency_key: str | None = None):
    digest = hashlib.sha256(data).hexdigest()
    key = idempotency_key or str(uuid4())
    status, created = http_json(
        "POST",
        f"{base_url}/api/v2/uploads",
        payload={
            "original_name": name,
            "content_type": "application/octet-stream",
            "size_bytes": len(data),
            "expected_sha256": digest,
        },
        headers={"Idempotency-Key": key},
    )
    if status not in (200, 201):
        raise RuntimeError(f"Create upload failed ({status}): {created}")
    upload_id = created["upload_id"]
    file_id = created["file_id"]

    status, part = http_json(
        "PUT",
        f"{base_url}/api/v2/uploads/{upload_id}/parts/0",
        payload=data,
        headers={
            "Content-Type": "application/octet-stream",
            "X-Part-SHA256": digest,
        },
        timeout=30.0,
    )
    if status != 200:
        raise RuntimeError(f"Part upload failed ({status}): {part}")

    status, comp = http_json("POST", f"{base_url}/api/v2/uploads/{upload_id}/complete", payload={})
    if status not in (200, 202):
        raise RuntimeError(f"Complete upload failed ({status}): {comp}")

    deadline = time.monotonic() + 30.0
    while time.monotonic() < deadline:
        st, info = http_json("GET", f"{base_url}/api/v2/uploads/{upload_id}")
        if st == 200 and info["state"] == "COMPLETED":
            return {"upload_id": upload_id, "file_id": file_id, "sha256": digest, "key": key}
        time.sleep(0.3)
    raise RuntimeError(f"Upload {upload_id} did not reach COMPLETED")


def verify_download(base_url: str, file_id: str, expected_sha256: str) -> None:
    status, raw = http_req("GET", f"{base_url}/api/v2/files/{file_id}/download", timeout=30.0)
    if status != 200:
        raise RuntimeError(f"Download {file_id} failed with HTTP {status}")
    actual = hashlib.sha256(raw).hexdigest()
    if actual != expected_sha256:
        raise RuntimeError(f"SHA-256 mismatch for {file_id}: {actual} != {expected_sha256}")


def delete_and_wait_clean(base_url: str, file_ids: list[str], timeout: float = 45.0) -> int:
    for fid in file_ids:
        st, body = http_json("DELETE", f"{base_url}/api/v2/files/{fid}")
        if st not in (200, 202, 404):
            raise RuntimeError(f"DELETE {fid} failed ({st}): {body}")
    deadline = time.monotonic() + timeout
    last_charged = -1
    while time.monotonic() < deadline:
        st, summary = http_json("GET", f"{base_url}/api/v2/cluster")
        if st == 200:
            last_charged = summary["capacity"]["charged_bytes"]
            if last_charged == 0 and summary["files"]["available"] == 0:
                return 0
        time.sleep(0.5)
    return last_charged


def psql_exec(service: str, sql: str, *, db: str = "dfs_v2", user: str = "postgres", check=True):
    return run_cmd(
        [
            "docker",
            "exec",
            container_name(service),
            "psql",
            "-U",
            user,
            "-d",
            db,
            "-Atc",
            sql,
        ],
        check=check,
        timeout=15,
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", default="http://127.0.0.1:18090")
    parser.add_argument("--report-path", default="backend/.runtime/v2-h2/report.json")
    args = parser.parse_args()

    base_url = args.base_url.rstrip("/")
    report = {"base_url": base_url, "scenarios": {}}
    owned_files: list[str] = []

    try:
        # Wait for cluster healthy, clean any leftover h2-* files from prior aborted runs.
        initial = wait_cluster_healthy(3)
        st_list, listed = http_json("GET", f"{base_url}/api/v2/files?limit=100")
        if st_list == 200 and listed and listed.get("items"):
            leftover = [
                item["file_id"]
                for item in listed["items"]
                if item.get("original_name", "").startswith("h2-")
            ]
            if leftover:
                delete_and_wait_clean(base_url, leftover)
        leader_init, syncs_init, _ = find_roles(initial)
        report["initial_cluster"] = initial

        # ------------------------------------------------------------------
        # H02-A: Primary SIGKILL failover — RPO=0, RTO measurement, pg_rewind
        # ------------------------------------------------------------------
        pre_files = []
        for idx in range(3):
            payload = f"h2-pre-failover-{idx}-".encode() + (bytes([65 + idx]) * 262144)
            rec = upload_file(base_url, f"h2-pre-{idx}.bin", payload)
            verify_download(base_url, rec["file_id"], rec["sha256"])
            pre_files.append(rec)
            owned_files.append(rec["file_id"])

        old_leader = leader_init["Member"]
        old_tl = leader_init["TL"]
        old_ctr = container_name(old_leader)

        # Disable auto-restart briefly so SIGKILL simulates a true primary host crash.
        run_cmd(["docker", "update", "--restart=no", old_ctr])
        t_kill = time.monotonic()
        run_cmd(["docker", "kill", "--signal=SIGKILL", old_ctr])

        probe_key = str(uuid4())
        post_payload = b"h2-post-failover-" + (b"Z" * 131072)
        post_sha = hashlib.sha256(post_payload).hexdigest()
        rto_failover = None
        new_leader = None
        new_tl = None
        create_attempts = []
        deadline = time.monotonic() + 60.0
        while time.monotonic() < deadline:
            try:
                st, body = http_json(
                    "POST",
                    f"{base_url}/api/v2/uploads",
                    payload={
                        "original_name": "h2-post-failover.bin",
                        "content_type": "application/octet-stream",
                        "size_bytes": len(post_payload),
                        "expected_sha256": post_sha,
                    },
                    headers={"Idempotency-Key": probe_key},
                    timeout=5.0,
                )
                create_attempts.append(st)
                if st in (200, 201):
                    rto_failover = round(time.monotonic() - t_kill, 3)
                    members_after = patroni_members()
                    ld, _, _ = find_roles(members_after)
                    new_leader = ld["Member"] if ld else None
                    new_tl = ld["TL"] if ld else None
                    break
            except Exception as exc:
                create_attempts.append(type(exc).__name__)
            time.sleep(0.5)

        if rto_failover is None or new_leader in (None, old_leader):
            raise RuntimeError(
                f"Failover did not elect a new leader (old={old_leader}, new={new_leader}, "
                f"attempts={create_attempts})"
            )

        # Complete the post-failover upload using the same Idempotency-Key (verify replay safety).
        post_rec = upload_file(
            base_url, "h2-post-failover.bin", post_payload, idempotency_key=probe_key
        )
        owned_files.append(post_rec["file_id"])
        verify_download(base_url, post_rec["file_id"], post_rec["sha256"])

        # RPO=0 check: all 3 pre-crash acknowledged files still readable & bit-exact.
        for rec in pre_files:
            verify_download(base_url, rec["file_id"], rec["sha256"])

        # Rejoin old primary via pg_rewind.
        run_cmd(["docker", "update", "--restart=unless-stopped", old_ctr])
        run_cmd(["docker", "start", old_ctr])
        after_rewind = wait_cluster_healthy(3, timeout=90.0)
        old_after = next(m for m in after_rewind if m["Member"] == old_leader)
        if (old_after.get("Role") or "").lower() == "leader":
            raise RuntimeError(
                "Old primary unexpectedly took leader immediately instead of standby"
            )

        report["scenarios"]["H02_A_primary_sigkill_failover"] = {
            "passed": True,
            "old_leader": old_leader,
            "new_leader": new_leader,
            "old_timeline": old_tl,
            "new_timeline": new_tl,
            "rpo_lost_files": 0,
            "rto_seconds": rto_failover,
            "probe_statuses_during_failover": create_attempts,
            "old_leader_rejoined_role": old_after.get("Role"),
            "old_leader_rejoined_state": old_after.get("State"),
            "old_leader_rejoined_tl": old_after.get("TL"),
        }

        # ------------------------------------------------------------------
        # H02-B: Missing sync standby — strict mode refuses async fallback
        # ------------------------------------------------------------------
        members_b = patroni_members()
        leader_b, _, _ = find_roles(members_b)
        leader_b_name = leader_b["Member"]
        standbys_b = [m["Member"] for m in members_b if m["Member"] != leader_b_name]

        for sb in standbys_b:
            run_cmd(["docker", "stop", container_name(sb)])

        try:
            # Wait for walsenders to drop and verify synchronous_standby_names stays non-empty.
            # Under Patroni synchronous_mode_strict=true, Patroni retains either '*' or the last
            # sync standby name (never clearing synchronous_standby_names to '' async mode).
            sync_names = ""
            sync_count = -1
            deadline = time.monotonic() + 30.0
            while time.monotonic() < deadline:
                sync_count = int(
                    psql_exec(
                        leader_b_name,
                        "SELECT COUNT(*) FROM pg_stat_replication "
                        "WHERE state='streaming' AND sync_state IN ('sync','quorum')",
                    ).stdout.strip()
                )
                sync_names = psql_exec(
                    leader_b_name, "SHOW synchronous_standby_names"
                ).stdout.strip()
                if sync_count == 0 and bool(sync_names):
                    break
                time.sleep(0.5)
            if sync_count != 0 or not sync_names:
                raise RuntimeError(
                    f"Expected strict non-empty synchronous_standby_names with 0 sync standbys, "
                    f"got count={sync_count} names={sync_names!r}"
                )

            blocked_key = str(uuid4())
            blocked_payload = b"blocked-without-sync-standby"
            st_create, body_create = http_json(
                "POST",
                f"{base_url}/api/v2/uploads",
                payload={
                    "original_name": "blocked.bin",
                    "content_type": "application/octet-stream",
                    "size_bytes": len(blocked_payload),
                    "expected_sha256": hashlib.sha256(blocked_payload).hexdigest(),
                },
                headers={"Idempotency-Key": blocked_key},
                timeout=15.0,
            )
            st_del, body_del = http_json(
                "DELETE",
                f"{base_url}/api/v2/files/{post_rec['file_id']}",
                timeout=15.0,
            )
            st_cluster, body_cluster = http_json("GET", f"{base_url}/api/v2/cluster", timeout=10.0)
            if st_create != 503 or body_create.get("error", {}).get("code") != (
                "METADATA_UNAVAILABLE"
            ):
                raise RuntimeError(
                    f"Expected 503 METADATA_UNAVAILABLE for POST upload without sync standby, "
                    f"got {st_create}: {body_create}"
                )
            if st_del != 503 or body_del.get("error", {}).get("code") != "METADATA_UNAVAILABLE":
                raise RuntimeError(
                    f"Expected 503 METADATA_UNAVAILABLE for DELETE without sync standby, "
                    f"got {st_del}: {body_del}"
                )
            if st_cluster != 200:
                raise RuntimeError(f"Expected read-only /api/v2/cluster 200, got {st_cluster}")

            # Verify api-1 internal /metrics reports v2_db_sync_standbys 0.
            metrics_proc = run_cmd(
                [
                    "docker",
                    "exec",
                    container_name("api-1"),
                    "python",
                    "-c",
                    "import urllib.request; "
                    "print(urllib.request.urlopen('http://127.0.0.1:8080/metrics', "
                    "timeout=5).read().decode())",
                ]
            )
            if "v2_db_sync_standbys 0" not in metrics_proc.stdout:
                raise RuntimeError("Expected v2_db_sync_standbys 0 in api-1 /metrics")
        finally:
            for sb in standbys_b:
                run_cmd(["docker", "start", container_name(sb)], check=False)

        wait_cluster_healthy(3, timeout=90.0)

        st_retry, body_retry = http_json(
            "POST",
            f"{base_url}/api/v2/uploads",
            payload={
                "original_name": "blocked.bin",
                "content_type": "application/octet-stream",
                "size_bytes": len(blocked_payload),
                "expected_sha256": hashlib.sha256(blocked_payload).hexdigest(),
            },
            headers={"Idempotency-Key": blocked_key},
            timeout=15.0,
        )
        if st_retry != 201:
            raise RuntimeError(
                f"Expected fresh 201 after standby recovery (proving no local commit leak), "
                f"got {st_retry}: {body_retry}"
            )
        http_json("POST", f"{base_url}/api/v2/uploads/{body_retry['upload_id']}/abort", payload={})

        report["scenarios"]["H02_B_missing_sync_standby_strict"] = {
            "passed": True,
            "leader": leader_b_name,
            "stopped_standbys": standbys_b,
            "synchronous_standby_names_during_outage": sync_names,
            "upload_status_during_outage": st_create,
            "delete_status_during_outage": st_del,
            "readonly_cluster_status_during_outage": st_cluster,
            "retry_after_recovery_status": st_retry,
        }

        # ------------------------------------------------------------------
        # H02-C: Network partition of primary — fencing & zero split-brain
        # ------------------------------------------------------------------
        members_c = patroni_members()
        leader_c, _, _ = find_roles(members_c)
        part_leader = leader_c["Member"]
        part_ctr = container_name(part_leader)

        t_part = time.monotonic()
        run_cmd(["docker", "network", "disconnect", NETWORK, part_ctr])
        try:
            # Wait for majority partition to elect a new leader and serve a full upload.
            part_payload = b"h2-partition-majority-" + (b"P" * 131072)
            part_rec = None
            rto_part = None
            new_leader_c = None
            deadline = time.monotonic() + 60.0
            while time.monotonic() < deadline:
                try:
                    # Query members from non-partitioned nodes.
                    other_members = None
                    for svc in PATRONI_SERVICES:
                        if svc == part_leader:
                            continue
                        p = run_cmd(
                            [
                                "docker",
                                "exec",
                                container_name(svc),
                                "/opt/patroni/bin/patronictl",
                                "-c",
                                "/tmp/patroni.yml",
                                "list",
                                "-f",
                                "json",
                            ],
                            check=False,
                            timeout=10,
                        )
                        if p.returncode == 0 and p.stdout.strip():
                            other_members = json.loads(p.stdout)
                            break
                    if other_members:
                        ld_c, syncs_c, _ = find_roles(other_members)
                        if ld_c and ld_c["Member"] != part_leader and len(syncs_c) >= 1:
                            part_rec = upload_file(base_url, "h2-partition-new.bin", part_payload)
                            rto_part = round(time.monotonic() - t_part, 3)
                            new_leader_c = ld_c["Member"]
                            owned_files.append(part_rec["file_id"])
                            break
                except Exception:
                    pass
                time.sleep(1.0)

            if part_rec is None or rto_part is None:
                raise RuntimeError("Majority partition failed to elect new leader and accept write")

            # Verify isolated old primary is fenced (in recovery / read-only or stopped).
            fenced = False
            fence_detail = ""
            deadline = time.monotonic() + 30.0
            while time.monotonic() < deadline:
                chk = psql_exec(part_leader, "SELECT pg_is_in_recovery()", check=False)
                if chk.returncode != 0:
                    fenced = True
                    fence_detail = f"postgres_unavailable:{chk.stderr.strip()[:120]}"
                    break
                if chk.stdout.strip() == "t":
                    wr = psql_exec(
                        part_leader,
                        "UPDATE cluster_control SET updated_at = clock_timestamp()",
                        check=False,
                    )
                    if wr.returncode != 0 and "read-only" in wr.stderr.lower():
                        fenced = True
                        fence_detail = "demoted_read_only"
                        break
                time.sleep(1.0)
            if not fenced:
                raise RuntimeError(
                    f"Partitioned old primary {part_leader} was NOT fenced to read-only"
                )
        finally:
            run_cmd(["docker", "network", "connect", NETWORK, part_ctr], check=False)

        # Wait for healed cluster to rewind old primary and replicate the new file row.
        healed = wait_cluster_healthy(3, timeout=90.0)
        replicated_row = psql_exec(
            part_leader,
            f"SELECT state FROM files WHERE file_id = '{part_rec['file_id']}'",
        ).stdout.strip()
        if replicated_row != "AVAILABLE":
            raise RuntimeError(
                f"Healed old primary missing file created during partition: {replicated_row!r}"
            )
        verify_download(base_url, part_rec["file_id"], part_rec["sha256"])

        report["scenarios"]["H02_C_network_partition_fencing"] = {
            "passed": True,
            "partitioned_old_leader": part_leader,
            "new_majority_leader": new_leader_c,
            "rto_seconds": rto_part,
            "old_leader_fence_evidence": fence_detail,
            "replicated_file_state_after_heal": replicated_row,
            "healed_cluster": healed,
        }

        charged_after = delete_and_wait_clean(base_url, owned_files)
        if charged_after != 0:
            raise RuntimeError(f"Expected charged_bytes == 0 after cleanup, got {charged_after}")
        report["cleanup_charged_bytes"] = charged_after
        report["all_passed"] = True
    finally:
        out = Path(args.report_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, indent=2), encoding="utf-8")

    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
