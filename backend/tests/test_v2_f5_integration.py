"""F5 combined multi-process gate: node failure/rejoin, Worker SIGKILL, scrub/repair fairness."""

import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from dataclasses import replace
from pathlib import Path
from threading import Event, Lock, Thread
from uuid import UUID, uuid4

import httpx
import pytest
from test_v2_c3 import until
from test_v2_c5 import Runtime, ingress
from test_v2_d5 import Storage, atomic, download, events, local_rows, source
from test_v2_e2 import accounting
from test_v2_metadata import foundation as foundation
from test_v2_metadata import sql

from storage.v2.ledger import Ledger, Scope

CHUNK = 1048576  # 1 MiB = 4 x 256 KiB wire blocks per chunk


class _ProcessSampler:
    """Thread-safe RSS/HWM and socket memory sampler tolerant of process restarts."""

    def __init__(self, services: dict, root: Path):
        self.services, self.root = services, root
        self.stop, self.lock = Event(), Lock()
        self.data = {}
        self.thread = Thread(target=self.run, daemon=True)
        self.thread.start()

    def run(self) -> None:
        tick = 0
        while not self.stop.wait(0.1):
            phase = (self.root / "phase").read_text()
            with self.lock:
                group = self.data.setdefault(phase, {})
                for label, service in list(self.services.items()):
                    proc = service.process
                    if proc is None or proc.poll() is not None:
                        continue
                    try:
                        status = Path(f"/proc/{proc.pid}/status").read_text()
                    except FileNotFoundError:
                        continue
                    row = group.setdefault(label, {"samples": 0})
                    row["samples"] += 1
                    for key in ("VmRSS", "VmHWM", "RssAnon"):
                        match = re.search(rf"^{key}:\s+(\d+)", status, re.M)
                        if match:
                            row[key + "_kib"] = max(row.get(key + "_kib", 0), int(match[1]))
            tick += 1
            if tick % 10:
                continue
            output = subprocess.run(["ss", "-tmnpH"], capture_output=True, text=True, check=True)
            lines, by_pid = output.stdout.splitlines(), {}
            for index, line in enumerate(lines):
                pids = re.findall(r"pid=(\d+)", line)
                if not pids:
                    continue
                memory = line + (lines[index + 1] if index + 1 < len(lines) else "")
                match = re.search(r"skmem:\(([^)]+)\)", memory)
                values = dict(re.findall(r"([a-z]+)(\d+)", match[1])) if match else {}
                for pid in pids:
                    row = by_pid.setdefault(
                        int(pid), {"socket_count": 0, "socket_used": 0, "socket_capacity": 0}
                    )
                    row["socket_count"] += 1
                    row["socket_used"] += sum(int(values.get(k, 0)) for k in ("r", "t", "w"))
                    row["socket_capacity"] += sum(int(values.get(k, 0)) for k in ("rb", "tb"))
            with self.lock:
                group = self.data.setdefault(phase, {})
                for label, service in list(self.services.items()):
                    proc = service.process
                    if proc is None or proc.poll() is not None:
                        continue
                    row = group.setdefault(label, {"samples": 0})
                    for key, value in by_pid.get(proc.pid, {}).items():
                        row[key + "_peak"] = max(row.get(key + "_peak", 0), value)

    def snapshot(self) -> dict:
        with self.lock:
            return json.loads(json.dumps(self.data))

    def close(self) -> None:
        self.stop.set()
        self.thread.join(5)
        assert not self.thread.is_alive()


def _set_phase(control: Path, name: str) -> None:
    tmp = control / "phase.tmp"
    tmp.write_text(name)
    tmp.replace(control / "phase")


def _worker_metrics(services: dict) -> dict:
    out = {}
    for label, service in services.items():
        if label.startswith("worker") and service.process and service.process.poll() is None:
            out[label] = httpx.get(service.url + "/_f5/metrics", timeout=2).json()
    return out


def _transfer_metrics(services: dict) -> dict:
    out = {}
    for label, service in services.items():
        if label.startswith("transfer") and service.process and service.process.poll() is None:
            out[label] = httpx.get(service.url + "/_f5/metrics", timeout=2).json()
    return out


