"""``POST /api/upload/package``: one .zip of the assistant's files becomes the next release.

The operator drags a zip onto the console. It may hold only these members (``ALLOWED``)::

    model/prompt.txt   data/prices.json   eval/cases.json   model/weights.bin   model/layers.json

Members the zip leaves out are taken from the current version (read back from the origins,
every chunk re-hashed), so a zip with only ``data/prices.json`` is a price change. The merged
files are cut into the fleet's fixed-size chunks; chunks the current version already has are
"reused" (the machines hold them and nothing re-sends them). The package is then published
exactly like every other release (upload to W = 2 origins, manifest signed by the operator and
written through Raft), so it goes through the trial room and the validator.

Safety: the request body is capped (``MAX_BODY``) and spooled to a temporary file, never written
anywhere else; nothing is extracted to disk: members are read into memory with a running byte
count (``MAX_TOTAL`` over all members, whatever the zip claims), names are checked before any
read (no absolute path, no ``..``, no backslash, no drive letter, no duplicate), encrypted
members are refused. No multipart dependency: the small streaming parser below reads the form.

Errors come back as ``{ok: false, error: {code, message}}`` with a plain Vietnamese message.
"""

from __future__ import annotations

import asyncio
import json
import re
import tempfile
import time
import zipfile
from collections.abc import AsyncIterator
from typing import IO, Any

from fleetcast.config import MIB
from fleetcast.demo_data import format_price
from fleetcast.evalset import EvalSetError, parse_eval_set

PROMPT, PRICES, EVAL, WEIGHTS, LAYERS = ("model/prompt.txt", "data/prices.json", "eval/cases.json",
                                         "model/weights.bin", "model/layers.json")
ALLOWED = (PROMPT, PRICES, EVAL, WEIGHTS, LAYERS)
REQUIRED = (PROMPT, PRICES, EVAL)  # after merging with the current version
PLANS = ("basic", "pro", "team")
OPTIONAL_PLANS = ("max",)  # added by the built-in "Bản lọt lưới" and kept by the releases after it
MAX_TOTAL = 512 * MIB  # all members together, uncompressed
MAX_BODY = MAX_TOTAL + 4 * MIB  # the request (a stored zip is a little larger than its members)
MAX_FIELD = 64 * 1024  # a text form field (notes)
SPOOL = 32 * MIB  # the zip stays in memory up to this, then goes to a temporary file
JUNK = re.compile(r"(^|/)(__MACOSX/|\.DS_Store$|Thumbs\.db$|desktop\.ini$)")
UPLOAD_SHOWN = 120.0  # s the finished upload stays in frame["upload"]


class UploadProblem(Exception):
    """A refused upload: ``code`` for programs, ``message`` (Vietnamese) for people."""

    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status

    def body(self) -> dict[str, Any]:
        return {"ok": False, "error": {"code": self.code, "message": self.message}}


def _mb(n: float) -> str:
    return f"{n / MIB:.0f} MB"


# ------------------------------------------------------------------ multipart --
def boundary_of(content_type: str) -> bytes:
    match = re.search(r'boundary=(?:"([^"]+)"|([^;\s]+))', content_type or "", re.IGNORECASE)
    if not match:
        raise UploadProblem("BAD_FORM", "Yêu cầu không phải form multipart có trường 'file'.")
    value = (match.group(1) or match.group(2)).encode("latin-1", errors="replace")
    if not 1 <= len(value) <= 200:
        raise UploadProblem("BAD_FORM", "Ranh giới form multipart không hợp lệ.")
    return value


def _disposition(headers: bytes) -> tuple[str, str | None]:
    text = headers.decode("utf-8", errors="replace")
    line = next((h for h in text.split("\r\n") if h.lower().startswith("content-disposition:")), "")
    name = re.search(r';\s*name="([^"]*)"', line)
    filename = re.search(r';\s*filename="([^"]*)"', line)
    return (name.group(1) if name else ""), (filename.group(1) if filename else None)


