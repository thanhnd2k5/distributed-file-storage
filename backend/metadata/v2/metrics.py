"""Dependency-free Prometheus text metrics and bounded ASGI instrumentation for V2."""

import logging
import os
import sys
import time
from collections import defaultdict
from threading import Lock

log = logging.getLogger(__name__)

HTTP_BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0)
BYTES_BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 15.0, 60.0)


def _escape(value):
    return str(value).replace("\\", "\\\\").replace("\n", "\\n").replace('"', '\\"')


def _labels(items):
    if not items:
        return ""
    joined = ",".join(f'{k}="{_escape(v)}"' for k, v in items)
    return "{" + joined + "}"


def _rss_bytes():
    """Sample current process RSS in bytes cleanly across Linux and Windows."""
    try:
        with open("/proc/self/statm", encoding="ascii") as handle:
            resident_pages = int(handle.read().split()[1])
        return resident_pages * os.sysconf("SC_PAGE_SIZE")
    except (OSError, ValueError, IndexError, AttributeError):
        try:
            import resource

            max_rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            return max_rss if sys.platform == "darwin" else max_rss * 1024
        except ImportError:
            if sys.platform == "win32":
                import ctypes
                from ctypes import wintypes

                class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
                    _fields_ = [
                        ("cb", wintypes.DWORD),
                        ("PageFaultCount", wintypes.DWORD),
                        ("PeakWorkingSetSize", ctypes.c_size_t),
                        ("WorkingSetSize", ctypes.c_size_t),
                        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
                        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
                        ("PagefileUsage", ctypes.c_size_t),
                        ("PeakPagefileUsage", ctypes.c_size_t),
                    ]

                counters = _PROCESS_MEMORY_COUNTERS()
                counters.cb = ctypes.sizeof(counters)
                proc = ctypes.windll.kernel32.GetCurrentProcess()
                if ctypes.windll.psapi.GetProcessMemoryInfo(
                    proc, ctypes.byref(counters), counters.cb
                ):
                    return int(counters.WorkingSetSize)
            return 0


def _route_label(scope):
    route = scope.get("route")
    path = getattr(route, "path", None)
    if path:
        return path
    return "/unmatched"


class _Histogram:
    def __init__(self, buckets):
        self.buckets = tuple(buckets)
        self.counts = defaultdict(lambda: [0] * len(self.buckets))
        self.sums = defaultdict(float)
        self.totals = defaultdict(int)

    def observe(self, key, value):
        counts = self.counts[key]
        for idx, bound in enumerate(self.buckets):
            if value <= bound:
                counts[idx] += 1
        self.sums[key] += value
        self.totals[key] += 1


class MetricsRegistry:
    """Thread-safe in-memory collector emitting Prometheus text format."""

    def __init__(self, role):
        self.role = role
        self._lock = Lock()
        self._counters = defaultdict(float)
        self._gauges = {}
        self._histograms = {
            "v2_http_request_duration_seconds": _Histogram(HTTP_BUCKETS),
            "v2_transfer_download_ttfb_seconds": _Histogram(HTTP_BUCKETS),
            "v2_transfer_rpc_duration_seconds": _Histogram(BYTES_BUCKETS),
            "v2_worker_job_duration_seconds": _Histogram(BYTES_BUCKETS),
        }
        self._dynamic_collectors = []

    def inc(self, name, amount=1, **labels):
        key = (name, tuple(sorted(labels.items())))
        with self._lock:
            self._counters[key] += amount

    def set_gauge(self, name, value, **labels):
        key = (name, tuple(sorted(labels.items())))
        with self._lock:
            self._gauges[key] = value

    def observe(self, name, value, **labels):
        key = tuple(sorted(labels.items()))
        with self._lock:
            self._histograms[name].observe(key, float(value))

    def register_collector(self, callback):
        with self._lock:
            self._dynamic_collectors.append(callback)

    def render(self):
        extra_gauges = []
        with self._lock:
            collectors = list(self._dynamic_collectors)
        for collector in collectors:
            try:
                extra_gauges.extend(collector() or ())
            except Exception:
                # Best-effort scrape callback; never break core health/metrics output.
                log.warning("V2 metrics collector failed", exc_info=True)

        lines = [
            "# HELP v2_service_info Static service role marker.",
            "# TYPE v2_service_info gauge",
            f'v2_service_info{{role="{_escape(self.role)}"}} 1',
            "# HELP process_resident_memory_bytes Resident memory size in bytes.",
            "# TYPE process_resident_memory_bytes gauge",
            f"process_resident_memory_bytes {_rss_bytes()}",
        ]
        with self._lock:
            counters = sorted(self._counters.items())
            gauges = dict(self._gauges)
            hist_snap = {
                name: (
                    hist.buckets,
                    {k: list(v) for k, v in hist.counts.items()},
                    dict(hist.sums),
                    dict(hist.totals),
                )
                for name, hist in self._histograms.items()
            }

        for name, labels, value in extra_gauges:
            gauges[(name, tuple(sorted(labels.items())))] = value

        seen_types = set()
        for (name, items), value in sorted(counters):
            if name not in seen_types:
                lines.append(f"# TYPE {name} counter")
                seen_types.add(name)
            lines.append(f"{name}{_labels(items)} {value:g}")

        for (name, items), value in sorted(gauges.items()):
            if name not in seen_types:
                lines.append(f"# TYPE {name} gauge")
                seen_types.add(name)
            lines.append(f"{name}{_labels(items)} {value:g}")

        for name, (buckets, counts, sums, totals) in sorted(hist_snap.items()):
            if not totals:
                continue
            lines.append(f"# TYPE {name} histogram")
            for items in sorted(totals):
                for bound, bucket_count in zip(buckets, counts[items]):
                    b_items = items + (("le", f"{bound:g}"),)
                    lines.append(f"{name}_bucket{_labels(b_items)} {bucket_count}")
                inf_items = items + (("le", "+Inf"),)
                lines.append(f"{name}_bucket{_labels(inf_items)} {totals[items]}")
                lines.append(f"{name}_sum{_labels(items)} {sums[items]:.6f}")
                lines.append(f"{name}_count{_labels(items)} {totals[items]}")

        return "\n".join(lines) + "\n"


class MetricsMiddleware:
    """Measure HTTP request count and latency without affecting body streaming."""

    def __init__(self, app, registry: MetricsRegistry):
        self.app = app
        self.registry = registry

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        path = scope.get("path", "")
        if path in ("/health/live", "/metrics"):
            return await self.app(scope, receive, send)
        started = time.monotonic()
        status = 500

        async def wrapped_send(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = int(message["status"])
            await send(message)

        try:
            await self.app(scope, receive, wrapped_send)
        finally:
            route = _route_label(scope)
            method = scope.get("method", "GET")
            elapsed = max(0.0, time.monotonic() - started)
            self.registry.inc(
                "v2_http_requests_total",
                role=self.registry.role,
                method=method,
                route=route,
                status=str(status),
            )
            self.registry.observe(
                "v2_http_request_duration_seconds",
                elapsed,
                role=self.registry.role,
                method=method,
                route=route,
            )