def _upload_and_complete(origin: str, repo, data: bytes, *, name="f5.bin", wait=True) -> dict:
    response = httpx.post(
        origin + "/api/v2/uploads",
        headers={"Idempotency-Key": str(uuid4())},
        json={
            "original_name": name,
            "size_bytes": len(data),
            "expected_sha256": hashlib.sha256(data).hexdigest(),
        },
        timeout=15,
    )
    assert response.status_code == 201, response.text
    session = response.json()
    chunk_size = session["chunk_size_bytes"]
    for idx in range(session["part_count"]):
        part = data[idx * chunk_size : (idx + 1) * chunk_size]
        put_resp = httpx.put(
            f"{origin}/api/v2/uploads/{session['upload_id']}/parts/{idx}",
            content=part,
            headers={
                "Content-Type": "application/octet-stream",
                "X-Part-SHA256": hashlib.sha256(part).hexdigest(),
            },
            timeout=30,
        )
        assert put_resp.status_code == 200, put_resp.text
    complete_resp = httpx.post(
        f"{origin}/api/v2/uploads/{session['upload_id']}/complete", json={}, timeout=15
    )
    assert complete_resp.status_code in (200, 202), complete_resp.text
    if wait:
        until(lambda: repo.get_session(UUID(session["upload_id"]))["state"] == "COMPLETED", 30)
    return session


def _verify_all_available_downloads(origin: str, files: dict[str, tuple[dict, bytes]]) -> None:
    for name, (session, payload) in files.items():
        result = download(origin, session)
        assert result["bytes"] == len(payload), name
        assert result["sha256"] == hashlib.sha256(payload).hexdigest(), name


def _assert_bounded_hwm(services: dict, *, limit_kib: int = 256 * 1024) -> dict:
    peaks = {}
    for label, service in services.items():
        proc = service.process
        if proc is None or proc.poll() is not None:
            continue
        status_path = Path(f"/proc/{proc.pid}/status")
        if not status_path.exists():
            continue
        for line in status_path.read_text().splitlines():
            if line.startswith("VmHWM:"):
                hwm_kib = int(line.split()[1])
                peaks[label] = hwm_kib
                assert hwm_kib < limit_kib, (label, hwm_kib)
                break
    return peaks


