"""Product-image bundles (package kind ``images``): the judge looks at pictures.

A bundle holds ``images/catalog.json`` – a list of ``{file, sku, title,
description}`` – and the pictures it names (PNG, JPEG or WebP). The demo draws
pictograms with :mod:`fleetcast.png` ("3 hình tròn màu đỏ").

1. **Hard checks** (code, no AI; any failure decides ``fail`` alone): the
   catalog parses, every file it names is in the package, each picture is a
   real PNG/JPEG/WebP (signature and header; a PNG is decoded fully), its size
   and dimensions are within :data:`POLICY`, and a PNG is not blank (one
   colour). JPEG and WebP cannot be decoded without Pillow, so for them only
   the header is checked; this is said in the check's ``why``.
2. **Judge**: one checklist item per catalog entry, "does the picture match its
   description?", at most :data:`POLICY` ``review_sample`` (8) pictures per
   review to bound cost; new and changed pictures are sampled first.

The rules judge cannot see pictures: it passes every item it is given, so a
valid picture of the wrong thing gets through. That gap is the point of the E9
comparison. The simulator's stand-in judge reads the demo pictograms back with
:func:`fleetcast.png.analyse` and only understands those.
"""

from __future__ import annotations

import asyncio
import json
import re
import struct
import unicodedata
from typing import Any

from fleetcast.descriptor import DESCRIPTOR_FILE, descriptor_bytes
from fleetcast.judge import JudgeUnavailable, Mark, ReviewContext, ReviewItem
from fleetcast.png import (
    COLOURS,
    SHAPES,
    PngError,
    _chunks,
    analyse,
    decode_png,
    dominant_share,
    pictogram,
    read_header,
)
from fleetcast.review import Check, Material, PackageReader

CATALOG_FILE = "images/catalog.json"
HARD = "hard_checks"
MEDIA_TYPES = ("image/png", "image/jpeg", "image/webp")

POLICY: dict[str, Any] = {
    "min_side": 64,
    "max_side": 4096,
    "max_file_bytes": 3_750_000,  # a vision API takes at most 5 MB of base64 per picture
    "decode_pixels": 4_000_000,  # larger PNGs: header and CRCs only (pure-Python decoder)
    "max_entries": 500,
    "blank_share": 0.995,  # a PNG whose most common colour covers more than this is blank
    "review_sample": 8,
    "media_types": list(MEDIA_TYPES),
}
HARD_TITLES = {
    "catalog": "Danh mục đọc được",
    "files": "Đủ file ảnh danh mục nhắc tới",
    "format": "Ảnh hợp lệ, cỡ trong giới hạn",
    "not_blank": "Ảnh không trống",
}
CHECKLIST: list[dict[str, str]] = [
    {"id": "<sku>", "title": "Ảnh khớp mô tả",
     "question": "Does the picture show what its catalog description says? Every object, count, "
                 "colour and other property the description states must be visible."},
]
QUESTION = CHECKLIST[0]["question"]


# ------------------------------------------------------------------- demo --
PRODUCTS: list[dict[str, Any]] = [
    {"sku": "SKU-101", "title": "Huy hiệu Mặt Trời", "shape": "tròn", "colour": "vàng", "count": 1},
    {"sku": "SKU-102", "title": "Bộ gạch Ô Vuông", "shape": "vuông", "colour": "xanh dương", "count": 4},
    {"sku": "SKU-103", "title": "Cờ Tam Giác", "shape": "tam giác", "colour": "xanh lá", "count": 2},
    {"sku": "SKU-104", "title": "Sticker Ngôi Sao", "shape": "sao", "colour": "đỏ", "count": 3},
    {"sku": "SKU-105", "title": "Nút Bấm Tím", "shape": "tròn", "colour": "tím", "count": 2},
    {"sku": "SKU-106", "title": "Khối Cam", "shape": "vuông", "colour": "cam", "count": 3},
]
NOTES: dict[int, str] = {
    1: "v1: bộ ảnh đầu tiên, 4 sản phẩm (SKU-101 đến SKU-104).",
    2: "v2: thêm 2 sản phẩm mới SKU-105 (nút bấm tím) và SKU-106 (khối cam).",
    3: "v3: chụp lại ảnh SKU-105 và SKU-106.",
}


