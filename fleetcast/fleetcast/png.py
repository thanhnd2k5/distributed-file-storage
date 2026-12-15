"""A tiny deterministic PNG toolkit in pure Python (zlib + struct, no Pillow).

* :func:`encode_png` writes 8-bit RGB, one ``None`` filter per row, zlib level 9:
  the same pixels always give the same bytes, so a picture is one stable chunk.
* :func:`decode_png` reads what the hard checks need: signature, IHDR, every
  chunk's CRC, and the pixels of non-interlaced 8-bit greyscale, RGB, palette,
  grey+alpha and RGBA images (all five row filters). Anything else is reported
  as unsupported, never guessed.
* :func:`pictogram` draws the demo product pictures: 1-4 filled circles,
  squares, triangles or stars of one colour on a light background.
* :func:`analyse` reads a pictogram back (connected components, fill ratio,
  mean colour). It only understands these demo pictograms; it stands in for a
  vision judge in the simulator and is not a general image recogniser.
"""

from __future__ import annotations

import math
import struct
import zlib
from collections import Counter
from dataclasses import dataclass

SIGNATURE = b"\x89PNG\r\n\x1a\n"
SIZE = 256
BACKGROUND = (248, 247, 242)
# Vietnamese colour name -> RGB. Distinct enough that the nearest colour is never ambiguous.
COLOURS: dict[str, tuple[int, int, int]] = {
    "đỏ": (214, 40, 40),
    "xanh dương": (37, 99, 235),
    "xanh lá": (22, 163, 74),
    "vàng": (234, 179, 8),
    "tím": (147, 51, 234),
    "cam": (234, 88, 12),
}
SHAPES = ("tròn", "vuông", "tam giác", "sao")
_CHANNELS = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}
_COLOR_TYPES = {0: "xám", 2: "RGB", 3: "bảng màu", 4: "xám + alpha", 6: "RGBA"}


class PngError(ValueError):
    """Not a PNG this toolkit can read (bad signature, CRC, header or data)."""


# ------------------------------------------------------------------ writing --
def _chunk(tag: bytes, data: bytes) -> bytes:
    crc = zlib.crc32(tag + data) & 0xFFFFFFFF
    return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", crc)


def encode_png(width: int, height: int, rgb: bytes | bytearray) -> bytes:
    if width <= 0 or height <= 0 or len(rgb) != width * height * 3:
        raise ValueError("pixel buffer does not match the size")
    stride = width * 3
    raw = b"".join(b"\x00" + bytes(rgb[y * stride:(y + 1) * stride]) for y in range(height))
    header = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (SIGNATURE + _chunk(b"IHDR", header) + _chunk(b"IDAT", zlib.compress(raw, 9))
            + _chunk(b"IEND", b""))


def solid(width: int, height: int, colour: tuple[int, int, int] = BACKGROUND) -> bytes:
    return encode_png(width, height, bytes(colour) * (width * height))


# ------------------------------------------------------------------ reading --
@dataclass(frozen=True)
class PngHeader:
    width: int
    height: int
    bit_depth: int
    color_type: int
    interlace: int


def _chunks(data: bytes):
    if data[:8] != SIGNATURE:
        raise PngError("sai chữ ký PNG")
    pos = 8
    while pos < len(data):
        if pos + 8 > len(data):
            raise PngError("khối PNG bị cắt cụt")
        length, tag = struct.unpack(">I4s", data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + length]
        if len(body) != length or pos + 12 + length > len(data):
            raise PngError("khối PNG bị cắt cụt")
        (crc,) = struct.unpack(">I", data[pos + 8 + length:pos + 12 + length])
        if zlib.crc32(tag + body) & 0xFFFFFFFF != crc:
            raise PngError(f"sai CRC ở khối {tag.decode('latin-1')}")
        yield tag, body
        pos += 12 + length
        if tag == b"IEND":
            return
    raise PngError("thiếu khối IEND")