@pytest.fixture
def f5(foundation, tmp_path, request):
    repo = foundation
    repo.policy = replace(repo.policy, chunk_size_bytes=CHUNK)
    control = tmp_path / "control"
    control.mkdir()
    _set_phase(control, "setup")

    services = {}
    all_handles = []
    roots = {}
    incarnations = {}
    report = {"gate": request.node.name, "measurements": {}}

    with ExitStack() as stack:

        def make_service(role: str, label: str, **extra_env):
            cls = Storage if role == "storage" else Runtime
            service = cls(
                role,
                repo,
                tmp_path,
                label,
                module="v2_f5_service",
            )
            service.env.update(
                {
                    "V2_F5_CONTROL": str(control),
                    "V2_F5_LABEL": label,
                    "V2_POLICY_CHUNK_SIZE_BYTES": str(CHUNK),
                    "V2_DOWNLOAD_STREAMS": "4",
                    "V2_DOWNLOAD_CHUNK_BYTES": str(CHUNK),
                    "V2_DOWNLOAD_BUFFERED_BYTES": str(4 * (CHUNK + 2 * 262144)),
                    "V2_DOWNLOAD_RENEW_SECONDS": "10",
                    "V2_DOWNLOAD_RPC_SECONDS": "5",
                    "V2_WORKER_SLOTS": "2",
                    "V2_WORKER_FINALIZE_SLOTS": "1",
                    "V2_WORKER_JOBS_PER_KIND": "2",
                    "V2_WORKER_POLL_SECONDS": "0.02",
                    "V2_WORKER_REPAIR_SCAN_SECONDS": "0.2",
                    "V2_WORKER_SCRUB_SCAN_SECONDS": "0.2",
                    "V2_WORKER_SCRUB_INTERVAL_SECONDS": "3600.0",
                    "V2_WORKER_READ_BYTES_PER_SECOND": str(32 * 1024**2),
                    "V2_WORKER_SCRUB_BYTES_PER_SECOND": str(8 * 1024**2),
                    "PYTHONPATH": "/app/tests:/app:/app/generated",
                }
            )
            service.env.update(extra_env)
            stack.callback(service.close)
            all_handles.append(service)
            return service

        for idx in range(3):
            node = f"node-{idx}"
            inc = uuid4()
            incarnations[node] = inc
            root = roots[node] = tmp_path / node
            Ledger(
                root,
                Scope(str(repo.namespace_id), str(repo.epoch), node, str(inc)),
                provision=True,
                chunk_limit=CHUNK,
            ).close()
            service = make_service(
                "storage",
                f"storage-{idx}",
                V2_DATA_DIR=str(root),
                NODE_ID=node,
                FAILURE_DOMAIN=f"domain-{idx}",
                V2_NODE_INCARNATION=str(inc),
            )
            service.env["V2_GRPC_BIND"] = f"127.0.0.1:{service.port}"
            services[f"storage-{idx}"] = service.start()
            repo.provision_node(
                node,
                inc,
                host="127.0.0.1",
                port=service.port,
                failure_domain=f"domain-{idx}",
                budget=256 * 1024**2,
            )
            repo.activate_node(
                node, inc, observed_namespace=repo.namespace_id, observed_epoch=repo.epoch
            )

        apis = []
        for idx in range(2):
            svc = make_service("api", f"api-{idx}").start()
            services[f"api-{idx}"] = svc
            apis.append(svc)

        internals = []
        for idx in range(2):
            svc = make_service("internal", f"internal-{idx}").start()
            services[f"internal-{idx}"] = svc
            internals.append(svc)

        transfers = []
        for idx in range(2):
            svc = make_service("transfer", f"transfer-{idx}")
            services[f"transfer-{idx}"] = svc
            transfers.append(svc)

        origin, internal, audit = stack.enter_context(ingress(apis, internals, transfers, tmp_path))
        for svc in transfers:
            svc.env.update(V2_API_URL=origin, V2_INTERNAL_URL=internal)
            svc.start()

        # Pre-populate worker keys so Sampler never observes dict size changes.
        services["worker-0"] = Runtime("worker", repo, tmp_path, "worker-0", module="v2_f5_service")
        services["worker-1"] = Runtime("worker", repo, tmp_path, "worker-1", module="v2_f5_service")

        def spawn_worker(label: str, **extra_env) -> Runtime:
            assert label in ("worker-0", "worker-1"), label
            svc = make_service("worker", label, **extra_env).start()
            services[label] = svc
            return svc

        def restart_storage(index: int) -> Storage:
            label = f"storage-{index}"
            node = f"node-{index}"
            old = services[label]
            old.close()
            svc = make_service(
                "storage",
                label,
                V2_DATA_DIR=str(roots[node]),
                NODE_ID=node,
                FAILURE_DOMAIN=f"domain-{index}",
                V2_NODE_INCARNATION=str(incarnations[node]),
            )
            svc.env["V2_GRPC_BIND"] = f"127.0.0.1:{svc.port}"
            svc.start()
            sql(
                repo,
                "UPDATE storage_nodes SET port=:port WHERE node_id=:node",
                port=svc.port,
                node=node,
            )
            services[label] = svc
            return svc

        sampler = _ProcessSampler(services, control)
        stack.callback(sampler.close)

        report["topology"] = {
            "storage": 3,
            "api": 2,
            "internal": 2,
            "transfer": 2,
            "workers_max": 2,
            "chunk_bytes": CHUNK,
            "rf": 2,
            "domains": 3,
        }
        try:
            yield dict(
                repo=repo,
                roots=roots,
                control=control,
                origin=origin,
                services=services,
                report=report,
                spawn_worker=spawn_worker,
                restart_storage=restart_storage,
            )
        finally:
            report["resources"] = sampler.snapshot()
            report["requests_count"] = len(audit.read_text().splitlines())
            report["worker_events"] = {
                lbl: events(control, lbl) for lbl in ("worker-0", "worker-1")
            }
            if destination := os.environ.get("V2_F5_REPORT_DIR"):
                target = Path(destination) / request.node.name
                target.mkdir(parents=True, exist_ok=True)
                (target / "report.json").write_text(json.dumps(report, indent=2))
                shutil.copyfile(tmp_path / "nginx.conf", target / "nginx.conf")
                for log in tmp_path.glob("*.log"):
                    shutil.copyfile(log, target / log.name)