async def read_form(chunks: AsyncIterator[bytes], content_type: str, limit: int = MAX_BODY,
                    file_field: str = "file") -> tuple[dict[str, str], IO[bytes] | None, str]:
    """Parse a multipart/form-data body as it streams in.

    Returns (text fields, the ``file_field`` part spooled to a temporary file or None, its
    filename). More than ``limit`` bytes in all: ``TOO_BIG`` (413) before reading further.
    """
    sep = b"\r\n--" + boundary_of(content_type)
    buf = bytearray(b"\r\n")  # so the first delimiter looks like every other one
    total = 0
    source = chunks.__aiter__()
    fields: dict[str, str] = {}
    spool: IO[bytes] | None = None
    filename = ""

    async def more() -> bool:
        nonlocal total
        try:
            piece = await source.__anext__()
        except StopAsyncIteration:
            return False
        total += len(piece)
        if total > limit:
            raise UploadProblem("TOO_BIG", f"Gói quá lớn: tối đa {_mb(MAX_TOTAL)}.", 413)
        buf.extend(piece)
        return True

    async def need(n: int) -> None:
        while len(buf) < n:
            if not await more():
                raise UploadProblem("BAD_FORM", "Form multipart bị cắt ngang (thiếu phần kết thúc).")

    # preamble, then the first delimiter
    while True:
        at = buf.find(sep)
        if at >= 0:
            del buf[:at + len(sep)]
            break
        if len(buf) > MAX_FIELD:
            raise UploadProblem("BAD_FORM", "Yêu cầu không phải form multipart có trường 'file'.")
        if not await more():
            raise UploadProblem("BAD_FORM", "Yêu cầu không phải form multipart có trường 'file'.")
    try:
        while True:
            await need(2)
            if buf[:2] == b"--":
                break  # closing delimiter
            if buf[:2] != b"\r\n":
                raise UploadProblem("BAD_FORM", "Form multipart sai định dạng.")
            del buf[:2]
            while (end := buf.find(b"\r\n\r\n")) < 0:
                if len(buf) > 16 * 1024:
                    raise UploadProblem("BAD_FORM", "Phần đầu của form multipart quá dài.")
                if not await more():
                    raise UploadProblem("BAD_FORM", "Form multipart bị cắt ngang.")
            name, part_filename = _disposition(bytes(buf[:end]))
            del buf[:end + 4]
            is_file = name == file_field and spool is None
            if is_file:
                spool = tempfile.SpooledTemporaryFile(max_size=SPOOL)
                filename = part_filename or ""
            text = bytearray()
            while True:
                at = buf.find(sep)
                cut = at if at >= 0 else max(0, len(buf) - len(sep) + 1)
                if cut:
                    if is_file:
                        spool.write(bytes(buf[:cut]))  # type: ignore[union-attr]
                    elif len(text) <= MAX_FIELD:
                        text.extend(buf[:cut])
                    del buf[:cut]
                if at >= 0:
                    del buf[:len(sep)]
                    break
                if not await more():
                    raise UploadProblem("BAD_FORM", "Form multipart bị cắt ngang (thiếu phần kết thúc).")
            if not is_file and name and len(text) <= MAX_FIELD:
                fields[name] = text.decode("utf-8", errors="replace")
    except BaseException:
        if spool is not None:
            spool.close()
        raise
    if spool is not None:
        spool.seek(0)
    return fields, spool, filename


# ------------------------------------------------------------------------ zip --
def _unsafe(name: str) -> bool:
    if not name or "\\" in name or "\x00" in name or name.startswith("/"):
        return True
    if re.match(r"^[A-Za-z]:", name):
        return True
    return any(part in ("", ".", "..") for part in name.rstrip("/").split("/"))


