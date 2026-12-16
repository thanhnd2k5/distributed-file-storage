"""User uploads in the dashboard: stage files, then publish them as the next version.

Routes (wired in :mod:`fleetcast.dashboard.server`; sim and live mode):

* ``PUT /api/upload/files/{name}`` – the raw request body is the file;
* ``GET /api/upload`` – what is staged and the kind it would become;
* ``DELETE /api/upload`` – clear the staging area;
* ``POST /api/upload/publish`` – ``{notes, kind?, descriptions?: {file: text}}``:
  build the package (:mod:`fleetcast.upload`) and publish it on the fleet (sim: the
  fleet in this process; live: the deployed one, signed with the operator key the
  dashboard holds). It then goes through the trial room and the validator like any
  release, with whatever judge is active (the paid judge is never switched on here).

No multipart parsing (no extra dependency): one request per file. Sizes are
capped (``FILE_LIMIT`` per file, ``TOTAL_LIMIT`` per upload): the staging area is
held in the dashboard's memory.
"""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import HTTPException, Request

from fleetcast.config import MIB
from fleetcast.package import package_from_bytes
from fleetcast.upload import UploadError, build_package, check_name, detect, file_kind

FILE_LIMIT = 32 * MIB
TOTAL_LIMIT = 64 * MIB
MAX_FILES = 200


def _mb(n: int) -> str:
    return f"{n / MIB:g} MB"



KIND_LABELS = {"model": "mô hình", "container": "ảnh container", "images": "bộ ảnh", "files": "bộ file"}

class Uploads:
    """The staging area of one dashboard backend."""

    def __init__(self, sim: bool = True):
        self.sim = sim
        self.staged: dict[str, bytes] = {}
        self.kinds: dict[str, str] = {}
        self.last: dict[str, Any] | None = None
        self.lock = asyncio.Lock()

    # ------------------------------------------------------------ status --
    def frame(self) -> dict[str, Any]:
        return {"staged": [{"name": n, "size": len(d), "kind": self.kinds[n]}
                           for n, d in sorted(self.staged.items())],
                "kind": detect(self.kinds), "last": self.last}

    def status(self) -> dict[str, Any]:
        return {**self.frame(), "available": True,
                "limits": {"file_bytes": FILE_LIMIT, "total_bytes": TOTAL_LIMIT, "files": MAX_FILES}}

    # ----------------------------------------------------------- staging --
    async def put(self, name: str, request: Request) -> dict[str, Any]:
        try:
            name = check_name(name)
        except UploadError as exc:
            raise HTTPException(400, str(exc)) from exc
        if name not in self.staged and len(self.staged) >= MAX_FILES:
            raise HTTPException(400, f"tối đa {MAX_FILES} file mỗi lần tải lên")
        others = sum(len(d) for n, d in self.staged.items() if n != name)
        declared = int(request.headers.get("content-length") or 0)
        too_big = (f"{name}: vượt giới hạn {_mb(FILE_LIMIT)} mỗi file và {_mb(TOTAL_LIMIT)} mỗi lần tải "
                   "lên (vùng chờ nằm trong bộ nhớ của dashboard)")
        if declared > FILE_LIMIT or others + declared > TOTAL_LIMIT:
            raise HTTPException(413, too_big)
        parts, size = [], 0
        async for piece in request.stream():
            size += len(piece)
            if size > FILE_LIMIT or others + size > TOTAL_LIMIT:
                raise HTTPException(413, too_big)
            parts.append(piece)
        if not size:
            raise HTTPException(400, f"{name}: file rỗng")
        data = b"".join(parts)
        kind = await asyncio.to_thread(file_kind, name, data)
        self.staged[name] = data
        self.kinds[name] = kind
        return {"ok": True, "name": name, "size": size, "file_kind": kind, **self.status()}

    def clear(self) -> dict[str, Any]:
        self.staged.clear()
        self.kinds.clear()
        return {"ok": True, **self.status()}

    # ----------------------------------------------------------- publish --
    async def publish(self, stage, body: dict[str, Any]) -> dict[str, Any]:
        """``stage`` is the dashboard backend: its operator API (``op_view``, ``op_publish``) works
        the same on the sim fleet and on a deployed one."""
        from fleetcast.dashboard.server import in_flight_of, latest_of
        from fleetcast.validator import manifest_of

        if stage.scene_task and not stage.scene_task.done():
            raise HTTPException(409, f"cảnh {stage.scene.get('n')} đang chạy: chờ cảnh xong rồi tải lên")
        notes = str(body.get("notes") or "").strip()
        if not notes:
            raise HTTPException(400, "cần ghi chú phát hành: giám khảo so thay đổi với ghi chú")
        descriptions = body.get("descriptions") or {}
        if not isinstance(descriptions, dict):
            raise HTTPException(400, "descriptions phải là {tên file: mô tả}")
        kind = body.get("kind") or None
        if not self.staged:
            raise HTTPException(400, "chưa có file nào trong vùng chờ")
        async with self.lock, stage.op_lock:
            await stage.op_ready()
            stage.op_signer()  # no key: fail before building anything
            view = await stage.op_view()
            flying = in_flight_of(view)
            if flying:
                raise HTTPException(409, f"v{flying} đang thử hoặc đang chốt: chờ xong, hoặc thu hồi nó, "
                                         "rồi tải lên")
            staged = dict(self.staged)
            try:
                kind, files = await asyncio.to_thread(
                    build_package, staged, kind, {str(k): str(v) for k, v in descriptions.items()})
            except UploadError as exc:
                raise HTTPException(400, str(exc)) from exc
            version = latest_of(view) + 1
            package = await asyncio.to_thread(package_from_bytes, version, f"v{version}", files,
                                              stage.current_spec().chunk_size)
            current = int(view.get("current") or 0)
            old = manifest_of(view, current) if current else None
            current_kind = str((old or {}).get("package_kind") or "model") if current else None
            label = KIND_LABELS.get(kind, kind)
            stage.begin_trace(f"Phát hành v{version} ({label} tải lên): {notes}", version, "release",
                              head=f"Phát hành v{version} ({label})")
            try:
                result = await stage.op_publish(package, notes)
            except HTTPException as exc:
                stage.trace_note(str(exc.detail), "Phát hành không thành")
                raise
            if not current:
                note = "Đội máy chưa chạy bản nào: không có bản cũ để so, mọi thứ là mới."
            elif current_kind != kind:
                note = (f"Đội máy đang chạy {KIND_LABELS.get(current_kind, current_kind)} v{current}; "
                        f"bản tải lên là {label} nên không có bản cũ cùng loại để so: mọi thứ là mới.")
            else:
                note = f"So với {label} v{current} đang chạy."
            warning = ""
            if kind == "images" and stage.active_judge_kind() == "sim":
                warning = ("Giám khảo giả lập (sim-remote) chỉ đọc được hình vẽ demo. Với ảnh thật, "
                           "hãy chọn giám khảo Claude; nếu không, bản này không có phán quyết và ở lại "
                           "phòng thử.")
            self.last = {"version": version, "kind": kind, "notes": notes, "files": sorted(staged),
                         "bytes": package.manifest["total_bytes"], "raft_index": result.raft_index,
                         "previous": {"version": current, "kind": current_kind}, "note": note,
                         "judge": stage.judge_name(), "warning": warning}
            self.staged.clear()
            self.kinds.clear()
            return {"ok": True, **self.last}