def read_header(data: bytes) -> PngHeader:
    """Signature and IHDR (the first chunk), CRC checked."""
    if data[:8] != SIGNATURE:
        raise PngError("sai chữ ký PNG")
    if len(data) < 33:
        raise PngError("thiếu khối IHDR")
    length, tag = struct.unpack(">I4s", data[8:16])
    if tag != b"IHDR" or length != 13:
        raise PngError("khối đầu tiên không phải IHDR")
    body = data[16:29]
    (crc,) = struct.unpack(">I", data[29:33])
    if zlib.crc32(tag + body) & 0xFFFFFFFF != crc:
        raise PngError("sai CRC ở khối IHDR")
    width, height, depth, color, _, _, interlace = struct.unpack(">IIBBBBB", body)
    if width == 0 or height == 0:
        raise PngError("kích thước 0")
    return PngHeader(width, height, depth, color, interlace)


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def _unfilter(raw: bytes, height: int, stride: int, bpp: int) -> bytearray:
    out = bytearray(height * stride)
    prev = bytearray(stride)
    pos = 0
    for y in range(height):
        kind = raw[pos]
        line = bytearray(raw[pos + 1:pos + 1 + stride])
        pos += 1 + stride
        if kind == 1:
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif kind == 2:
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif kind == 3:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xFF
        elif kind == 4:
            for i in range(stride):
                left = line[i - bpp] if i >= bpp else 0
                corner = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(left, prev[i], corner)) & 0xFF
        elif kind != 0:
            raise PngError(f"bộ lọc dòng {kind} không hợp lệ")
        out[y * stride:(y + 1) * stride] = line
        prev = line
    return out


def decode_png(data: bytes, max_pixels: int = 4096 * 4096) -> tuple[int, int, bytes]:
    """(width, height, RGB bytes). Raises :class:`PngError` on anything it cannot read."""
    header = read_header(data)
    if header.bit_depth != 8 or header.color_type not in _CHANNELS or header.interlace:
        raise PngError(f"định dạng không hỗ trợ (độ sâu {header.bit_depth}, kiểu màu "
                       f"{header.color_type}, đan xen {header.interlace})")
    if header.width * header.height > max_pixels:
        raise PngError("ảnh quá nhiều điểm ảnh")
    idat, palette = [], b""
    for tag, body in _chunks(data):
        if tag == b"IDAT":
            idat.append(body)
        elif tag == b"PLTE":
            palette = body
    channels = _CHANNELS[header.color_type]
    stride = header.width * channels
    expected = header.height * (stride + 1)
    inflater = zlib.decompressobj()
    try:
        raw = inflater.decompress(b"".join(idat), expected + 1)  # bounded: no zip bomb
    except zlib.error as exc:
        raise PngError(f"dữ liệu nén hỏng: {exc}") from exc
    if len(raw) != expected:
        raise PngError("dữ liệu ảnh sai độ dài")
    pixels = _unfilter(raw, header.height, stride, channels)
    if header.color_type == 2:
        return header.width, header.height, bytes(pixels)
    rgb = bytearray(header.width * header.height * 3)
    if header.color_type == 3:
        if not palette or len(palette) % 3:
            raise PngError("ảnh bảng màu thiếu PLTE")
        for i, index in enumerate(pixels):
            if 3 * index + 3 > len(palette):
                raise PngError("chỉ số bảng màu vượt PLTE")
            rgb[3 * i:3 * i + 3] = palette[3 * index:3 * index + 3]
    elif header.color_type in (0, 4):
        for i in range(header.width * header.height):
            grey = pixels[i * channels]
            rgb[3 * i:3 * i + 3] = bytes((grey, grey, grey))
    else:  # RGBA: the hard checks look at colours, alpha is dropped
        for i in range(header.width * header.height):
            rgb[3 * i:3 * i + 3] = pixels[4 * i:4 * i + 3]
    return header.width, header.height, bytes(rgb)


def color_type_name(color_type: int) -> str:
    return _COLOR_TYPES.get(color_type, str(color_type))


def dominant_share(rgb: bytes) -> float:
    """Share of pixels that have the most common colour (1.0 = a blank, single-colour image)."""
    count = len(rgb) // 3
    if not count:
        return 1.0
    colours = Counter(rgb[i:i + 3] for i in range(0, len(rgb), 3))
    return colours.most_common(1)[0][1] / count


# ------------------------------------------------------------------ drawing --
_LAYOUT = {
    1: [(128, 128)],
    2: [(72, 128), (184, 128)],
    3: [(72, 76), (184, 76), (128, 184)],
    4: [(72, 72), (184, 72), (72, 184), (184, 184)],
}
_RADIUS = 40


def _star(r: float) -> list[tuple[float, float]]:
    points = []
    for k in range(10):
        radius = r if k % 2 == 0 else r * 0.45
        angle = -math.pi / 2 + k * math.pi / 5
        points.append((radius * math.cos(angle), radius * math.sin(angle)))
    return points