def read_zip(handle: IO[bytes], max_total: int = MAX_TOTAL) -> dict[str, bytes]:
    """The allowed members of an uploaded zip, read into memory (nothing goes to disk).

    A single top-level folder around the members (``v2/data/prices.json``, as "compress this
    folder" makes) is accepted; macOS/Windows metadata files are ignored.
    """
    try:
        archive = zipfile.ZipFile(handle)
    except (zipfile.BadZipFile, OSError, ValueError) as exc:
        raise UploadProblem("NOT_ZIP", "File tải lên không phải file .zip hợp lệ.") from exc
    with archive:
        infos = []
        for info in archive.infolist():
            if _unsafe(info.filename):
                raise UploadProblem("UNSAFE_PATH", f"Tên file trong gói không an toàn: {info.filename!r} "
                                    "(đường dẫn tuyệt đối, có '..' hoặc dấu '\\'). Gói bị từ chối.")
            if info.is_dir() or JUNK.search(info.filename):
                continue
            infos.append(info)
        if not infos:
            raise UploadProblem("EMPTY_ZIP", "File .zip không có file nào.")
        names = [i.filename for i in infos]
        tops = {n.split("/", 1)[0] for n in names}
        strip = ""
        if len(tops) == 1 and all("/" in n for n in names):
            top = next(iter(tops)) + "/"
            if all(n[len(top):] in ALLOWED for n in names):
                strip = top
        wanted: dict[str, zipfile.ZipInfo] = {}
        unknown = []
        for info in infos:
            name = info.filename[len(strip):]
            if name not in ALLOWED:
                unknown.append(info.filename)
                continue
            if name in wanted:
                raise UploadProblem("DUPLICATE", f"Gói có hai file cùng tên {name}.")
            if info.flag_bits & 0x1:
                raise UploadProblem("ENCRYPTED", f"{name} được đặt mật khẩu: hãy nén lại không mật khẩu.")
            wanted[name] = info
        if unknown:
            shown = ", ".join(unknown[:8]) + (" …" if len(unknown) > 8 else "")
            raise UploadProblem("UNKNOWN_MEMBER", f"Gói có file không được phép: {shown}. Chỉ nhận: "
                                f"{', '.join(ALLOWED)}.")
        if sum(i.file_size for i in wanted.values()) > max_total:
            raise UploadProblem("TOO_BIG", f"Gói quá lớn khi giải nén: tối đa {_mb(max_total)}.", 413)
        files: dict[str, bytes] = {}
        total = 0
        for name, info in wanted.items():
            parts = []
            try:
                with archive.open(info) as member:
                    while piece := member.read(MIB):
                        total += len(piece)
                        if total > max_total:  # the header lied (zip bomb): stop reading
                            raise UploadProblem("TOO_BIG", "Gói quá lớn khi giải nén: tối đa "
                                                f"{_mb(max_total)}.", 413)
                        parts.append(piece)
            except (zipfile.BadZipFile, OSError, EOFError, NotImplementedError,
                    RuntimeError, ValueError) as exc:
                raise UploadProblem("BAD_ZIP", f"File .zip bị hỏng hoặc nén kiểu không hỗ trợ ({name}).") \
                    from exc
            files[name] = b"".join(parts)
        return files


def parse_prices(data: bytes) -> dict[str, int]:
    """``data/prices.json``: the plans basic, pro and team (and max, if the fleet has it), each a
    whole number of đồng."""
    try:
        doc = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise UploadProblem("BAD_PRICES", f"data/prices.json không phải JSON hợp lệ: {exc}") from exc
    if not isinstance(doc, dict):
        raise UploadProblem("BAD_PRICES", "data/prices.json phải là một bảng {gói: giá}, ví dụ "
                            '{"basic": 165000, "pro": 300000, "team": 590000}.')
    # Max came with the built-in "Bản lọt lưới"; a "good" release built on top keeps it, and so
    # does a rollback to such a release. Refusing it made every later upload fail (BAD_PRICES).
    if not set(PLANS) <= set(doc) <= set(PLANS + OPTIONAL_PLANS):
        raise UploadProblem("BAD_PRICES", "data/prices.json phải có ba gói basic, pro, team, thêm max "
                            f"nếu có (gói hiện có: {', '.join(sorted(map(str, doc))) or 'không có'}).")
    prices = {}
    for plan in [p for p in PLANS + OPTIONAL_PLANS if p in doc]:
        value = doc[plan]
        if isinstance(value, bool) or not isinstance(value, int) or not 1_000 <= value <= 100_000_000:
            raise UploadProblem("BAD_PRICES", f"Giá gói {plan} phải là số nguyên đồng từ 1.000 tới "
                                f"100.000.000 (đang là {value!r}).")
        prices[plan] = value
    return prices


