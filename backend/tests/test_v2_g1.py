"""Targeted unit tests for V2 G1 observability helpers, metrics, and admission gating."""

import asyncio
from contextlib import nullcontext
from types import SimpleNamespace
from uuid import uuid4

import pytest
import v2_storage_pb2 as pb
from starlette.requests import Request

from metadata.v2.metrics import MetricsMiddleware, MetricsRegistry
from metadata.v2.observability import _safe_error, _strict_limit, _strict_query, list_jobs
from metadata.v2.runtime import Admission, Limits, app_factory
from scripts import bootstrap_v2_cluster
from transfer.v2.download import DownloadResponse, Downloads


def _make_request(query: bytes = b""):
    return Request({"type": "http", "method": "GET", "path": "/api/v2/jobs", "query_string": query})


def test_metrics_registry_prometheus_format_escaping_and_histograms():
    reg = MetricsRegistry("transfer")
    reg.inc("v2_transfer_upload_bytes_total", 1024)
    reg.inc("v2_transfer_upload_bytes_total", 512)
    reg.inc("v2_http_requests_total", role="transfer", route='/api/"test"\n', status="200")
    reg.set_gauge("v2_transfer_active_streams", 2, direction="upload")
    reg.set_gauge("v2_transfer_active_streams", 1, direction="upload")
    reg.observe("v2_transfer_download_ttfb_seconds", 0.008)
    reg.observe("v2_transfer_download_ttfb_seconds", 0.5)
    reg.register_collector(lambda: [("v2_dynamic_ok", {"k": "v"}, 7)])
    reg.register_collector(lambda: (_ for _ in ()).throw(RuntimeError("boom")))

    text = reg.render()
    assert 'v2_service_info{role="transfer"} 1' in text
    assert "# TYPE process_resident_memory_bytes gauge" in text
    assert "v2_transfer_upload_bytes_total 1536" in text
    expected_req = (
        'v2_http_requests_total{role="transfer",route="/api/\\"test\\"\\n",status="200"} 1'
    )
    assert expected_req in text
    assert 'v2_transfer_active_streams{direction="upload"} 1' in text
    assert 'v2_transfer_download_ttfb_seconds_bucket{le="0.005"} 0' in text
    assert 'v2_transfer_download_ttfb_seconds_bucket{le="0.01"} 1' in text
    assert 'v2_transfer_download_ttfb_seconds_bucket{le="0.5"} 2' in text
    assert 'v2_transfer_download_ttfb_seconds_bucket{le="+Inf"} 2' in text
    assert "v2_transfer_download_ttfb_seconds_sum 0.508000" in text
    assert "v2_transfer_download_ttfb_seconds_count 2" in text
    assert 'v2_dynamic_ok{k="v"} 7' in text


def test_strict_query_limit_and_error_sanitization():
    assert _strict_query(_make_request(b"kind=REPAIR&limit=10"), {"kind", "state", "limit"}) == {
        "kind": "REPAIR",
        "limit": "10",
    }
    for bad in (b"unknown=1", b"kind=REPAIR&kind=SCRUB"):
        with pytest.raises(ValueError):
            _strict_query(_make_request(bad), {"kind", "state", "limit"})

    assert _strict_limit(None) == 50
    assert _strict_limit("100") == 100
    for bad in ("0", "-1", "01", "101", "true", "1.5", "abc"):
        with pytest.raises(ValueError):
            _strict_limit(bad)

    assert _safe_error(None) is None
    assert _safe_error("   ") is None
    assert _safe_error("STORAGE_UNAVAILABLE at /var/lib/secret") == "STORAGE_UNAVAILABLE"