def test_f5_node_failure_repair_rejoin_and_offline_delete_under_user_load(f5):
    repo = f5["repo"]
    roots = f5["roots"]
    control = f5["control"]
    origin = f5["origin"]
    services = f5["services"]
    report = f5["report"]

    f5["spawn_worker"]("worker-0")
    f5["spawn_worker"]("worker-1")

    # Wait for initial health poll across all 3 nodes so their 10s poll window starts.
    until(
        lambda: all(
            r["health_observed_at"] is not None and r["health_state"] == "ACTIVE"
            for r in sql(repo, "SELECT health_state,health_observed_at FROM storage_nodes")
        ),
        10,
    )

    data_keep = source(2 * CHUNK + 17, seed=1)  # 3 parts
    data_del = source(CHUNK + 19, seed=2)  # 2 parts
    file_keep = _upload_and_complete(origin, repo, data_keep, name="keep.bin")
    file_del = _upload_and_complete(origin, repo, data_del, name="offline-del.bin")

    # Verify initial RF=2 placement landed on node-0 and node-1 (ordered by node_id).
    keep_node0_allocs = sql(
        repo,
        """SELECT m.part_index,m.chunk_id,a.allocation_id,a.charged_bytes
        FROM manifest_parts m JOIN allocations a USING (chunk_id)
        WHERE m.version_id=:v AND a.node_id='node-0' ORDER BY m.part_index""",
        v=file_keep["version_id"],
    )
    assert len(keep_node0_allocs) == 3

    _set_phase(control, "node-outage-and-load")
    # Abruptly SIGKILL node-0 while running concurrent reads (immediate fallback before SUSPECTED).
    services["storage-0"].kill()

    with ThreadPoolExecutor(max_workers=3) as pool:
        read_futs = [pool.submit(download, origin, file_keep) for _ in range(3)]
        for fut in read_futs:
            res = fut.result(timeout=30)
            assert res["bytes"] == len(data_keep)
            assert res["sha256"] == hashlib.sha256(data_keep).hexdigest()

    # Once health polling marks node-0 SUSPECTED/DOWN, new uploads use surviving domains.
    until(
        lambda: (
            sql(repo, "SELECT health_state FROM storage_nodes WHERE node_id='node-0'")[0][
                "health_state"
            ]
            in ("SUSPECTED", "DOWN")
        ),
        20,
    )
    data_new = source(2 * CHUNK + 29, seed=3)
    file_new = _upload_and_complete(origin, repo, data_new, name="during-outage.bin")

    # Wait for real Worker health polling to detect node-0 DOWN (3 x 10s polls <= 45s)
    # AND automatic F2 repair of file_keep onto node-2.
    until(
        lambda: (
            sql(repo, "SELECT health_state FROM storage_nodes WHERE node_id='node-0'")[0][
                "health_state"
            ]
            == "DOWN"
        ),
        45,
    )
    until(
        lambda: all(
            len(
                sql(
                    repo,
                    """SELECT DISTINCT node_id FROM allocations
                    WHERE chunk_id=:c AND state='STORED' AND replica_health='VERIFIED'
                      AND node_id IN ('node-1','node-2')""",
                    c=row["chunk_id"],
                )
            )
            == 2
            for row in keep_node0_allocs
        ),
        30,
    )

    # Delete file_del while node-0 is DOWN: 202 tombstone, catalog/download 404, charge retained.
    del_resp = httpx.delete(f"{origin}/api/v2/files/{file_del['file_id']}", timeout=10)
    assert del_resp.status_code == 202 and del_resp.json()["cleanup_pending"] is True
    assert httpx.get(f"{origin}/api/v2/files/{file_del['file_id']}", timeout=10).status_code == 404
    assert (
        httpx.get(f"{origin}/api/v2/files/{file_del['file_id']}/download", timeout=10).status_code
        == 404
    )
    until(
        lambda: bool(
            sql(
                repo,
                "SELECT 1 FROM jobs WHERE kind='CLEANUP' "
                "AND target_id=:f AND last_error IS NOT NULL",
                f=file_del["file_id"],
            )
        ),
        15,
    )
    assert sql(repo, "SELECT charged_bytes FROM node_budgets WHERE node_id='node-0'")[0][
        "charged_bytes"
    ] >= len(data_keep) + len(data_del)

    # Mutate node-0 disk before restart:
    # - part 0 of file_keep: silent bit-rot on disk -> Ledger.recover() marks CORRUPT
    # - part 1 of file_keep: left intact -> VERIFIED
    # - part 2 of file_keep: removed from disk & SQLite -> MISSING via rejoin sweep
    _set_phase(control, "node-rejoin-and-cleanup")
    p0_aid = str(keep_node0_allocs[0]["allocation_id"])
    p2_aid = str(keep_node0_allocs[2]["allocation_id"])
    p0_file = roots["node-0"] / "chunks" / p0_aid
    p0_file.write_bytes(b"CORRUPT!" + p0_file.read_bytes()[8:])
    (roots["node-0"] / "chunks" / p2_aid).unlink()
    with closing(sqlite3.connect(roots["node-0"] / "ledger.sqlite3")) as conn:
        with conn:
            conn.execute("DELETE FROM allocations WHERE allocation_id=?", (p2_aid,))

    f5["restart_storage"](0)

    # Worker polls node-0, triggers F3 rejoin_node, and promotes node-0 -> ACTIVE.
    until(
        lambda: (
            sql(repo, "SELECT health_state FROM storage_nodes WHERE node_id='node-0'")[0][
                "health_state"
            ]
            == "ACTIVE"
        ),
        25,
    )
    assert (
        sql(repo, "SELECT replica_health FROM allocations WHERE allocation_id=:aid", aid=p0_aid)[0][
            "replica_health"
        ]
        == "CORRUPT"
    )
    assert (
        sql(
            repo,
            "SELECT replica_health FROM allocations WHERE allocation_id=:aid",
            aid=keep_node0_allocs[1]["allocation_id"],
        )[0]["replica_health"]
        == "VERIFIED"
    )
    assert (
        sql(repo, "SELECT replica_health FROM allocations WHERE allocation_id=:aid", aid=p2_aid)[0][
            "replica_health"
        ]
        == "MISSING"
    )

    # Offline CLEANUP finishes deleting file_del across all nodes including rejoined node-0.
    until(
        lambda: (
            sql(repo, "SELECT state FROM files WHERE file_id=:f", f=file_del["file_id"])[0]["state"]
            == "DELETED"
        ),
        35,
    )
    assert not sql(
        repo,
        "SELECT a.allocation_id FROM allocations a JOIN upload_parts p USING (chunk_id) "
        "WHERE p.upload_id=:u AND a.state!='RELEASED'",
        u=file_del["upload_id"],
    )

    # All surviving files read back cleanly and accounting invariants hold exactly.
    _verify_all_available_downloads(
        origin,
        {"keep": (file_keep, data_keep), "during_outage": (file_new, data_new)},
    )
    expected_charged = sum(
        r["charged_bytes"] for r in sql(repo, "SELECT charged_bytes FROM node_budgets")
    )
    accounting(repo, sessions=0, claims=0, charged=expected_charged)
    # keep had 3 chunks on node-0/1 + 3 repaired on node-2 = 3 x len(data_keep)
    # (including retained CORRUPT/MISSING), plus data_new = 2 x len(data_new).
    assert expected_charged == 3 * len(data_keep) + 2 * len(data_new)

    del_aids = {
        str(r["allocation_id"])
        for r in sql(
            repo,
            "SELECT a.allocation_id FROM allocations a JOIN upload_parts p USING (chunk_id) "
            "WHERE p.upload_id=:u",
            u=file_del["upload_id"],
        )
    }
    for root in roots.values():
        rows_by_aid = {r["allocation_id"]: r for r in local_rows(root)}
        for aid in del_aids:
            if aid in rows_by_aid:
                assert rows_by_aid[aid]["state"] == "DELETED"
                assert rows_by_aid[aid]["cleanup_complete"] == 1
            assert not (root / "chunks" / aid).exists()

    report["measurements"]["hwm_kib"] = _assert_bounded_hwm(services)
    report["measurements"]["worker_metrics"] = _worker_metrics(services)