def check_files(files: dict[str, bytes], min_cases: int = 1) -> None:
    """Content checks for the members a zip brought (each one, before merging)."""
    if PRICES in files:
        parse_prices(files[PRICES])
    if PROMPT in files:
        try:
            files[PROMPT].decode("utf-8")
        except UnicodeDecodeError as exc:
            raise UploadProblem("BAD_PROMPT", "model/prompt.txt phải là văn bản UTF-8.") from exc
    if EVAL in files:
        try:
            parse_eval_set(files[EVAL], min_cases)
        except EvalSetError as exc:
            raise UploadProblem("BAD_EVAL", f"eval/cases.json không hợp lệ: {exc}") from exc
    if LAYERS in files:
        try:
            doc = json.loads(files[LAYERS].decode("utf-8"))
            if not isinstance(doc, dict) or not isinstance(doc.get("layers"), list):
                raise ValueError("cần {\"layers\": [...]}")
        except (UnicodeDecodeError, ValueError) as exc:
            raise UploadProblem("BAD_LAYERS", f"model/layers.json không hợp lệ: {exc}") from exc
    if WEIGHTS in files and not files[WEIGHTS]:
        raise UploadProblem("BAD_WEIGHTS", "model/weights.bin rỗng.")


# ---------------------------------------------------------------- the release --
def _layers(data: bytes | None) -> list[int]:
    try:
        return [int(r) for r in json.loads(data or b"{}").get("layers", [])]
    except (ValueError, TypeError, AttributeError):
        return []


def change_notes(new: dict[str, bytes], old: dict[str, bytes], brought: set[str],
                 changed_chunks: dict[str, tuple[int, int]]) -> tuple[str, list[str]]:
    """Release notes from what really changed (the judge compares them with the answers)."""
    changes: list[str] = []
    if PRICES in brought and PRICES in old:
        before, after = parse_prices(old[PRICES]), parse_prices(new[PRICES])
        for plan in PLANS + OPTIONAL_PLANS:
            if before.get(plan) == after.get(plan):
                continue
            if plan not in before:
                changes.append(f"thêm gói {plan.capitalize()} {format_price(after[plan], 'vi')} đồng/tháng")
            elif plan not in after:
                changes.append(f"bỏ gói {plan.capitalize()}")
            else:
                changes.append(f"gói {plan.capitalize()} {format_price(after[plan], 'vi')} đồng/tháng "
                               f"(trước đây {format_price(before[plan], 'vi')})")
        if changes:
            changes = ["Cập nhật bảng giá: " + "; ".join(changes)]
    elif PRICES in brought:
        changes.append("Bảng giá mới")
    if PROMPT in brought and new.get(PROMPT) != old.get(PROMPT):
        changes.append("Đổi lời nhắc hệ thống (model/prompt.txt)")
    if WEIGHTS in brought:
        fresh, total = changed_chunks.get(WEIGHTS, (0, 0))
        retrained = [i for i, (a, b) in enumerate(zip(_layers(old.get(LAYERS)), _layers(new.get(LAYERS))))
                     if a != b]
        what = f"tinh chỉnh lại lớp {', '.join(map(str, retrained))} của adapter; " if retrained else ""
        changes.append(f"Trọng số mới: {what}{fresh}/{total} khối của model/weights.bin thay đổi")
    if EVAL in brought and new.get(EVAL) != old.get(EVAL):
        changes.append("Bộ câu hỏi chấm mới (eval/cases.json)")
    if not changes:
        changes.append("Đóng gói lại, không đổi nội dung")
    return ". ".join(changes) + ".", changes


def chunk_table(manifest: dict[str, Any], reused: set[str]) -> list[dict[str, Any]]:
    """``files`` of the reply: each file's chunks with their index in the manifest's chunk list."""
    index = {digest: i for i, digest in enumerate(manifest["chunks"])}
    sizes = manifest["sizes"]
    return [{"path": entry["path"], "bytes": entry["size"],
             "chunks": [{"index": index[d], "hash": d, "bytes": sizes[d], "reused": d in reused}
                        for d in entry["chunks"]]}
            for entry in manifest["files"]]