def describe(product: dict[str, Any]) -> str:
    return f"{product['count']} hình {product['shape']} màu {product['colour']}"


def image_path(sku: str) -> str:
    return f"images/{sku.lower()}.png"


def release_products(version: int) -> list[dict[str, Any]]:
    return [dict(p) for p in (PRODUCTS[:4] if version == 1 else PRODUCTS)]


def release_notes(version: int) -> str:
    return NOTES.get(version, f"v{version}: sửa tên sản phẩm trong danh mục (lần {version - 2}).")


def bundle_files(entries: list[dict[str, Any]], pictures: dict[str, bytes],
                 name: str = "shop-catalog", extra: dict[str, Any] | None = None) -> dict[str, bytes]:
    """A bundle: the descriptor, ``images/catalog.json`` (``entries``) and ``pictures`` (path -> bytes)."""
    catalog = entries if extra is None else {"items": entries, **extra}
    files = {DESCRIPTOR_FILE: descriptor_bytes("images", name=name),
             CATALOG_FILE: (json.dumps(catalog, ensure_ascii=False, indent=1) + "\n").encode("utf-8")}
    files.update(pictures)
    return files


def image_files(version: int, products: list[dict[str, Any]] | None = None,
                swap: tuple[str, str] | None = None) -> dict[str, bytes]:
    """The demo bundle for ``version``: v1 four products, v2 six, v3 = v2 with the pictures of
    SKU-105 and SKU-106 swapped (valid PNGs, wrong things), v4+ = v2 with a renamed title."""
    products = products if products is not None else release_products(version)
    if version >= 4:
        products[0]["title"] = f"{products[0]['title']} (bản {version})"
    if swap is None and version == 3:
        swap = ("SKU-105", "SKU-106")
    pictures = {image_path(p["sku"]): pictogram(p["shape"], p["colour"], p["count"]) for p in products}
    if swap:
        a, b = image_path(swap[0]), image_path(swap[1])
        pictures[a], pictures[b] = pictures[b], pictures[a]
    entries = [{"file": image_path(p["sku"]), "sku": p["sku"], "title": p["title"],
                "description": describe(p)} for p in products]
    return bundle_files(entries, pictures)


# ----------------------------------------------------------- media formats --
class ImageFormatError(ValueError):
    pass


def sniff(data: bytes) -> str | None:
    """Media type from the magic bytes (never from the file name)."""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return None


def _jpeg_size(data: bytes) -> tuple[int, int]:
    pos = 2
    while pos + 4 <= len(data):
        if data[pos] != 0xFF:
            raise ImageFormatError("JPEG hỏng: mất dấu đoạn")
        marker = data[pos + 1]
        if marker == 0xFF:
            pos += 1
            continue
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            pos += 2
            continue
        (length,) = struct.unpack(">H", data[pos + 2:pos + 4])
        if length < 2:
            raise ImageFormatError("JPEG hỏng: độ dài đoạn sai")
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            if pos + 9 > len(data):
                break
            height, width = struct.unpack(">HH", data[pos + 5:pos + 9])
            return width, height
        if marker == 0xD9:
            break
        pos += 2 + length
    raise ImageFormatError("JPEG không có khung SOF (không đọc được kích thước)")


def _webp_size(data: bytes) -> tuple[int, int]:
    chunk = data[12:16]
    if chunk == b"VP8 " and len(data) >= 30 and data[23:26] == b"\x9d\x01\x2a":
        width, height = struct.unpack("<HH", data[26:30])
        return width & 0x3FFF, height & 0x3FFF
    if chunk == b"VP8L" and len(data) >= 25 and data[20] == 0x2F:
        bits = int.from_bytes(data[21:25], "little")
        return (bits & 0x3FFF) + 1, ((bits >> 14) & 0x3FFF) + 1
    if chunk == b"VP8X" and len(data) >= 30:
        return int.from_bytes(data[24:27], "little") + 1, int.from_bytes(data[27:30], "little") + 1
    raise ImageFormatError("WebP hỏng: không đọc được khung VP8/VP8L/VP8X")


def image_info(data: bytes) -> tuple[str, int, int]:
    """(media type, width, height) from the header; ImageFormatError / PngError if unreadable."""
    media = sniff(data)
    if media == "image/png":
        header = read_header(data)
        return media, header.width, header.height
    if media == "image/jpeg":
        return (media, *_jpeg_size(data))
    if media == "image/webp":
        return (media, *_webp_size(data))
    raise ImageFormatError("không phải PNG, JPEG hay WebP")


