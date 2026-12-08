"""Reproducible V2 streaming benchmark: 1 GiB+ throughput, TTFB, RSS, and mixed load."""

import argparse
import hashlib
import json
import statistics
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

import httpx


def _pattern_block(size_bytes: int) -> bytes:
    seed = b"DFS-V2-G3-STREAMING-BENCHMARK-0123456789abcdef\n"
    repeats = (size_bytes // len(seed)) + 1
    return (seed * repeats)[:size_bytes]


def _stream_slices(data: bytes, slice_bytes: int = 262144):
    view = memoryview(data)
    for offset in range(0, len(view), slice_bytes):
        yield bytes(view[offset : offset + slice_bytes])


def _scrape_service_rss(
    compose_file: str,
    project_name: str,
    http_services: tuple[str, ...],
    storage_services: tuple[str, ...],
) -> dict:
    if not compose_file:
        return {}
    rss = {}
    for svc in http_services:
        try:
            res = subprocess.run(
                [
                    "docker",
                    "compose",
                    "-f",
                    compose_file,
                    "-p",
                    project_name,
                    "exec",
                    "-T",
                    svc,
                    "python",
                    "-c",
                    "import urllib.request; print(urllib.request.urlopen("
                    "'http://127.0.0.1:8080/metrics', timeout=3).read().decode())",
                ],
                capture_output=True,
                text=True,
                check=True,
                timeout=15,
            )
            for line in res.stdout.splitlines():
                if line.startswith("process_resident_memory_bytes "):
                    rss[svc] = int(float(line.split()[1]))
                    break
        except (subprocess.SubprocessError, ValueError, IndexError):
            rss[svc] = None
    for svc in storage_services:
        try:
            res = subprocess.run(
                [
                    "docker",
                    "compose",
                    "-f",
                    compose_file,
                    "-p",
                    project_name,
                    "exec",
                    "-T",
                    svc,
                    "python",
                    "-c",
                    "import glob, os\n"
                    "for p in sorted(glob.glob('/proc/[0-9]*/cmdline')):\n"
                    "    pid = p.split('/')[2]\n"
                    "    if pid == '1':\n"
                    "        continue\n"
                    "    cmd = open(p, 'rb').read().replace(b'\\x00', b' ')\n"
                    "    comm = open(f'/proc/{pid}/comm', 'rb').read()\n"
                    "    if b'python' in comm and b'storage.v2.server' in cmd:\n"
                    "        pages = int(open(f'/proc/{pid}/statm').read().split()[1])\n"
                    "        print(pages * os.sysconf('SC_PAGE_SIZE'))\n"
                    "        break",
                ],
                capture_output=True,
                text=True,
                check=True,
                timeout=15,
            )
            rss[svc] = int(res.stdout.strip())
        except (subprocess.SubprocessError, ValueError):
            rss[svc] = None
    return rss


def _until(predicate, timeout_seconds: float = 120.0):
    deadline = time.monotonic() + timeout_seconds
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.25)
    raise TimeoutError("Timed out waiting for V2 condition")


def _resolve_http_services(project_name: str, explicit: str | None) -> tuple[str, ...]:
    if explicit:
        return tuple(s.strip() for s in explicit.split(",") if s.strip())
    if project_name.endswith("-ha"):
        return (
            "api-1",
            "api-2",
            "internal-1",
            "internal-2",
            "transfer-1",
            "transfer-2",
            "worker-1",
            "worker-2",
        )
    return ("api", "internal", "transfer", "worker")


def _cleanup_files(
    client: httpx.Client,
    file_ids: list[str],
    *,
    timeout_seconds: float = 300.0,
    ignore_errors: bool = False,
    wait_for_zero: bool = True,
) -> int | None:
    for fid in file_ids:
        try:
            d = client.delete(f"/api/v2/files/{fid}")
            if d.status_code not in (200, 202, 404):
                d.raise_for_status()
        except Exception:
            pass
    if not wait_for_zero:
        try:
            return int(client.get("/api/v2/cluster").json()["capacity"]["charged_bytes"])
        except Exception:
            return None
    try:
        _until(
            lambda: (
                (r := client.get("/api/v2/cluster")).status_code == 200
                and r.json()["capacity"]["charged_bytes"] == 0
            ),
            timeout_seconds=timeout_seconds,
        )
        return 0
    except Exception:
        if not ignore_errors:
            raise
        return None