def test_f5_worker_crash_scrub_fairness_and_budgets(f5):
    repo = f5["repo"]
    roots = f5["roots"]
    control = f5["control"]
    origin = f5["origin"]
    services = f5["services"]
    report = f5["report"]

    worker_env = dict(
        V2_WORKER_SLOTS="2",
        V2_WORKER_FINALIZE_SLOTS="1",
        V2_WORKER_JOBS_PER_KIND="2",
        V2_WORKER_SCRUB_INTERVAL_SECONDS="2.0",
        V2_WORKER_SCRUB_SCAN_SECONDS="0.2",
        V2_WORKER_REPAIR_SCAN_SECONDS="0.2",
        V2_WORKER_READ_BYTES_PER_SECOND=str(32 * 1024**2),
        V2_WORKER_SCRUB_BYTES_PER_SECOND=str(512 * 1024),  # throttled ~2s per 1 MiB chunk
    )
    w0 = f5["spawn_worker"]("worker-0", **worker_env)

    data_rot = source(CHUNK + 17, seed=10)
    data_scrub = source(CHUNK + 13, seed=11)
    data_del = source(CHUNK + 7, seed=12)

    file_rot = _upload_and_complete(origin, repo, data_rot, name="rot.bin")
    file_scrub = _upload_and_complete(origin, repo, data_scrub, name="scrub.bin")
    file_del = _upload_and_complete(origin, repo, data_del, name="del.bin")

    # Wait until at least one periodic SCRUB finishes naturally so automatic scrub is active.
    until(lambda: bool(sql(repo, "SELECT 1 FROM jobs WHERE kind='SCRUB' AND state='DONE'")), 20)

    # Set crash-hold hook on worker-0 at before_confirm, then bit-rot file_rot chunk 0 on node-0.
    _set_phase(control, "worker-crash-hold")
    atomic(control / "worker-0-hold.json", {"point": "before_confirm"})
    rot_alloc = sql(
        repo,
        """SELECT m.chunk_id,a.allocation_id
        FROM manifest_parts m JOIN allocations a USING (chunk_id)
        WHERE m.version_id=:v AND m.part_index=0 AND a.node_id='node-0'""",
        v=file_rot["version_id"],
    )[0]
    rot_path = roots["node-0"] / "chunks" / str(rot_alloc["allocation_id"])
    rot_path.write_bytes(b"SILENT-BITROT" + rot_path.read_bytes()[13:])

    # Wait until SCRUB detects CORRUPT -> REPAIR copies chunk to node-2 and holds at before_confirm.
    held_path = control / "worker-0-held.json"
    until(lambda: held_path.exists(), 30)
    held = json.loads(held_path.read_text())
    assert held["point"] == "before_confirm"

    running_repair = sql(
        repo,
        "SELECT job_id,fencing_token,payload FROM jobs WHERE kind='REPAIR' AND target_id=:c",
        c=rot_alloc["chunk_id"],
    )[0]
    repair_aid = UUID(running_repair["payload"]["allocation_id"])
    assert (
        sql(repo, "SELECT state FROM allocations WHERE allocation_id=:aid", aid=repair_aid)[0][
            "state"
        ]
        == "RESERVED"
    )
    before_node2_charge = sql(
        repo, "SELECT charged_bytes FROM node_budgets WHERE node_id='node-2'"
    )[0]["charged_bytes"]
    assert before_node2_charge >= CHUNK

    # Abruptly SIGKILL worker-0 mid-REPAIR while holding lease & reserved destination.
    _set_phase(control, "mixed-load-and-recovery")
    w0.kill()
    (control / "worker-0-hold.json").unlink(missing_ok=True)
    held_path.unlink(missing_ok=True)

    # Start 2 healthy Workers simultaneously to handle user traffic + scrub + crash recovery.
    f5["spawn_worker"]("worker-1", **worker_env)
    f5["spawn_worker"]("worker-0", **worker_env)

    # Run concurrent user workload while SCRUB continues at 256 KiB/s and crashed lease ticks down:
    # - 2 new uploads (FINALIZE must not be starved by throttled SCRUB)
    # - HTTP download of file_rot (must fallback cleanly from CORRUPT node-0 to node-1)
    # - DELETE of file_del (CLEANUP must finish without starvation)
    user_started = time.monotonic()
    data_u1 = source(2 * CHUNK + 11, seed=13)
    data_u2 = source(2 * CHUNK + 23, seed=14)
    with ThreadPoolExecutor(max_workers=3) as pool:
        f_u1 = pool.submit(_upload_and_complete, origin, repo, data_u1, name="u1.bin")
        f_u2 = pool.submit(_upload_and_complete, origin, repo, data_u2, name="u2.bin")
        f_read = pool.submit(download, origin, file_rot)
        file_u1 = f_u1.result(timeout=20)
        file_u2 = f_u2.result(timeout=20)
        read_res = f_read.result(timeout=20)
    user_elapsed = time.monotonic() - user_started
    assert read_res["sha256"] == hashlib.sha256(data_rot).hexdigest()

    del_resp = httpx.delete(f"{origin}/api/v2/files/{file_del['file_id']}", timeout=10)
    assert del_resp.status_code == 202
    until(
        lambda: (
            sql(repo, "SELECT state FROM files WHERE file_id=:f", f=file_del["file_id"])[0]["state"]
            == "DELETED"
        ),
        15,
    )

    # Wait for the 60s crashed REPAIR lease to expire and be reclaimed by a live Worker.
    until(
        lambda: (
            sql(
                repo,
                "SELECT state,fencing_token,attempts FROM jobs WHERE job_id=:j",
                j=running_repair["job_id"],
            )[0]["state"]
            == "DONE"
        ),
        85,
    )
    reclaimed = sql(
        repo,
        "SELECT fencing_token,attempts FROM jobs WHERE job_id=:j",
        j=running_repair["job_id"],
    )[0]
    assert reclaimed["fencing_token"] >= running_repair["fencing_token"] + 1
    assert reclaimed["attempts"] >= 2

    # Reclaimed repair reused the existing allocation (generation 2) without double-charging node-2.
    repaired_rows = sql(
        repo,
        "SELECT allocation_id,generation,state,replica_health FROM allocations "
        "WHERE chunk_id=:c AND node_id='node-2'",
        c=rot_alloc["chunk_id"],
    )
    assert len(repaired_rows) == 1
    assert repaired_rows[0]["allocation_id"] == repair_aid
    assert repaired_rows[0]["generation"] >= 2
    assert repaired_rows[0]["state"] == "STORED"
    assert repaired_rows[0]["replica_health"] == "VERIFIED"

    _verify_all_available_downloads(
        origin,
        {
            "rot": (file_rot, data_rot),
            "scrub": (file_scrub, data_scrub),
            "u1": (file_u1, data_u1),
            "u2": (file_u2, data_u2),
        },
    )

    expected_charged = 2 * (len(data_rot) + len(data_scrub) + len(data_u1) + len(data_u2)) + CHUNK
    accounting(repo, sessions=0, claims=0, charged=expected_charged)

    w_metrics = _worker_metrics(services)
    t_metrics = _transfer_metrics(services)
    assert len(w_metrics) == 2
    for label, row in w_metrics.items():
        assert row["max_executing"] <= 2, (label, row)
        assert row["max_resident_total"] <= 10, (label, row)
        assert all(v <= 2 for v in row["max_resident_by_kind"].values()), (label, row)

    report["measurements"].update(
        user_concurrent_seconds=user_elapsed,
        worker_metrics=w_metrics,
        transfer_metrics=t_metrics,
        hwm_kib=_assert_bounded_hwm(services),
    )