def inspect(data: bytes, decode_pixels: int) -> tuple[str, int, int, float | None]:
    """(media type, width, height, share of the most common colour or None). A PNG is decoded
    whole when it is 8-bit, not interlaced and small enough; any other PNG gets its header and
    every chunk CRC checked."""
    media, width, height = image_info(data)
    if media != "image/png":
        return media, width, height, None
    header = read_header(data)
    if header.bit_depth == 8 and not header.interlace and header.color_type in (0, 2, 3, 4, 6) \
            and width * height <= decode_pixels:
        width, height, rgb = decode_png(data, decode_pixels)
        return media, width, height, dominant_share(rgb)
    for _ in _chunks(data):
        pass
    return media, width, height, None


# ------------------------------------------------------------- hard checks --
def parse_catalog(data: bytes, max_entries: int) -> list[dict[str, str]]:
    try:
        doc = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ImageFormatError(f"catalog.json không phải JSON hợp lệ: {exc}") from exc
    items = doc.get("items") if isinstance(doc, dict) else doc
    if not isinstance(items, list) or not items:
        raise ImageFormatError("catalog.json phải là danh sách sản phẩm, có ít nhất một mục")
    if len(items) > max_entries:
        raise ImageFormatError(f"catalog.json có {len(items)} mục > {max_entries}")
    entries = []
    for i, item in enumerate(items):
        if not isinstance(item, dict) or not item.get("file") or not str(item.get("description", "")).strip():
            raise ImageFormatError(f"mục {i} thiếu file hoặc mô tả")
        sku = str(item.get("sku") or item["file"])
        entries.append({"file": str(item["file"]), "sku": sku, "title": str(item.get("title") or sku),
                        "description": str(item["description"]).strip()})
    for key in ("sku", "file"):
        values = [e[key] for e in entries]
        if len(set(values)) != len(values):
            raise ImageFormatError(f"catalog.json có {key} trùng nhau")
    return entries


async def collect(new: PackageReader, old: PackageReader | None, notes: str = "",
                  policy: dict[str, Any] | None = None) -> Material:
    policy = policy or POLICY
    paths = set(new.paths())
    try:
        entries = parse_catalog(await new.read(CATALOG_FILE), policy["max_entries"])
    except (FileNotFoundError, ImageFormatError) as exc:
        why = str(exc) if isinstance(exc, ImageFormatError) else f"thiếu {CATALOG_FILE}"
        hard = [Check("catalog", HARD_TITLES["catalog"], False, why, HARD)]
        hard += [Check(cid, title, None, "không kiểm được: danh mục không đọc được", HARD)
                 for cid, title in HARD_TITLES.items() if cid != "catalog"]
        return Material("images", hard, [], ReviewContext(notes=notes))
    hard = [Check("catalog", HARD_TITLES["catalog"], True, f"{len(entries)} sản phẩm", HARD)]
    missing = [e["file"] for e in entries if e["file"] not in paths]
    hard.append(Check("files", HARD_TITLES["files"], not missing,
                      ("thiếu " + ", ".join(missing[:3])) if missing else f"đủ {len(entries)} file", HARD))
    pictures: dict[str, tuple[bytes, str]] = {}
    bad, blank, undecoded = [], [], []
    for entry in entries:
        path = entry["file"]
        if path not in paths:
            continue
        if new.size(path) > policy["max_file_bytes"]:
            bad.append(f"{path}: {new.size(path)} byte > {policy['max_file_bytes']}")
            continue
        data = await new.read(path)
        try:  # decoding is CPU work: keep the event loop (heartbeats) running
            media, width, height, share = await asyncio.to_thread(inspect, data, policy["decode_pixels"])
        except (ImageFormatError, PngError) as exc:
            bad.append(f"{path}: {exc}")
            continue
        if media not in policy["media_types"]:
            bad.append(f"{path}: {media} không được phép")
            continue
        if not (policy["min_side"] <= width <= policy["max_side"]
                and policy["min_side"] <= height <= policy["max_side"]):
            bad.append(f"{path}: {width}×{height} ngoài [{policy['min_side']}, {policy['max_side']}]")
            continue
        if share is not None:
            if share > policy["blank_share"]:
                blank.append(path)
        else:
            undecoded.append(path)
        pictures[path] = (data, media)
    hard.append(Check("format", HARD_TITLES["format"], not bad,
                      "; ".join(bad[:3]) if bad else f"{len(pictures)} ảnh hợp lệ", HARD))
    if blank:
        why, ok = "ảnh trống (một màu): " + ", ".join(blank[:3]), False
    else:
        why, ok = "không ảnh PNG nào trống", True
        if undecoded:
            why += f"; {len(undecoded)} ảnh chỉ kiểm phần đầu (JPEG/WebP hay PNG lớn: không giải mã)"
    hard.append(Check("not_blank", HARD_TITLES["not_blank"], ok, why, HARD))

    # Sample at most review_sample pictures: new or changed ones first (they are what changed).
    before: dict[str, str] = {}
    if old is not None:
        before = {p: old.sha256(p) for p in old.paths()}
    readable = [e for e in entries if e["file"] in pictures]
    changed = [e for e in readable if before.get(e["file"]) != new.sha256(e["file"])]
    rest = [e for e in readable if e not in changed]
    sampled = (changed + rest)[: policy["review_sample"]]
    keep = {e["sku"] for e in sampled}
    def label(e: dict[str, str]) -> str:
        return e["sku"] if e["title"] == e["sku"] else f"{e['sku']}: {e['title']}"

    items = [ReviewItem(e["sku"], label(e), QUESTION,
                        f"Title: {e['title']}\nDescription: {e['description']}",
                        pictures[e["file"]][0], pictures[e["file"]][1])
             for e in readable if e["sku"] in keep]
    extra = [Check(e["sku"], label(e), None,
                   f"không lấy mẫu lần này (tối đa {policy['review_sample']} ảnh mỗi lượt chấm)", "judge")
             for e in readable if e["sku"] not in keep]
    context = ReviewContext(f"Release notes: {notes or '(none)'}", notes,
                            {"entries": entries, "sampled": sorted(keep)})
    return Material("images", hard, items, context, extra)


