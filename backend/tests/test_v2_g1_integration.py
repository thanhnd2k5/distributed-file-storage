"""Focused PostgreSQL, HTTP, Storage, and Worker integration tests for Milestone G1."""

from uuid import uuid4

import httpx
from test_v2_c2 import cluster as cluster
from test_v2_c3 import create, error, put, serve, until
from test_v2_c3 import http_cluster as http_cluster
from test_v2_d2 import available
from test_v2_d3 import api_http as api_http
from test_v2_d3 import public_only
from test_v2_metadata import foundation as foundation
from test_v2_metadata import sql

from metadata.v2.repository import execute
from metadata.v2.runtime import worker_app
from metadata.v2.worker import WorkerConfig


def _strict_public(value):
    public_only(value)
    if isinstance(value, dict):
        assert not ({"lease_owner", "fencing_token", "payload"} & value.keys())
        for child in value.values():
            _strict_public(child)
    elif isinstance(value, list):
        for child in value:
            _strict_public(child)


def test_observability_routes_validation_privacy_and_zero_locks(api_http):
    repo, http, public, internal, _, _ = api_http
    session = available(repo, b"hello-g1")

    for bad_path in (
        "/api/v2/nodes?extra=1",
        "/api/v2/cluster?extra=1",
        "/api/v2/jobs?unknown=1",
        "/api/v2/jobs?kind=BAD",
        "/api/v2/jobs?state=BAD",
        "/api/v2/jobs?limit=0",
        "/api/v2/jobs?limit=101",
        "/api/v2/jobs?limit=01",
        "/api/v2/jobs?kind=FINALIZE&kind=REPAIR",
        "/metrics?extra=1",
    ):
        error(http.get(public + bad_path), 422, "VALIDATION_ERROR")

    for route in ("/api/v2/nodes", "/api/v2/cluster", "/api/v2/jobs"):
        assert http.get(internal + route).status_code == 404

    # Add a pending job row to inspect jobs filtering and sanitized error text.
    target = uuid4()
    sql(
        repo,
        """INSERT INTO jobs (job_id,kind,dedup_key,target_id,payload,state,run_after,attempts,
        fencing_token,last_error) VALUES
        (:job,'REPAIR',:dedup,:target,'{"host":"secret","allocation_id":"hidden"}'::jsonb,
        'RETRY',clock_timestamp(),2,5,'STORAGE_UNAVAILABLE /secret/path')""",
        job=uuid4(),
        dedup=f"chunk:{target}",
        target=target,
    )

    nodes_res = http.get(public + "/api/v2/nodes")
    assert nodes_res.status_code == 200, nodes_res.text
    nodes = nodes_res.json()
    _strict_public(nodes)
    assert [n["node_id"] for n in nodes["nodes"]] == ["node-0", "node-1"]
    for node in nodes["nodes"]:
        assert node["health_state"] == "ACTIVE"
        assert node["incarnation_state"] == "ACTIVE"
        assert node["allocatable_bytes"] == 30
        assert node["charged_bytes"] == 8
        assert node["available_budget_bytes"] == 22
        assert node["stored_allocations"] == session["part_count"] == 3
        assert node["corrupt_allocations"] == 0
        assert node["missing_allocations"] == 0
        assert node["cleanup_pending_allocations"] == 0

    cluster_res = http.get(public + "/api/v2/cluster")
    assert cluster_res.status_code == 200, cluster_res.text
    cluster_body = cluster_res.json()
    _strict_public(cluster_body)
    assert cluster_body["cluster_mode"] == "ACTIVE"
    assert cluster_body["capacity"] == {
        "allocatable_bytes": 60,
        "charged_bytes": 16,
        "available_budget_bytes": 44,
        "reported_free_bytes": 0,
    }
    assert cluster_body["files"] == {
        "available": 1,
        "uploading": 0,
        "verifying": 0,
        "deleting": 0,
        "failed": 0,
        "total_available_bytes": 8,
    }
    assert cluster_body["nodes"] == {
        "total": 2,
        "active": 2,
        "suspected": 0,
        "down": 0,
        "quarantined": 0,
        "disabled": 0,
        "writable": 0,
        "configured_domains": 2,
        "active_domains": 2,
    }
    assert cluster_body["chunks"] == {
        "available_chunks": 3,
        "healthy_chunks": 3,
        "under_replicated_chunks": 0,
        "domain_degraded_chunks": 0,
        "unavailable_chunks": 0,
        "over_replicated_chunks": 0,
        "corrupt_allocations": 0,
        "missing_allocations": 0,
        "cleanup_pending_allocations": 0,
    }
    assert cluster_body["jobs"]["retry"] == 1
    assert cluster_body["jobs"]["backlog"] == 1
    assert cluster_body["jobs"]["by_kind"]["REPAIR"]["retry"] == 1

    jobs = http.get(public + "/api/v2/jobs?kind=REPAIR&state=RETRY&limit=10").json()
    _strict_public(jobs)
    assert len(jobs["items"]) == 1
    item = jobs["items"][0]
    assert item["target_id"] == str(target)
    assert item["attempts"] == 2
    assert item["last_error"] == "STORAGE_UNAVAILABLE"

    # Zero-lock guarantee: holding FOR UPDATE on control/nodes/files must NOT block reads.
    with repo.engine.begin() as blocker:
        execute(blocker, f'SET LOCAL search_path TO "{repo.schema}"')
        execute(blocker, "SELECT * FROM cluster_control WHERE singleton=1 FOR UPDATE")
        execute(blocker, "SELECT * FROM storage_nodes FOR UPDATE")
        execute(
            blocker,
            "SELECT * FROM files WHERE file_id=:fid FOR UPDATE",
            fid=session["file_id"],
        )
        assert http.get(public + "/api/v2/nodes").status_code == 200
        assert http.get(public + "/api/v2/cluster").status_code == 200
        assert http.get(public + "/api/v2/jobs").status_code == 200


