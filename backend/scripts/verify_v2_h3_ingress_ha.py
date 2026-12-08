"""Gate H3 verification on live dfs-v2-ha stack: Ingress, API, Internal, Transfer & DB-router HA.

Proves zero sticky-session requirement and continuous resumable upload + streaming download
while killing ingress-1 and then simultaneously killing api-1, internal-1, transfer-1, pg-router-1.
"""

import argparse
import hashlib
import json
import subprocess
import time
from pathlib import Path
from uuid import uuid4

import httpx

PROJECT = "dfs-v2-ha"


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


def http_req(method: str, url: str, *, payload=None, headers=None, timeout: float = 30.0):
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
        return resp.status_code, dict(resp.headers), resp.content


def http_json(method: str, url: str, *, payload=None, headers=None, timeout: float = 30.0):
    status, hdrs, raw = http_req(method, url, payload=payload, headers=headers, timeout=timeout)
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else None
    except ValueError:
        parsed = raw.decode("utf-8", errors="replace")
    return status, hdrs, parsed


def wait_edge_ok(url: str, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            st, _, _ = http_json("GET", f"{url}/api/v2/cluster", timeout=5.0)
            if st == 200:
                return
            last = st
        except Exception as exc:
            last = str(exc)
        time.sleep(0.5)
    raise RuntimeError(f"Edge {url} not returning 200 within {timeout}s (last={last})")


def wait_container_healthy(service: str, timeout: float = 60.0) -> None:
    ctr = container_name(service)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        proc = run_cmd(
            ["docker", "inspect", "-f", "{{.State.Health.Status}}", ctr],
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip() == "healthy":
            return
        time.sleep(0.5)
    raise RuntimeError(f"Container {ctr} did not return to healthy within {timeout}s")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--edge-url", default="http://127.0.0.1:18090")
    parser.add_argument("--ingress2-url", default="http://127.0.0.1:18092")
    parser.add_argument("--report-path", default="backend/.runtime/v2-h3/report.json")
    args = parser.parse_args()

    edge = args.edge_url.rstrip("/")
    ing2 = args.ingress2_url.rstrip("/")
    report = {"edge_url": edge, "ingress2_url": ing2, "phases": {}}
    stopped_services: list[str] = []

    try:
        wait_edge_ok(edge)
        st_spa, _, spa_body = http_req("GET", f"{edge}/", timeout=10.0)
        if st_spa != 200 or b"html" not in spa_body.lower():
            raise RuntimeError(f"Expected SPA HTML on /, got status={st_spa}")
        chunk_size = 8 * 1024 * 1024
        part0 = bytes([(i * 17) % 251 for i in range(chunk_size)])
        part1 = bytes([(i * 31 + 7) % 251 for i in range(chunk_size)])
        part2 = bytes([(i * 13 + 3) % 251 for i in range(512 * 1024)])
        full_data = part0 + part1 + part2
        full_sha = hashlib.sha256(full_data).hexdigest()

        # Phase 1: Create 3-part upload session and upload Part 0 with full HA stack healthy.
        st, _, created = http_json(
            "POST",
            f"{edge}/api/v2/uploads",
            payload={
                "original_name": "h3-ha-resumable.bin",
                "content_type": "application/octet-stream",
                "size_bytes": len(full_data),
                "expected_sha256": full_sha,
            },
            headers={"Idempotency-Key": str(uuid4())},
        )
        if st != 201:
            raise RuntimeError(f"Create upload failed ({st}): {created}")
        upload_id = created["upload_id"]
        file_id = created["file_id"]

        st, _, p0 = http_json(
            "PUT",
            f"{edge}/api/v2/uploads/{upload_id}/parts/0",
            payload=part0,
            headers={
                "Content-Type": "application/octet-stream",
                "X-Part-SHA256": hashlib.sha256(part0).hexdigest(),
            },
            timeout=60.0,
        )
        if st != 200 or p0["state"] != "VERIFIED":
            raise RuntimeError(f"Part 0 failed ({st}): {p0}")
        report["phases"]["part0_all_healthy"] = {"status": st, "state": p0["state"]}

        # Phase 2: Kill ingress-1; verify edge-lb & direct ingress-2 serve Part 1 cleanly.
        run_cmd(["docker", "stop", container_name("ingress-1")])
        stopped_services.append("ingress-1")
        wait_edge_ok(ing2)
        wait_edge_ok(edge)

        st_p1, _, p1 = http_json(
            "PUT",
            f"{edge}/api/v2/uploads/{upload_id}/parts/1",
            payload=part1,
            headers={
                "Content-Type": "application/octet-stream",
                "X-Part-SHA256": hashlib.sha256(part1).hexdigest(),
            },
            timeout=60.0,
        )
        if st_p1 != 200 or p1["state"] != "VERIFIED":
            raise RuntimeError(f"Part 1 with ingress-1 down failed ({st_p1}): {p1}")
        report["phases"]["part1_ingress1_down"] = {
            "stopped": ["ingress-1"],
            "status": st_p1,
            "state": p1["state"],
        }

        # Restore ingress-1 before testing full half-cluster stateless + DB router outage.
        run_cmd(["docker", "start", container_name("ingress-1")])
        stopped_services.remove("ingress-1")
        wait_container_healthy("ingress-1")

        # Phase 3: Simultaneously stop api-1, internal-1, transfer-1, pg-router-1, web-1.
        half_down = ["api-1", "internal-1", "transfer-1", "pg-router-1", "web-1"]
        for svc in half_down:
            run_cmd(["docker", "stop", container_name(svc)])
            stopped_services.append(svc)

        # Wait briefly for active HAProxy healthchecks (inter=1s, fall=2) to evict dead nodes.
        time.sleep(3.0)
        wait_edge_ok(edge)
        st_spa_half, _, spa_half = http_req("GET", f"{edge}/", timeout=10.0)
        if st_spa_half != 200 or b"html" not in spa_half.lower():
            raise RuntimeError(f"SPA failed with web-1 down (status={st_spa_half})")

        # Upload Part 2 on surviving api-2/internal-2/transfer-2/pg-router-2.
        # Because PUT /parts uses proxy_next_upstream off (no silent stream replay),
        # at most one 502 may occur when hitting the just-stopped transfer-1 before
        # Nginx marks it down and the resumable client retries on transfer-2.
        p2_status = None
        p2_body = None
        p2_attempts = []
        for _ in range(3):
            p2_status, _, p2_body = http_json(
                "PUT",
                f"{edge}/api/v2/uploads/{upload_id}/parts/2",
                payload=part2,
                headers={
                    "Content-Type": "application/octet-stream",
                    "X-Part-SHA256": hashlib.sha256(part2).hexdigest(),
                },
                timeout=60.0,
            )
            p2_attempts.append(p2_status)
            if p2_status == 200:
                break
            time.sleep(0.5)
        if p2_status != 200 or not isinstance(p2_body, dict) or p2_body["state"] != "VERIFIED":
            raise RuntimeError(f"Part 2 with half-cluster down failed ({p2_status}): {p2_body}")

        st_comp, _, comp = http_json(
            "POST", f"{edge}/api/v2/uploads/{upload_id}/complete", payload={}
        )
        if st_comp not in (200, 202):
            raise RuntimeError(f"Complete failed ({st_comp}): {comp}")

        deadline = time.monotonic() + 60.0
        final_state = None
        while time.monotonic() < deadline:
            st_u, _, u_info = http_json("GET", f"{edge}/api/v2/uploads/{upload_id}")
            if st_u == 200:
                final_state = u_info["state"]
                if final_state == "COMPLETED":
                    break
            time.sleep(0.4)
        if final_state != "COMPLETED":
            raise RuntimeError(f"Upload did not complete with half-cluster down: {final_state}")

        # Full streaming GET + cross-chunk Range GET while half-cluster is still DOWN.
        st_dl, hdrs_dl, dl_bytes = http_req(
            "GET", f"{edge}/api/v2/files/{file_id}/download", timeout=60.0
        )
        if st_dl != 200 or hashlib.sha256(dl_bytes).hexdigest() != full_sha:
            raise RuntimeError(f"Full download mismatch with half-cluster down (status={st_dl})")

        r_start, r_end = chunk_size - 16, chunk_size + 15
        st_rng, _, rng_bytes = http_req(
            "GET",
            f"{edge}/api/v2/files/{file_id}/download",
            headers={"Range": f"bytes={r_start}-{r_end}"},
            timeout=30.0,
        )
        if st_rng != 206 or rng_bytes != full_data[r_start : r_end + 1]:
            raise RuntimeError(f"Cross-chunk Range mismatch (status={st_rng})")

        report["phases"]["part2_complete_download_half_cluster_down"] = {
            "stopped": half_down,
            "part2_attempts": p2_attempts,
            "part2_status": p2_status,
            "complete_state": final_state,
            "download_status": st_dl,
            "download_bytes": len(dl_bytes),
            "sha256_verified": True,
            "range_status": st_rng,
            "range_bytes": len(rng_bytes),
            "etag": hdrs_dl.get("ETag") or hdrs_dl.get("etag"),
        }

        # Restore all stopped services and verify clean DELETE cleanup -> charged_bytes == 0.
        for svc in list(stopped_services):
            run_cmd(["docker", "start", container_name(svc)])
            stopped_services.remove(svc)
        for svc in half_down:
            wait_container_healthy(svc)

        st_del, _, _ = http_json("DELETE", f"{edge}/api/v2/files/{file_id}")
        if st_del not in (200, 202):
            raise RuntimeError(f"DELETE failed ({st_del})")
        deadline = time.monotonic() + 45.0
        charged = -1
        while time.monotonic() < deadline:
            st_c, _, summary = http_json("GET", f"{edge}/api/v2/cluster")
            if st_c == 200:
                charged = summary["capacity"]["charged_bytes"]
                if charged == 0 and summary["files"]["available"] == 0:
                    break
            time.sleep(0.5)
        if charged != 0:
            raise RuntimeError(f"Expected charged_bytes == 0 after cleanup, got {charged}")

        # Verify private routes remain blocked on public HA edge-lb.
        st_int, _, _ = http_json("GET", f"{edge}/internal/v2/downloads")
        st_met, _, _ = http_json("GET", f"{edge}/metrics")
        if st_int != 404 or st_met != 404:
            raise RuntimeError(
                f"Expected 404 on private routes, got internal={st_int} metrics={st_met}"
            )
        report["privacy_routes_404"] = {"internal": st_int, "metrics": st_met}

        report["cleanup_charged_bytes"] = charged
        report["all_passed"] = True
    finally:
        for svc in list(stopped_services):
            run_cmd(["docker", "start", container_name(svc)], check=False)
        out = Path(args.report_path)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(report, indent=2), encoding="utf-8")

    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