def _inside_polygon(x: float, y: float, polygon: list[tuple[float, float]]) -> bool:
    inside = False
    j = len(polygon) - 1
    for i, (xi, yi) in enumerate(polygon):
        xj, yj = polygon[j]
        if (yi > y) != (yj > y) and x < (xj - xi) * (y - yi) / (yj - yi) + xi:
            inside = not inside
        j = i
    return inside


def _inside(shape: str, dx: float, dy: float, r: float) -> bool:
    if shape == "tròn":
        return dx * dx + dy * dy <= r * r
    if shape == "vuông":
        return abs(dx) <= r * 0.85 and abs(dy) <= r * 0.85
    if shape == "tam giác":
        return _inside_polygon(dx, dy, [(0.0, -r), (r, r * 0.8), (-r, r * 0.8)])
    if shape == "sao":
        return _inside_polygon(dx, dy, _STAR)
    raise ValueError(f"unknown shape {shape!r}")


_STAR = _star(_RADIUS)


def pictogram(shape: str, colour: str, count: int, size: int = SIZE) -> bytes:
    """``count`` (1-4) filled ``shape`` of ``colour`` on the light background, as PNG bytes."""
    if count not in _LAYOUT:
        raise ValueError("count must be 1-4")
    if size != SIZE:
        raise ValueError(f"pictograms are {SIZE}x{SIZE}")
    fill = bytes(COLOURS[colour])
    canvas = bytearray(bytes(BACKGROUND) * (size * size))
    for cx, cy in _LAYOUT[count]:
        for y in range(cy - _RADIUS, cy + _RADIUS + 1):
            for x in range(cx - _RADIUS, cx + _RADIUS + 1):
                if _inside(shape, x - cx + 0.5, y - cy + 0.5, _RADIUS):
                    at = 3 * (y * size + x)
                    canvas[at:at + 3] = fill
    return encode_png(size, size, canvas)


# ---------------------------------------------------------------- analysing --
@dataclass(frozen=True)
class Seen:
    count: int
    shape: str  # one of SHAPES, or "lẫn" when the shapes differ
    colour: str  # one of COLOURS, or "lẫn"

    def text(self) -> str:
        return f"{self.count} hình {self.shape} màu {self.colour}"


def _shape_of(fill: float) -> str:
    if fill > 0.9:
        return "vuông"
    if fill > 0.66:
        return "tròn"
    if fill > 0.44:
        return "tam giác"
    return "sao"


def _nearest_colour(rgb: tuple[float, float, float]) -> str:
    return min(COLOURS, key=lambda name: sum((a - b) ** 2 for a, b in zip(COLOURS[name], rgb)))


def analyse(data: bytes, min_area: int = 40) -> Seen:
    """Count the foreground blobs of a demo pictogram and name their shape and colour."""
    width, height, rgb = decode_png(data)
    background = rgb[0:3]
    mask = bytearray(width * height)
    for i in range(width * height):
        px = rgb[3 * i:3 * i + 3]
        if abs(px[0] - background[0]) + abs(px[1] - background[1]) + abs(px[2] - background[2]) > 60:
            mask[i] = 1
    shapes, colours = [], []
    for start in range(width * height):
        if mask[start] != 1:
            continue
        mask[start] = 2
        stack, area = [start], 0
        x0, y0, x1, y1 = width, height, -1, -1
        total = [0, 0, 0]
        while stack:
            i = stack.pop()
            area += 1
            x, y = i % width, i // width
            x0, y0, x1, y1 = min(x0, x), min(y0, y), max(x1, x), max(y1, y)
            for c in range(3):
                total[c] += rgb[3 * i + c]
            for j in (i - 1 if x else -1, i + 1 if x + 1 < width else -1,
                      i - width if y else -1, i + width if y + 1 < height else -1):
                if j >= 0 and mask[j] == 1:
                    mask[j] = 2
                    stack.append(j)
        if area < min_area:
            continue
        shapes.append(_shape_of(area / ((x1 - x0 + 1) * (y1 - y0 + 1))))
        colours.append(_nearest_colour(tuple(t / area for t in total)))
    shape = shapes[0] if shapes and len(set(shapes)) == 1 else ("lẫn" if shapes else "-")
    colour = colours[0] if colours and len(set(colours)) == 1 else ("lẫn" if colours else "-")
    return Seen(len(shapes), shape, colour)