def run_benchmark(
    *,
    base_url: str,
    size_mib: int,
    chunk_mib: int,
    concurrency: int,
    compose_file: str,
    project_name: str,
    http_services: tuple[str, ...] | None = None,
    wait_for_cleanup: bool = True,
) -> dict:
    base = base_url.rstrip("/")
    chunk_bytes = chunk_mib * 1024**2
    total_bytes = size_mib * 1024**2
    if total_bytes % chunk_bytes != 0:
        raise ValueError("size_mib must be a multiple of chunk_mib for aligned part benchmarking")
    part_count = total_bytes // chunk_bytes

    block = _pattern_block(chunk_bytes)
    part_sha = hashlib.sha256(block).hexdigest()
    full_digest = hashlib.sha256()
    for _ in range(part_count):
        full_digest.update(block)
    expected_sha = full_digest.hexdigest()

    resolved_http = http_services or _resolve_http_services(project_name, None)
    storage_services = ("storage-node-1", "storage-node-2", "storage-node-3")
    rss_baseline = _scrape_service_rss(compose_file, project_name, resolved_http, storage_services)

    created_files: list[str] = []
    created_lock = threading.Lock()
    cleanup_charged: int | None = None
    timeout_cfg = httpx.Timeout(300.0, read=1800.0, write=300.0)
    with httpx.Client(base_url=base, timeout=timeout_cfg, trust_env=False) as client:
        try:
            # 1) Create session
            create_res = client.post(
                "/api/v2/uploads",
                json={
                    "original_name": f"bench-{size_mib}mib.bin",
                    "content_type": "application/octet-stream",
                    "size_bytes": total_bytes,
                    "expected_sha256": expected_sha,
                },
                headers={"Idempotency-Key": str(uuid4())},
            )
            create_res.raise_for_status()
            session = create_res.json()
            upload_id = session["upload_id"]
            file_id = session["file_id"]
            with created_lock:
                created_files.append(file_id)

            # 2) Parallel streaming PUT parts (reusing persistent keep-alive clients per worker)
            upload_started = time.monotonic()
            thread_local = threading.local()
            clients = []
            clients_lock = threading.Lock()

            def _worker_client():
                c = getattr(thread_local, "client", None)
                if c is None:
                    c = httpx.Client(base_url=base, timeout=timeout_cfg, trust_env=False)
                    thread_local.client = c
                    with clients_lock:
                        clients.append(c)
                return c

            def upload_part(idx: int):
                res = _worker_client().put(
                    f"/api/v2/uploads/{upload_id}/parts/{idx}",
                    content=_stream_slices(block),
                    headers={
                        "Content-Type": "application/octet-stream",
                        "Content-Length": str(len(block)),
                        "X-Part-SHA256": part_sha,
                    },
                )
                res.raise_for_status()

            try:
                with ThreadPoolExecutor(max_workers=concurrency) as pool:
                    list(pool.map(upload_part, range(part_count)))
            finally:
                for c in clients:
                    c.close()
            upload_seconds = time.monotonic() - upload_started
            print(f"[bench] upload finished in {upload_seconds:.1f}s", file=sys.stderr, flush=True)

            # 3) Complete + Finalize
            finalize_started = time.monotonic()
            comp = client.post(f"/api/v2/uploads/{upload_id}/complete", json={})
            if comp.status_code not in (200, 202):
                comp.raise_for_status()

            def is_available():
                status = client.get(f"/api/v2/files/{file_id}")
                if status.status_code == 200 and status.json()["state"] == "AVAILABLE":
                    return status.json()
                return None

            _until(is_available, timeout_seconds=900.0)
            finalize_seconds = time.monotonic() - finalize_started
            print(
                f"[bench] finalize finished in {finalize_seconds:.1f}s",
                file=sys.stderr,
                flush=True,
            )
            rss_after_upload = _scrape_service_rss(
                compose_file, project_name, resolved_http, storage_services
            )

            # 4) Streaming full GET download (measure TTFB & throughput without buffering)
            dl_started = time.monotonic()
            ttfb_seconds = None
            dl_digest = hashlib.sha256()
            dl_bytes = 0
            with client.stream("GET", f"/api/v2/files/{file_id}/download") as stream_res:
                stream_res.raise_for_status()
                for chunk in stream_res.iter_bytes(chunk_size=262144):
                    if ttfb_seconds is None and chunk:
                        ttfb_seconds = time.monotonic() - dl_started
                    dl_digest.update(chunk)
                    dl_bytes += len(chunk)
            download_seconds = time.monotonic() - dl_started
            print(
                f"[bench] download finished in {download_seconds:.1f}s",
                file=sys.stderr,
                flush=True,
            )
            if dl_bytes != total_bytes or dl_digest.hexdigest() != expected_sha:
                raise AssertionError(
                    f"Downloaded payload mismatch: {dl_bytes}/{total_bytes} "
                    f"sha={dl_digest.hexdigest()}"
                )

            # 5) Mixed workload: Range reads + concurrent uploads + dashboard polls
            small_block = _pattern_block(2 * 1024**2)
            small_sha = hashlib.sha256(small_block).hexdigest()
            dashboard_latencies = []

            def run_small_upload(tag: int):
                with httpx.Client(base_url=base, timeout=120.0, trust_env=False) as h:
                    s = h.post(
                        "/api/v2/uploads",
                        json={
                            "original_name": f"mixed-{tag}.bin",
                            "content_type": "application/octet-stream",
                            "size_bytes": len(small_block),
                            "expected_sha256": small_sha,
                        },
                        headers={"Idempotency-Key": str(uuid4())},
                    )
                    s.raise_for_status()
                    sj = s.json()
                    with created_lock:
                        created_files.append(sj["file_id"])
                    p = h.put(
                        f"/api/v2/uploads/{sj['upload_id']}/parts/0",
                        content=small_block,
                        headers={
                            "Content-Type": "application/octet-stream",
                            "Content-Length": str(len(small_block)),
                            "X-Part-SHA256": small_sha,
                        },
                    )
                    p.raise_for_status()
                    comp_small = h.post(f"/api/v2/uploads/{sj['upload_id']}/complete", json={})
                    comp_small.raise_for_status()

                    def is_ready():
                        res = h.get(f"/api/v2/files/{sj['file_id']}")
                        return res.status_code == 200 and res.json()["state"] == "AVAILABLE"

                    _until(is_ready, timeout_seconds=120.0)

            def run_range_read(part_idx: int):
                start = part_idx * chunk_bytes
                stop = start + 1024**2 - 1
                with httpx.Client(base_url=base, timeout=60.0, trust_env=False) as h:
                    r = h.get(
                        f"/api/v2/files/{file_id}/download",
                        headers={"Range": f"bytes={start}-{stop}"},
                    )
                    if r.status_code != 206 or r.content != block[: 1024**2]:
                        raise AssertionError(
                            f"Range read failed for part {part_idx}: {r.status_code}"
                        )

            def poll_dashboard():
                with httpx.Client(base_url=base, timeout=30.0, trust_env=False) as h:
                    for _ in range(10):
                        t0 = time.monotonic()
                        for ep in ("/api/v2/cluster", "/api/v2/nodes", "/api/v2/files"):
                            h.get(ep).raise_for_status()
                        dashboard_latencies.append(time.monotonic() - t0)
                        time.sleep(0.05)

            mixed_started = time.monotonic()
            with ThreadPoolExecutor(max_workers=6) as pool:
                futures = [
                    pool.submit(run_small_upload, 1),
                    pool.submit(run_small_upload, 2),
                    pool.submit(run_range_read, 0),
                    pool.submit(run_range_read, max(0, part_count // 2)),
                    pool.submit(poll_dashboard),
                    pool.submit(poll_dashboard),
                ]
                for f in futures:
                    f.result()
            mixed_seconds = time.monotonic() - mixed_started
            print(f"[bench] mixed finished in {mixed_seconds:.1f}s", file=sys.stderr, flush=True)
            rss_after_mixed = _scrape_service_rss(
                compose_file, project_name, resolved_http, storage_services
            )
        finally:
            cleanup_charged = _cleanup_files(
                client,
                created_files,
                timeout_seconds=max(600.0, float(size_mib) * 0.25),
                wait_for_zero=wait_for_cleanup,
            )

    dashboard_latencies.sort()
    p95_idx = min(len(dashboard_latencies) - 1, int(0.95 * len(dashboard_latencies)))
    return {
        "base_url": base,
        "size_mib": size_mib,
        "chunk_mib": chunk_mib,
        "part_count": part_count,
        "concurrency": concurrency,
        "upload_seconds": round(upload_seconds, 3),
        "upload_mib_per_s": round(size_mib / upload_seconds, 2),
        "finalize_seconds": round(finalize_seconds, 3),
        "download_ttfb_ms": round((ttfb_seconds or 0.0) * 1000.0, 2),
        "download_seconds": round(download_seconds, 3),
        "download_mib_per_s": round(size_mib / download_seconds, 2),
        "mixed_load_seconds": round(mixed_seconds, 3),
        "mixed_dashboard_p50_ms": round(statistics.median(dashboard_latencies) * 1000.0, 2),
        "mixed_dashboard_p95_ms": round(dashboard_latencies[p95_idx] * 1000.0, 2),
        "rss_bytes": {
            "baseline": rss_baseline,
            "after_upload_finalize": rss_after_upload,
            "after_download_and_mixed": rss_after_mixed,
        },
        "cleanup_charged_bytes": cleanup_charged,
    }


def run_concurrent_sessions(
    *,
    base_url: str,
    sessions_count: int,
    session_size_mib: int,
    chunk_mib: int,
    compose_file: str,
    project_name: str,
    http_services: tuple[str, ...] | None = None,
) -> dict:
    """Run N simultaneous end-to-end upload + download + Range sessions plus dashboard polling."""
    base = base_url.rstrip("/")
    chunk_bytes = chunk_mib * 1024**2
    total_bytes = session_size_mib * 1024**2
    if total_bytes % chunk_bytes != 0:
        raise ValueError("session_size_mib must be a multiple of chunk_mib")
    part_count = total_bytes // chunk_bytes
    part_block = _pattern_block(chunk_bytes)
    part_sha = hashlib.sha256(part_block).hexdigest()
    full_digest = hashlib.sha256()
    for _ in range(part_count):
        full_digest.update(part_block)
    expected_sha = full_digest.hexdigest()

    resolved_http = http_services or _resolve_http_services(project_name, None)
    storage_services = ("storage-node-1", "storage-node-2", "storage-node-3")
    rss_baseline = _scrape_service_rss(compose_file, project_name, resolved_http, storage_services)

    created_files: list[str] = []
    created_lock = threading.Lock()
    session_latencies: list[float] = []
    dashboard_latencies: list[float] = []
    retry_429 = 0
    retry_lock = threading.Lock()
    stop_poll = threading.Event()

    def _put_part_with_backoff(h: httpx.Client, uid: str, part_idx: int):
        nonlocal retry_429
        for attempt in range(25):
            p = h.put(
                f"/api/v2/uploads/{uid}/parts/{part_idx}",
                content=_stream_slices(part_block),
                headers={
                    "Content-Type": "application/octet-stream",
                    "Content-Length": str(len(part_block)),
                    "X-Part-SHA256": part_sha,
                },
            )
            if p.status_code in (429, 503) and attempt < 24:
                with retry_lock:
                    retry_429 += 1
                delay = min(2.0, max(0.1, float(p.headers.get("Retry-After", "0.25"))))
                time.sleep(delay)
                continue
            p.raise_for_status()
            return

    def _session_worker(idx: int):
        nonlocal retry_429
        t0 = time.monotonic()
        with httpx.Client(base_url=base, timeout=300.0, trust_env=False) as h:
            idem_key = str(uuid4())
            created = None
            for attempt in range(15):
                resp = h.post(
                    "/api/v2/uploads",
                    json={
                        "original_name": f"concurrent-{sessions_count}-{idx}.bin",
                        "content_type": "application/octet-stream",
                        "size_bytes": total_bytes,
                        "expected_sha256": expected_sha,
                    },
                    headers={"Idempotency-Key": idem_key},
                )
                if resp.status_code in (429, 503) and attempt < 14:
                    with retry_lock:
                        retry_429 += 1
                    time.sleep(min(2.0, max(0.1, float(resp.headers.get("Retry-After", "0.25")))))
                    continue
                resp.raise_for_status()
                created = resp
                break
            assert created is not None
            sj = created.json()
            uid = sj["upload_id"]
            fid = sj["file_id"]
            with created_lock:
                created_files.append(fid)

            for part_idx in range(part_count):
                _put_part_with_backoff(h, uid, part_idx)

            comp = h.post(f"/api/v2/uploads/{uid}/complete", json={})
            if comp.status_code not in (200, 202):
                comp.raise_for_status()

            _until(
                lambda: (
                    (r := h.get(f"/api/v2/files/{fid}")).status_code == 200
                    and r.json()["state"] == "AVAILABLE"
                ),
                timeout_seconds=180.0,
            )

            dl_digest = hashlib.sha256()
            dl_bytes = 0
            with h.stream("GET", f"/api/v2/files/{fid}/download") as stream_res:
                stream_res.raise_for_status()
                for chunk in stream_res.iter_bytes(chunk_size=262144):
                    dl_digest.update(chunk)
                    dl_bytes += len(chunk)
            if dl_bytes != total_bytes or dl_digest.hexdigest() != expected_sha:
                raise AssertionError(f"Session {idx} download mismatch")

            rng = h.get(
                f"/api/v2/files/{fid}/download",
                headers={"Range": f"bytes=0-{min(65535, total_bytes - 1)}"},
            )
            if rng.status_code != 206 or rng.content != part_block[: min(65536, total_bytes)]:
                raise AssertionError(f"Session {idx} Range failed: {rng.status_code}")

        session_latencies.append(time.monotonic() - t0)

    def _poller():
        with httpx.Client(base_url=base, timeout=30.0, trust_env=False) as h:
            while not stop_poll.is_set():
                t0 = time.monotonic()
                for ep in ("/api/v2/cluster", "/api/v2/nodes", "/api/v2/files"):
                    h.get(ep).raise_for_status()
                dashboard_latencies.append(time.monotonic() - t0)
                time.sleep(0.1)

    with httpx.Client(base_url=base, timeout=300.0, trust_env=False) as cleanup_client:
        failed = False
        try:
            started = time.monotonic()
            with ThreadPoolExecutor(max_workers=sessions_count + 1) as pool:
                poller_fut = pool.submit(_poller)
                session_futs = [pool.submit(_session_worker, i) for i in range(sessions_count)]
                try:
                    for f in session_futs:
                        f.result()
                finally:
                    stop_poll.set()
                poller_fut.result()
            wall_seconds = time.monotonic() - started
            rss_peak = _scrape_service_rss(
                compose_file, project_name, resolved_http, storage_services
            )
        except BaseException:
            failed = True
            raise
        finally:
            stop_poll.set()
            _cleanup_files(
                cleanup_client, created_files, timeout_seconds=300.0, ignore_errors=failed
            )

    session_latencies.sort()
    dashboard_latencies.sort()
    s_p95 = min(len(session_latencies) - 1, int(0.95 * len(session_latencies)))
    d_p95 = (
        min(len(dashboard_latencies) - 1, int(0.95 * len(dashboard_latencies)))
        if dashboard_latencies
        else 0
    )
    total_transferred_mib = sessions_count * session_size_mib * 2
    return {
        "mode": "concurrent_sessions",
        "base_url": base,
        "sessions": sessions_count,
        "session_size_mib": session_size_mib,
        "chunk_mib": chunk_mib,
        "wall_seconds": round(wall_seconds, 3),
        "aggregate_rw_mib_per_s": round(total_transferred_mib / wall_seconds, 2),
        "session_p50_s": round(statistics.median(session_latencies), 3),
        "session_p95_s": round(session_latencies[s_p95], 3),
        "dashboard_p50_ms": round(
            (statistics.median(dashboard_latencies) * 1000.0) if dashboard_latencies else 0.0, 2
        ),
        "dashboard_p95_ms": round(
            (dashboard_latencies[d_p95] * 1000.0) if dashboard_latencies else 0.0, 2
        ),
        "admission_backpressure_retries": retry_429,
        "rss_bytes": {"baseline": rss_baseline, "peak": rss_peak},
        "cleanup_charged_bytes": 0,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-url", default="http://127.0.0.1:18080")
    parser.add_argument("--size-mib", type=int, default=1024)
    parser.add_argument("--chunk-mib", type=int, default=8)
    parser.add_argument("--concurrency", type=int, default=4)
    parser.add_argument("--parallel-sessions", type=int, default=0)
    parser.add_argument("--session-size-mib", type=int, default=16)
    parser.add_argument("--http-services", default=None)
    parser.add_argument("--skip-cleanup-wait", action="store_true")
    parser.add_argument("--compose-file", default="deploy/compose.v2-local.yml")
    parser.add_argument("--project-name", default="dfs-v2-local")
    parser.add_argument("--report-path", default="backend/.runtime/v2-g3/benchmark_report.json")
    args = parser.parse_args()

    explicit_http = _resolve_http_services(args.project_name, args.http_services)
    if args.parallel_sessions > 0:
        result = run_concurrent_sessions(
            base_url=args.base_url,
            sessions_count=args.parallel_sessions,
            session_size_mib=args.session_size_mib,
            chunk_mib=args.chunk_mib,
            compose_file=args.compose_file,
            project_name=args.project_name,
            http_services=explicit_http,
        )
    else:
        result = run_benchmark(
            base_url=args.base_url,
            size_mib=args.size_mib,
            chunk_mib=args.chunk_mib,
            concurrency=args.concurrency,
            compose_file=args.compose_file,
            project_name=args.project_name,
            http_services=explicit_http,
            wait_for_cleanup=not args.skip_cleanup_wait,
        )
    out = Path(args.report_path)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