def test_cluster_chunk_health_transitions_and_recovering_mode(api_http):
    repo, http, public, _, _, _ = api_http
    available(repo, b"abc")

    # 1) One node goes DOWN -> under-replicated.
    sql(repo, "UPDATE storage_nodes SET health_state='DOWN' WHERE node_id='node-0'")
    chunks = http.get(public + "/api/v2/cluster").json()["chunks"]
    assert chunks["available_chunks"] == 1
    assert chunks["under_replicated_chunks"] == 1
    assert chunks["healthy_chunks"] == 0

    # 2) Same failure domain across both active replicas -> domain degraded.
    sql(repo, "UPDATE storage_nodes SET health_state='ACTIVE' WHERE node_id='node-0'")
    sql(repo, "UPDATE allocations SET failure_domain_snapshot='domain-0'")
    chunks = http.get(public + "/api/v2/cluster").json()["chunks"]
    assert chunks["domain_degraded_chunks"] == 1
    assert chunks["healthy_chunks"] == 0

    # 3) All replicas corrupted -> unavailable + corrupt allocation counter.
    sql(repo, "UPDATE allocations SET replica_health='CORRUPT'")
    chunks = http.get(public + "/api/v2/cluster").json()["chunks"]
    assert chunks["unavailable_chunks"] == 1
    assert chunks["corrupt_allocations"] == 2

    # 4) RECOVERING mode still reports mode='RECOVERING' cleanly without blocking.
    sql(repo, "UPDATE cluster_control SET mode='RECOVERING' WHERE singleton=1")
    assert http.get(public + "/api/v2/cluster").json()["cluster_mode"] == "RECOVERING"

    # 5) Epoch mismatch still returns 503 RECOVERY_REQUIRED.
    sql(repo, "UPDATE cluster_control SET recovery_epoch=:epoch", epoch=uuid4())
    error(http.get(public + "/api/v2/cluster"), 503, "RECOVERY_REQUIRED")


def test_per_role_metrics_on_real_upload_download_and_worker(http_cluster):
    repo, _, public, internal, transfer, _, _ = http_cluster
    w_cfg = WorkerConfig(
        slots=2,
        poll_seconds=0.05,
        repair_scan_seconds=60.0,
        scrub_scan_seconds=60.0,
    )
    with serve(worker_app(repo, w_cfg)) as worker_url, httpx.Client(timeout=5) as http:
        payload = b"abc"
        session = create(public, payload)
        put_res = put(transfer, session["upload_id"], 0, payload, chunked=True)
        assert put_res.status_code == 200, put_res.text

        comp = http.post(f"{public}/api/v2/uploads/{session['upload_id']}/complete", json={})
        assert comp.status_code == 202, comp.text

        until(
            lambda: (
                http.get(f"{public}/api/v2/files/{session['file_id']}").json()["state"]
                == "AVAILABLE"
            ),
            seconds=10,
        )

        # Full GET + Range GET via Transfer.
        full = http.get(f"{transfer}/api/v2/files/{session['file_id']}/download")
        assert full.status_code == 200
        assert full.content == payload
        part = http.get(
            f"{transfer}/api/v2/files/{session['file_id']}/download",
            headers={"Range": "bytes=0-1"},
        )
        assert part.status_code == 206
        assert part.content == payload[:2]

        # Wait for worker health poll counter to record at least one poll.
        until(
            lambda: "v2_worker_health_polls_total" in http.get(worker_url + "/metrics").text,
            seconds=10,
        )

        api_m = http.get(public + "/metrics")
        int_m = http.get(internal + "/metrics")
        trn_m = http.get(transfer + "/metrics")
        wrk_m = http.get(worker_url + "/metrics")

        for res in (api_m, int_m, trn_m, wrk_m):
            assert res.status_code == 200
            assert res.headers["content-type"].startswith("text/plain; version=0.0.4")
            assert "process_resident_memory_bytes " in res.text

        assert 'v2_service_info{role="api"} 1' in api_m.text
        assert 'v2_cluster_files{state="available"} 1' in api_m.text
        assert 'v2_cluster_chunks{status="healthy"} 1' in api_m.text
        assert "v2_http_requests_total" in api_m.text

        assert 'v2_service_info{role="internal"} 1' in int_m.text
        assert "v2_cluster_files" not in int_m.text

        assert 'v2_service_info{role="transfer"} 1' in trn_m.text
        assert f"v2_transfer_upload_bytes_total {len(payload)}" in trn_m.text
        assert 'v2_transfer_upload_parts_total{status="ok"} 1' in trn_m.text
        assert 'v2_transfer_rpc_duration_seconds_count{op="StoreChunk",status="ok"} 2' in trn_m.text
        assert f"v2_transfer_download_bytes_total {len(payload) + 2}" in trn_m.text
        assert 'v2_transfer_download_requests_total{status="200"} 1' in trn_m.text
        assert 'v2_transfer_download_requests_total{status="206"} 1' in trn_m.text
        assert "v2_transfer_download_ttfb_seconds_count 2" in trn_m.text

        assert 'v2_service_info{role="worker"} 1' in wrk_m.text
        assert 'v2_worker_jobs_total{kind="FINALIZE",outcome="done"} 1' in wrk_m.text
        assert 'v2_worker_job_duration_seconds_count{kind="FINALIZE"} 1' in wrk_m.text
        assert f"v2_worker_read_bytes_total {len(payload)}" in wrk_m.text
        assert 'v2_worker_health_polls_total{outcome="reachable"}' in wrk_m.text