def test_f5_concurrent_delete_read_lease_and_repair_scrub_fencing(f5):
    repo = f5["repo"]
    roots = f5["roots"]
    control = f5["control"]
    origin = f5["origin"]
    services = f5["services"]
    report = f5["report"]

    worker_env = dict(
        V2_WORKER_SLOTS="2",
        V2_WORKER_FINALIZE_SLOTS="1",
        V2_WORKER_JOBS_PER_KIND="2",
        V2_WORKER_SCRUB_INTERVAL_SECONDS="1.5",
        V2_WORKER_SCRUB_SCAN_SECONDS="0.2",
        V2_WORKER_REPAIR_SCAN_SECONDS="0.2",
        V2_WORKER_READ_BYTES_PER_SECOND=str(32 * 1024**2),
        V2_WORKER_SCRUB_BYTES_PER_SECOND=str(8 * 1024**2),
    )
    f5["spawn_worker"]("worker-0", **worker_env)

    data = source(2 * CHUNK + 17, seed=21)
    target = _upload_and_complete(origin, repo, data, name="race.bin")

    # Hold worker-0 right before confirm_repair after scrub detects silent bit-rot on node-0.
    _set_phase(control, "delete-read-repair-race")
    atomic(control / "worker-0-hold.json", {"point": "before_confirm"})
    part0 = sql(
        repo,
        """SELECT m.chunk_id,a.allocation_id
        FROM manifest_parts m JOIN allocations a USING (chunk_id)
        WHERE m.version_id=:v AND m.part_index=0 AND a.node_id='node-0'""",
        v=target["version_id"],
    )[0]
    p0_path = roots["node-0"] / "chunks" / str(part0["allocation_id"])
    p0_path.write_bytes(b"RACE-CORRUPT" + p0_path.read_bytes()[12:])

    held_path = control / "worker-0-held.json"
    until(lambda: held_path.exists(), 25)

    # Start worker-1 so CLEANUP runs concurrently while worker-0 is paused in REPAIR.
    f5["spawn_worker"]("worker-1", **worker_env)

    # Start an active download reader and hold it inside chunk 1 so the read lease stays ACTIVE
    # across DELETE, CLEANUP's READ_LEASE_ACTIVE check, and REPAIR's confirm fence.
    (control / "hold-read").touch()
    reader_entered = Event()
    read_held_path = control / "read-held.json"
    with ThreadPoolExecutor(max_workers=1) as pool:
        reader_fut = pool.submit(download, origin, target, entered=reader_entered)
        try:
            assert reader_entered.wait(15)
            until(lambda: read_held_path.exists(), 15)
            assert len(sql(repo, "SELECT * FROM download_leases WHERE state='ACTIVE'")) == 1

            # Tombstone file while reader holds lease AND repair holds RESERVED/copied allocation.
            del_resp = httpx.delete(f"{origin}/api/v2/files/{target['file_id']}", timeout=10)
            assert del_resp.status_code == 202 and del_resp.json()["cleanup_pending"] is True

            until(
                lambda: bool(
                    sql(
                        repo,
                        "SELECT 1 FROM jobs WHERE kind='CLEANUP' AND target_id=:f "
                        "AND last_error='READ_LEASE_ACTIVE'",
                        f=target["file_id"],
                    )
                ),
                15,
            )

            # Unblock worker-0's in-flight REPAIR: confirm_repair must fence without resurrecting.
            (control / "worker-0-hold.json").unlink()
            until(
                lambda: (
                    sql(
                        repo,
                        "SELECT state FROM jobs WHERE kind='REPAIR' AND target_id=:c",
                        c=part0["chunk_id"],
                    )[0]["state"]
                    == "DONE"
                ),
                10,
            )
            assert (
                sql(repo, "SELECT state FROM files WHERE file_id=:f", f=target["file_id"])[0][
                    "state"
                ]
                == "DELETING"
            )
        finally:
            (control / "hold-read").unlink(missing_ok=True)
            (control / "worker-0-hold.json").unlink(missing_ok=True)

        # Finish the active reader -> exact bytes & SHA-256 despite concurrent tombstone/repair.
        reader_res = reader_fut.result(timeout=15)
        assert reader_res["bytes"] == len(data)
        assert reader_res["sha256"] == hashlib.sha256(data).hexdigest()

    # Wait for CLEANUP retry (10s backoff) to delete all allocations incl. repair destination.
    until(
        lambda: (
            sql(repo, "SELECT state FROM files WHERE file_id=:f", f=target["file_id"])[0]["state"]
            == "DELETED"
        ),
        25,
    )
    accounting(repo, sessions=0, claims=0, charged=0)
    assert not sql(repo, "SELECT 1 FROM allocations WHERE state!='RELEASED'")
    assert not sql(repo, "SELECT 1 FROM write_attempts WHERE state!='CLOSED'")
    for root in roots.values():
        assert not list((root / "chunks").iterdir())
        assert all(
            row["state"] == "DELETED" and row["cleanup_complete"] == 1 for row in local_rows(root)
        )

    report["measurements"]["hwm_kib"] = _assert_bounded_hwm(services)
    report["measurements"]["worker_metrics"] = _worker_metrics(services)
