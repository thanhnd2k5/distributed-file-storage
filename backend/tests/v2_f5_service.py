"""F5-only observation and crash-hold entrypoint around unchanged production services."""

import asyncio
import json
import os
import time
from pathlib import Path
from threading import Lock

import uvicorn

from metadata.v2.runtime import app_factory

ROOT = Path(os.environ["V2_F5_CONTROL"])
LABEL = os.environ["V2_F5_LABEL"]


def _atomic_json(path: Path, payload: dict) -> None:
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(payload))
    tmp.replace(path)


def _append_event(kind: str, **values) -> None:
    phase_path = ROOT / "phase"
    phase = phase_path.read_text() if phase_path.exists() else "unknown"
    with (ROOT / f"{LABEL}.jsonl").open("a") as log:
        log.write(json.dumps(dict(kind=kind, at=time.monotonic(), phase=phase, **values)) + "\n")


def _serve_http() -> None:
    app = app_factory()
    lock = Lock()
    stats = {
        "pid": os.getpid(),
        "role": os.environ["V2_SERVICE_ROLE"],
        "ticks": 0,
        "max_resident_total": 0,
        "max_executing": 0,
        "max_resident_by_kind": {},
        "hooks": {},
        "max_downloads": 0,
        "max_uploads": 0,
        "read_chunks": 0,
    }

    if hasattr(app.state, "transfer"):
        transfer = app.state.transfer
        original_read = transfer.downloads.read_chunk

        async def tracked_read(part, buffer):
            if part.get("part_index") == 1 and (ROOT / "hold-read").exists():
                _atomic_json(ROOT / "read-held.json", {"part_index": 1, "pid": os.getpid()})
                while (ROOT / "hold-read").exists() and not transfer.downloads.stopping:
                    await asyncio.sleep(0.02)
            with lock:
                stats["read_chunks"] += 1
                stats["max_downloads"] = max(stats["max_downloads"], len(transfer.downloads.active))
                stats["max_uploads"] = max(stats["max_uploads"], len(transfer.active))
            await original_read(part, buffer)

        transfer.downloads.read_chunk = tracked_read

    if hasattr(app.state, "worker"):
        worker = app.state.worker
        original_tick = worker.tick
        hold_file = ROOT / f"{LABEL}-hold.json"
        held_file = ROOT / f"{LABEL}-held.json"

        def tracked_tick():
            original_tick()
            by_kind = {}
            for kind, _ in worker.resident.values():
                by_kind[kind] = by_kind.get(kind, 0) + 1
            with lock:
                stats["ticks"] += 1
                stats["max_resident_total"] = max(stats["max_resident_total"], len(worker.resident))
                stats["max_executing"] = max(stats["max_executing"], len(worker.futures))
                for kind, count in by_kind.items():
                    stats["max_resident_by_kind"][kind] = max(
                        stats["max_resident_by_kind"].get(kind, 0), count
                    )

        def worker_hook(point: str):
            with lock:
                stats["hooks"][point] = stats["hooks"].get(point, 0) + 1
            _append_event("hook", point=point, pid=os.getpid())
            if hold_file.exists():
                try:
                    target = json.loads(hold_file.read_text()).get("point")
                except (OSError, json.JSONDecodeError):
                    target = None
                if target == point:
                    _atomic_json(held_file, {"point": point, "pid": os.getpid(), "at": time.time()})
                    while hold_file.exists() and not worker.stopping.is_set():
                        time.sleep(0.02)

        worker.tick = tracked_tick
        worker.hook = worker_hook

    @app.get("/_f5/metrics")
    async def metrics():
        with lock:
            return json.loads(json.dumps(stats))

    class Server(uvicorn.Server):
        def handle_exit(self, sig, frame):
            app.state.closing = True
            if hasattr(app.state, "transfer"):
                app.state.transfer.stopping = True
            if hasattr(app.state, "worker"):
                app.state.worker.stopping.set()
            super().handle_exit(sig, frame)

    Server(
        uvicorn.Config(
            app,
            host="127.0.0.1",
            port=int(os.environ["V2_PORT"]),
            log_level="warning",
            timeout_graceful_shutdown=3,
        )
    ).run()


if __name__ == "__main__":
    if os.environ["V2_SERVICE_ROLE"] == "storage":
        from storage.v2.server import main as storage_main

        storage_main()
    else:
        _serve_http()
