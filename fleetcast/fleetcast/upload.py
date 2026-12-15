"""Turning files a user uploads in the dashboard into a release package.

The dashboard stages raw files, then builds one package of a kind it detects:

* one ``docker save`` tarball (``manifest.json``, a config JSON and the layer
  blobs; legacy and OCI layouts; plain tar, as ``docker save`` writes it, so a
  small compressed upload cannot expand into gigabytes) -> ``container``: converted to FleetCast's
  ``image/`` layout (manifest with every digest, the *original* config bytes,
  the layers), so the same hard checks and review apply as for the demo image;
* only pictures (PNG, JPEG or WebP, by their magic bytes) -> ``images``: a
  ``images/catalog.json`` is written from one description per picture, which
  the user must give (the judge compares each picture with it);
* anything else -> ``files``: every file under ``files/``.

Everything here is pure (no network, no cluster) and raises :class:`UploadError`
with a Vietnamese message for the user on bad input.
"""

from __future__ import annotations

import io
import json
import re
import tarfile
from pathlib import PurePosixPath
from typing import Any

from fleetcast.container import image_files
from fleetcast.fileset import files_package
from fleetcast.imageset import bundle_files, sniff

UPLOAD_KINDS = ("container", "images", "files")
MAX_NAME = 120
_BAD_NAME = re.compile(r"[\x00-\x1f\x7f/\\:*?\"<>|]")


class UploadError(ValueError):
    """Bad upload input; the message is shown to the user."""


def check_name(name: str) -> str:
    name = name.strip()
    if not name or name in (".", "..") or len(name) > MAX_NAME or _BAD_NAME.search(name):
        raise UploadError(f"tên file không hợp lệ: {name[:60]!r} (không chứa / \\ : * ? \" < > |, "
                          f"tối đa {MAX_NAME} ký tự)")
    return name


# --------------------------------------------------------------- detection --
def _docker_manifest(tar: tarfile.TarFile) -> list[dict[str, Any]] | None:
    try:
        member = tar.getmember("manifest.json")
    except KeyError:
        return None
    handle = tar.extractfile(member)
    if handle is None:
        return None
    try:
        doc = json.loads(handle.read(1 << 20).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None
    if not isinstance(doc, list) or not doc or not isinstance(doc[0], dict):
        return None
    if "Config" not in doc[0] or "Layers" not in doc[0]:
        return None
    return doc


def is_docker_save(data: bytes) -> bool:
    try:
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as tar:
            return _docker_manifest(tar) is not None
    except (tarfile.TarError, EOFError, OSError):
        return False


def file_kind(name: str, data: bytes) -> str:
    """What one staged file looks like on its own: container (docker save), images or files."""
    if sniff(data) is not None:
        return "images"
    if (name.lower().endswith(".tar") or data[257:262] == b"ustar") and is_docker_save(data):
        return "container"
    return "files"


def detect(kinds: dict[str, str]) -> str | None:
    """The package kind for staged files, given each file's :func:`file_kind`."""
    if not kinds:
        return None
    values = set(kinds.values())
    if values == {"container"} and len(kinds) == 1:
        return "container"
    if values == {"images"}:
        return "images"
    return "files"


# --------------------------------------------------------------- building --
def docker_save_to_package(data: bytes, name: str) -> dict[str, bytes]:
    """A ``docker save`` tarball as a FleetCast container package (first image in it)."""
    try:
        tar = tarfile.open(fileobj=io.BytesIO(data), mode="r:")
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise UploadError(f"{name}: không đọc được file tar ({exc})") from exc
    with tar:
        manifest = _docker_manifest(tar)
        if manifest is None:
            raise UploadError(f"{name}: không phải kết quả của docker save (thiếu manifest.json)")
        entry = manifest[0]

        def blob(path: str, what: str) -> bytes:
            try:
                handle = tar.extractfile(str(path))
            except KeyError:
                handle = None
            if handle is None:
                raise UploadError(f"{name}: thiếu {what} {path} trong file tar")
            return handle.read()

        config_bytes = blob(entry["Config"], "config")
        try:
            config = json.loads(config_bytes.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise UploadError(f"{name}: config của ảnh không phải JSON ({exc})") from exc
        if not isinstance(config, dict):
            raise UploadError(f"{name}: config của ảnh phải là một đối tượng JSON")
        layers = [blob(layer, "lớp") for layer in entry.get("Layers") or []]
    if not layers:
        raise UploadError(f"{name}: ảnh không có lớp nào")
    tags = entry.get("RepoTags") or []
    repo, _, tag = (str(tags[0]) if tags else PurePosixPath(name).stem).rpartition(":")
    return image_files(config_bytes, layers, tag or "latest", name=repo or tag or "image")


def images_package(staged: dict[str, bytes], descriptions: dict[str, str]) -> dict[str, bytes]:
    missing = [n for n in sorted(staged) if not str(descriptions.get(n) or "").strip()]
    if missing:
        raise UploadError("cần mô tả cho từng ảnh (giám khảo so ảnh với mô tả); thiếu: "
                          + ", ".join(missing[:5]) + (" …" if len(missing) > 5 else ""))
    entries, pictures = [], {}
    for name in sorted(staged):
        path = f"images/{name}"
        stem = PurePosixPath(name).stem
        entries.append({"file": path, "sku": stem, "title": stem,
                        "description": str(descriptions[name]).strip()[:500]})
        pictures[path] = staged[name]
    return bundle_files(entries, pictures, name="upload")


def build_package(staged: dict[str, bytes], kind: str | None = None,
                  descriptions: dict[str, str] | None = None) -> tuple[str, dict[str, bytes]]:
    """(kind, package files) for the staged files. ``kind`` may force ``files`` (any upload can
    be reviewed as plain files) or name the detected kind; anything else is an error."""
    if not staged:
        raise UploadError("chưa có file nào được tải lên")
    kinds = {n: file_kind(n, d) for n, d in staged.items()}
    detected = detect(kinds)
    if kind and kind not in UPLOAD_KINDS:
        raise UploadError(f"loại gói {kind!r} không hợp lệ (chọn {', '.join(UPLOAD_KINDS)})")
    if kind and kind != detected and kind != "files":
        hint = ("cần đúng một file tar của docker save" if kind == "container"
                else "mọi file phải là ảnh PNG, JPEG hoặc WebP")
        raise UploadError(f"không thể tạo gói {kind} từ các file này: {hint}")
    kind = kind or detected
    if kind == "container":
        (name, data), = staged.items()
        return kind, docker_save_to_package(data, name)
    if kind == "images":
        return kind, images_package(staged, descriptions or {})
    return "files", files_package({f"files/{n}": d for n, d in sorted(staged.items())}, name="upload")

