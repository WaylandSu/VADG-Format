"""Generate PNG-8 and lossy WebP samples from source.png for the format comparison table.

Also exports raw RGBA pixels for encode_vadg.mjs, which produces the VADG samples
with the exact same encoder used by the browser viewer.
"""
import json
import struct
import zlib
from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
ASSETS = HERE / "assets"
SOURCE = ASSETS / "source.png"
TMP = HERE / "tmp"
TMP.mkdir(exist_ok=True)

image = Image.open(SOURCE).convert("RGBA")
width, height = image.size
rgba = image.tobytes()
(TMP / "source.rgba").write_bytes(rgba)

# Transparent pixels are forced to a single palette entry so PNG-8 can emulate
# transparency with a one-bit tRNS chunk (the format has no partial alpha).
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
    # Median-cut may return fewer colors than requested (e.g. a monochrome
    # source quantized to 4/8 colors). PLTE must still contain `colors`
    # entries, otherwise a tRNS chunk of `colors` bytes is invalid and
    # browsers ignore it, showing palette index 0 as opaque black.
    while len(palette) < colors * 3:
        palette.extend(b"\x00\x00\x00")
    indices = bytearray(quantized.tobytes())

    # Transparent pixels were painted black before quantization, so they share
    # one palette entry. Move that entry to index 0 by swapping it with index 0,
    # otherwise opaque pixels that happen to use index 0 would turn transparent.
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
        scanlines.append(0)          # PNG filter type 0 (none)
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

for depth in (2, 3, 4):
    colors = 1 << depth
    # PNG spec only allows bit depths 1/2/4/8. For 3 we still restrict the
    # palette to 2^depth colors but store 8-bit indices (same size as PNG-8).
    stored_bits = depth if depth in (1, 2, 4, 8) else 8
    name = f"png8-{depth}bit.png"
    write_png8(colors, stored_bits, ASSETS / name)
    manifest["png8"].append({"label": f"{depth} bit", "depth": depth,
                             "file": name, "bytes": (ASSETS / name).stat().st_size})

for quality in (10, 20, 30):
    name = f"webp-q{quality}.webp"
    image.save(ASSETS / name, format="WEBP", quality=quality, method=6)
    manifest["webp"].append({"label": f"Q{quality}", "quality": quality,
                             "file": name, "bytes": (ASSETS / name).stat().st_size})

(HERE / "samples.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
print(json.dumps(manifest, ensure_ascii=False, indent=2))