# ------------------------------------------------------------------ judges --
def rule_marks(items: list[ReviewItem], context: ReviewContext) -> list[Mark]:
    """The rules judge cannot see pictures: only the hard checks stand behind a pass."""
    return [Mark(i.id, True, "bộ luật không nhìn được ảnh: chỉ có kiểm cứng (ảnh hợp lệ, không trống)")
            for i in items]


_NUMBERS = {"một": 1, "hai": 2, "ba": 3, "bốn": 4}
_DESCRIPTION = re.compile(
    r"(\d+|một|hai|ba|bốn)\s+(?:hình\s+|ngôi\s+)?(" + "|".join(SHAPES) + r")\s+(?:màu\s+)?("
    + "|".join(sorted(COLOURS, key=len, reverse=True)) + r")")


def parse_description(text: str) -> tuple[int, str, str] | None:
    match = _DESCRIPTION.search(unicodedata.normalize("NFC", text).lower())
    if not match:
        return None
    count = match.group(1)
    return (int(count) if count.isdigit() else _NUMBERS[count]), match.group(2), match.group(3)


def sim_vision_marks(items: list[ReviewItem]) -> list[Mark]:
    """The simulator's stand-in for a vision judge. It reads only the demo pictograms; for any
    other picture or description it gives *no verdict* rather than guess."""
    marks = []
    for item in items:
        want = parse_description(item.text)
        if item.media_type != "image/png" or want is None or item.image is None:
            raise JudgeUnavailable("giám khảo giả lập chỉ đọc được hình demo (PNG, mô tả dạng "
                                   "'3 hình tròn màu đỏ'); chọn giám khảo claude để chấm ảnh thật")
        try:
            seen = analyse(item.image)
        except PngError as exc:
            marks.append(Mark(item.id, False, f"không đọc được ảnh: {exc}"))
            continue
        count, shape, colour = want
        if (seen.count, seen.shape, seen.colour) == (count, shape, colour):
            marks.append(Mark(item.id, True, f"ảnh có {seen.text()}, đúng mô tả"))
        else:
            marks.append(Mark(item.id, False, f"ảnh có {seen.text()}, mô tả nói "
                                              f"{count} hình {shape} màu {colour}"))
    return marks