def test_admission_metrics_gate_and_rejection_tracking():
    async def run():
        reg = MetricsRegistry("api")

        class State:
            closing = False
            metrics = reg

        started = asyncio.Event()
        release = asyncio.Event()

        async def app(scope, receive, send):
            if scope["path"] == "/metrics":
                started.set()
                await release.wait()
            elif scope["path"] == "/hold":
                await release.wait()
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": b"ok", "more_body": False})

        mw = Admission(MetricsMiddleware(app, reg), limit=4, state=State(), reserve=1)

        async def call(path, method="GET", *, matched=True):
            statuses = []

            async def send(msg):
                if msg["type"] == "http.response.start":
                    statuses.append(msg["status"])

            scope = {"type": "http", "method": method, "path": path, "headers": []}
            if matched:
                scope["route"] = SimpleNamespace(path=path)
            await mw(scope, None, send)
            return statuses[0]

        # Saturate the "new" lane (limit 4, reserve 1 -> max 3 concurrent new requests).
        held = [asyncio.create_task(call("/hold")) for _ in range(3)]
        await asyncio.sleep(0.02)
        assert await call("/api/v2/cluster") == 429

        # Unmatched probes must collapse to /unmatched instead of creating high-cardinality labels.
        async def missing_app(scope, receive, send):
            await send({"type": "http.response.start", "status": 404, "headers": []})
            await send({"type": "http.response.body", "body": b"nope", "more_body": False})

        probe_mw = MetricsMiddleware(missing_app, reg)
        for probe in ("/probe-a", "/probe-b"):
            await probe_mw(
                {"type": "http", "method": "GET", "path": probe, "headers": []},
                None,
                lambda _msg: asyncio.sleep(0),
            )

        # /metrics remains reachable via its dedicated bounded gate even when new-work is full.
        m_tasks = [asyncio.create_task(call("/metrics")) for _ in range(4)]
        await started.wait()
        await asyncio.sleep(0.02)
        assert await call("/metrics") == 429

        release.set()
        assert await asyncio.gather(*held) == [200, 200, 200]
        assert await asyncio.gather(*m_tasks) == [200, 200, 200, 200]
        rendered = reg.render()
        assert 'v2_admission_rejected_total{lane="new"} 1' in rendered
        assert (
            'v2_http_requests_total{method="GET",role="api",route="/hold",status="200"} 3'
            in rendered
        )
        assert (
            'v2_http_requests_total{method="GET",role="api",route="/unmatched",status="404"} 2'
            in rendered
        )
        assert "/probe-a" not in rendered
        assert "/probe-b" not in rendered

    asyncio.run(run())


def test_transfer_app_factory_registers_single_admission(monkeypatch):
    monkeypatch.setenv("V2_SERVICE_ROLE", "transfer")
    monkeypatch.setenv("V2_API_URL", "http://127.0.0.1:8080")
    monkeypatch.setenv("V2_INTERNAL_URL", "http://127.0.0.1:8081")
    monkeypatch.setenv("V2_RECOVERY_EPOCH", str(uuid4()))

    app = app_factory()
    admission_layers = [m for m in app.user_middleware if m.cls is Admission]
    assert len(admission_layers) == 1
    assert app.state.closing is False


def test_list_jobs_rejects_bool_and_invalid_limits():
    for bad in (True, False, 0, -1, 101, "10", 1.5):
        with pytest.raises(ValueError, match="Invalid job limit"):
            list_jobs(None, limit=bad)


def test_bootstrap_verify_node_health_rejects_domain_writable_or_recovery(monkeypatch):
    ns, epoch, inc = uuid4(), uuid4(), uuid4()
    scope = pb.NodeScope(
        namespace_id=str(ns),
        recovery_epoch=str(epoch),
        node_id="node-1",
        node_incarnation=str(inc),
    )

    def stub_with(response):
        monkeypatch.setattr(bootstrap_v2_cluster.grpc, "insecure_channel", lambda _: nullcontext())
        monkeypatch.setattr(
            bootstrap_v2_cluster.rpc,
            "StorageServiceStub",
            lambda _: SimpleNamespace(HealthCheck=lambda req, timeout: response),
        )

    ok_res = pb.HealthCheckResponse(
        scope=scope, failure_domain="machine_A", writable=True, recovery_required=False
    )
    stub_with(ok_res)
    bootstrap_v2_cluster._verify_node_health(
        "127.0.0.1",
        50061,
        namespace_id=ns,
        epoch=epoch,
        node_id="node-1",
        incarnation=inc,
        domain="machine_A",
        timeout=0.5,
    )

    for bad_res in (
        pb.HealthCheckResponse(
            scope=scope, failure_domain="wrong_domain", writable=True, recovery_required=False
        ),
        pb.HealthCheckResponse(
            scope=scope, failure_domain="machine_A", writable=False, recovery_required=False
        ),
        pb.HealthCheckResponse(
            scope=scope, failure_domain="machine_A", writable=True, recovery_required=True
        ),
    ):
        stub_with(bad_res)
        with pytest.raises(RuntimeError, match="Health/scope/domain check failed"):
            bootstrap_v2_cluster._verify_node_health(
                "127.0.0.1",
                50061,
                namespace_id=ns,
                epoch=epoch,
                node_id="node-1",
                incarnation=inc,
                domain="machine_A",
                timeout=0.05,
            )


def test_downloads_active_callback_ignores_rejected_streams():
    recorded = []
    downloads = Downloads(None, Limits(), on_active_change=recorded.append)
    downloads.stopping = True
    req = Request({"type": "http", "method": "GET", "path": "/", "headers": []})
    resp = DownloadResponse(downloads, req, str(uuid4()))

    async def send(_msg):
        return None

    asyncio.run(resp({"type": "http"}, lambda: asyncio.sleep(0), send))
    assert recorded == []
