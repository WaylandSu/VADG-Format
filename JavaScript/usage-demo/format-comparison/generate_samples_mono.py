"""Generate the second comparison set from source-mono.png (monochrome purple icon).

PNG-8 1/2/3 bit, WebP Q10/20/30, plus raw RGBA for encode_vadg_mono.mjs.
Output files are prefixed with "mono-" so the first table stays untouched.
"""
import json
import struct
import zlib
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
ASSETS = HERE / "assets"
SOURCE = ASSETS / "source-mono.png"
TMP = HERE / "tmp"
TMP.mkdir(exist_ok=True)

image = Image.open(SOURCE).convert("RGBA")
width, height = image.size
rgba = image.tobytes()
(TMP / "source-mono.rgba").write_bytes(rgba)

ALPHA_THRESHOLD = 128
opaque_rgb = image.convert("RGB")
rgb_bytes = bytearray(opaque_rgb.tobytes())
for i in range(width * height):
    if rgba[i * 4 + 3] < ALPHA_THRESHOLD:
        rgb_bytes[i * 3:i * 3 + 3] = b"\x00\x00\x00"
rgb_for_quantize = Image.frombytes("RGB", (width, height), bytes(rgb_bytes))


def png_chunk(tag: bytes, data: bytes) -> bytes:
    return (struct.pack(">I", len(data)) + tag + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))


def write_png8(colors: int, bit_depth: int, path: Path) -> None:
    quantized = rgb_for_quantize.quantize(colors=colors, method=Image.Quantize.MEDIANCUT,
                                          dither=Image.Dither.NONE)
    palette = bytearray(quantized.getpalette()[:colors * 3])
    # Median-cut can return fewer colors than requested for a monochrome
    # source. Pad PLTE to `colors` entries: a tRNS chunk longer than the
    # palette is invalid, and browsers then show index 0 as opaque black.
    while len(palette) < colors * 3:
        palette.extend(b"\x00\x00\x00")
    indices = bytearray(quantized.tobytes())

    transparent_counts = {}
    for i in range(width * height):
        if rgba[i * 4 + 3] < ALPHA_THRESHOLD:
            index = indices[i]
            transparent_counts[index] = transparent_counts.get(index, 0) + 1
    transparent_index = max(transparent_counts, key=transparent_counts.get)
    if transparent_index:
        for i in range(width * height):
            if indices[i] == 0:
                indices[i] = transparent_index
            elif indices[i] == transparent_index:
                indices[i] = 0
        a, b = transparent_index * 3, 0
        palette[a:a + 3], palette[b:b + 3] = palette[b:b + 3], palette[a:a + 3]
    palette[0:3] = b"\x00\x00\x00"

    row_bytes = (width * bit_depth + 7) // 8
    scanlines = bytearray()
    for y in range(height):
        row = bytearray(row_bytes)
        row_indices = indices[y * width:(y + 1) * width]
        for x, value in enumerate(row_indices):
            if bit_depth == 8:
                row[x] = value
            else:
                shift = 8 - bit_depth - (x * bit_depth) % 8
                row[(x * bit_depth) // 8] |= (value << shift) & 0xFF
        scanlines.append(0)
        scanlines.extend(row)

    png = bytearray(b"\x89PNG\r\n\x1a\n")
    png.extend(png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height,
                                              bit_depth, 3, 0, 0, 0)))
    png.extend(png_chunk(b"PLTE", bytes(palette)))
    png.extend(png_chunk(b"tRNS", bytes([0] + [255] * (colors - 1))))
    png.extend(png_chunk(b"IDAT", zlib.compress(bytes(scanlines), 9)))
    png.extend(png_chunk(b"IEND", b""))
    path.write_bytes(png)


manifest = {"source": {"bytes": SOURCE.stat().st_size, "width": width, "height": height},
            "png8": [], "webp": []}

for depth in (1, 2, 3):
    colors = 1 << depth
    stored_bits = depth if depth in (1, 2, 4, 8) else 8
    name = f"mono-png8-{depth}bit.png"
    write_png8(colors, stored_bits, ASSETS / name)
    manifest["png8"].append({"label": f"{depth} bit", "depth": depth,
                             "file": name, "bytes": (ASSETS / name).stat().st_size})

for quality in (10, 20, 30):
    name = f"mono-webp-q{quality}.webp"
    image.save(ASSETS / name, format="WEBP", quality=quality, method=6)
    manifest["webp"].append({"label": f"Q{quality}", "quality": quality,
                             "file": name, "bytes": (ASSETS / name).stat().st_size})

(HERE / "samples-mono.json").write_text(
    json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps(manifest, ensure_ascii=False, indent=2))