async def publish_package(stage: Any, handle: IO[bytes], notes: str = "",
                          approve: bool = False) -> dict[str, Any]:
    """Validate, merge, chunk and publish one uploaded zip (``stage`` is the dashboard backend)."""
    from fleetcast.dashboard.server import in_flight_of, latest_of
    from fleetcast.package import package_from_bytes
    from fleetcast.validator import manifest_of

    if stage.scene_task and not stage.scene_task.done():
        raise UploadProblem("BUSY", f"Cảnh {stage.scene.get('n')} đang chạy: chờ cảnh xong rồi tải lên.", 409)
    brought = await asyncio.to_thread(read_zip, handle)
    check_files(brought)
    if stage.op_lock.locked():
        raise UploadProblem("BUSY", "Đang phát hành một bản khác: chờ bản đó ghi xong.", 409)
    async with stage.op_lock:
        try:
            await stage.op_ready()
            stage.op_signer()  # no operator key: fail before building anything
            view = await stage.op_view()
        except Exception as exc:  # noqa: BLE001 - HTTPException from the backend
            raise UploadProblem("FLEET_NOT_READY", str(getattr(exc, "detail", exc)), 409) from exc
        flying = in_flight_of(view)
        if flying:
            raise UploadProblem("IN_FLIGHT", f"v{flying} đang thử hoặc đang chốt: chờ bản đó xong (hoặc thu "
                                "hồi nó) rồi tải lên.", 409)
        version = latest_of(view) + 1
        current = int(view.get("current") or 0)
        old_manifest = manifest_of(view, current) if current else None
        if old_manifest is not None and str(old_manifest.get("package_kind") or "model") != "model":
            old_manifest = None  # another kind of package is running: nothing to take files from
        stage.set_upload(version, "received", 0, len(brought))
        old: dict[str, bytes] = {}
        try:
            for path in ALLOWED:
                if old_manifest is not None and any(e["path"] == path for e in old_manifest["files"]):
                    data = await stage.read_file(view, current, path)
                    if data is not None:
                        old[path] = data
        except Exception as exc:  # noqa: BLE001 - network or hash errors reading the origins
            stage.set_upload(None)
            raise UploadProblem("READ_CURRENT", f"Không đọc được file của bản hiện hành v{current}: {exc}",
                                409) from exc
        files = {**{p: d for p, d in old.items() if p not in brought}, **brought}
        missing = [p for p in REQUIRED if p not in files]
        if missing:
            stage.set_upload(None)
            where = (f"bản hiện hành v{current} cũng không có" if current
                     else "đội máy chưa có bản nào để lấy bù")
            raise UploadProblem("MISSING", f"Gói thiếu {', '.join(missing)} và {where}.")
        chunk = stage.current_spec().chunk_size
        package = await asyncio.to_thread(package_from_bytes, version, f"v{version}", files, chunk)
        manifest = package.manifest
        reused = set(old_manifest["chunks"]) & set(manifest["chunks"]) if old_manifest else set()
        new = [d for d in manifest["chunks"] if d not in reused]
        stage.set_upload(version, "chunked", 0, len(new))
        changed = {e["path"]: (sum(1 for d in e["chunks"] if d not in reused), len(e["chunks"]))
                   for e in manifest["files"]}
        auto_notes, changes = change_notes(files, old, set(brought), changed)
        notes = notes.strip() or auto_notes
        stage.begin_trace(f"Phát hành v{version} (gói .zip tải lên): {notes}", version, "release",
                          head=f"Phát hành v{version} (gói .zip)")
        stage.pending_manifest = (version, manifest)

        def progress(done: int, total: int) -> None:
            stage.set_upload(version, "to_origin", done, total)

        try:
            result = await stage.op_publish(package, notes, approve=approve, progress=progress)
        except Exception as exc:  # noqa: BLE001 - HTTPException(409) from op_publish
            stage.set_upload(None)
            stage.pending_manifest = None
            detail = str(getattr(exc, "detail", exc))
            stage.trace_note(detail, "Phát hành không thành")
            raise UploadProblem("PUBLISH_FAILED", detail, 409) from exc
        stage.set_upload(version, "written", len(new), len(new))
    table = chunk_table(manifest, reused)
    for entry in table:
        entry["source"] = "zip" if entry["path"] in brought else "current"
    return {
        "ok": True, "version": result.version, "previous": current, "notes": notes, "changes": changes,
        "files": table, "chunk_size": chunk, "total_bytes": manifest["total_bytes"],
        "new_chunks": len(new), "reused_chunks": len(reused),
        "new_bytes": sum(manifest["sizes"][d] for d in new),
        "sent_chunks": result.sent_chunks, "raft_index": result.raft_index,
        "judge": stage.judge_name(), "approved": approve, "at": time.time(),
    }
