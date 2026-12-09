# VADG Format — Variable Alpha Depth Graphic

> An open raster image format for UI assets. Both the color index bit depth and the alpha bit depth can be chosen to fit the actual content (0–16 bits). By default the two layers are compressed independently; an optional joint RGBA palette with alpha can shrink files further. For images with few colors and low bit depths, VADG is smaller than PNG / JPEG / WebP without sacrificing pixel accuracy.

[中文版 / Chinese](README_ZH.md)

![spec version](https://img.shields.io/badge/spec-v1.1--Draft-blue) ![status](https://img.shields.io/badge/status-Draft-orange) ![extension](https://img.shields.io/badge/.vadg-image%2Fvnd.vadg-green)

- **Format name**: VADG (Variable Alpha Depth Graphic)
- **File extension**: `.vadg`; **magic number**: `A5 56 41 44 47 0D 0A 1A 0A`
- **MIME type**: `image/vnd.vadg` (`image/x-vadg` in compatibility-constrained environments)
- **Current specification**: `VADG_格式规格说明书_v1.0.md` (draft; text updated to **v1.1 / Rev.27**: compact layout, S8 extended to the standalone RGB index layer, S4/CTX_ARITH removed)
- **Suggested repository name**: `vadg-image-format` (there are hundreds of GitHub repositories containing `vadg`, including same-named ones, hence the suffix; the format name, all APIs and the magic number remain unchanged)

---

## Table of Contents

- [Why VADG](#why-vadg)
- [Format Overview](#format-overview)
- [Schemes and Selection](#schemes-and-selection)
- [A Minimal VADG File (and Target Domains)](#a-minimal-vadg-file-and-target-domains)
- [Repository Layout and Build](#repository-layout-and-build)
- [Browser Decoding and Transcoding](#browser-decoding-and-transcoding)
- [Versioning and Compatibility Policy](#versioning-and-compatibility-policy)
- [Implementation Safety Notes](#implementation-safety-notes)
- [Decoder Conformance Levels](#decoder-conformance-levels)
- [Contributing](#contributing)
- [Glossary](#glossary)
- [References and License](#references-and-license)

---

## Why VADG

Logos, UI icons, buttons, textures and sprites share a fixed set of traits: a theme typically uses only a dozen to a few dozen colors (icons often fall in the 4–32 color range), and almost every alpha value is either fully transparent or fully opaque — only rounded corners, strokes, shadows and antialiased edges need intermediate values. This makes "lowering the bit depth to what the content actually needs" the most effective way to shrink a file: color indices down to 2–5 bits and alpha down to 1–4 bits cut size by multiples with almost no visible difference.

Existing formats do not offer this freedom:

| Existing format | Problem on UI assets |
| --- | --- |
| **PNG-32 / PNG-24** | Alpha is fixed at 8 bits; even a binary mask pays 8 bits per pixel. |
| **PNG-8 (paletted)** | Transparency is tied to palette entries (one alpha per `tRNS` entry), so "same color, different opacity" cannot be expressed; antialiased edges are forced into fully transparent / fully opaque buckets, producing jaggies and white halos. |
| **WebP (lossless VP8L)** | Color and alpha are still organized at a fixed 8 bits; for flat-color, low-color UI assets it typically cannot match PNG-8 in size. |
| **WebP / JPEG (lossy)** | 8×8 block DCT and quantization change pixels: button colors drift from design values, 1px strokes vary in thickness, corners blur; UI geometry and color values are themselves design expression and should not be approximated by "looks close enough". |

VADG cleanly separates "smaller files" from "altered pixels":

- **Bit depth belongs to the encoder**: `color_depth` and `alpha_depth` each take 0–16 bits. A 4-color icon uses a 2-bit color index plus 4-bit alpha — 6 bits per pixel — while edges still retain discernible semitransparent transitions.
- **Two independently compressed layers**: under INDEXED, both the RGB index layer and the alpha index layer can use `S8` (bit planes + neighborhood context), compressing the spatial correlation of the index matrices, losslessly.
- **Joint RGBA palette (optional)**: for assets with "few colors × few alpha levels", a sparse palette including alpha (`flags.bit5`) is built and compared in memory against the two-layer scheme; the smaller one is chosen automatically. Decoded pixels are byte-for-byte identical.
- **Pixel-exact**: output color values match CSS / theme design values exactly, with no color drift from filtering; suitable for automated visual regression and 1x/2x/3x multi-density exports.

> The descriptions of existing formats above are qualitative statements about their published encoding methods, intended to explain design motivation rather than benchmark conclusions. For real selection decisions, measure size and quality on your own asset set.

In one sentence: **precision should be allocated on demand, not dictated by the format.** VADG does not aim to win on every image; it returns the three degrees of freedom normally hard-coded into a format — bit depth, representation model and compression strategy — to its users in the specific domain of UI graphics and icons, while keeping PNG's time-proven chunk structure and error-handling discipline.

### Measured Comparison: Green Icon (64×64)

![Green icon format comparison: VADG vs PNG-8 vs WebP](docs/images/green-icon-comparison.png)

Using a green circular download icon as the sample (source 1,416 B, 57 alpha levels, antialiased semitransparent edges), three size-matched tiers are compared side by side. Pixels are shown at 3× scale with a checkerboard for transparency; data is from `JavaScript/usage-demo/format-comparison/samples.json`:

| Tier | VADG (joint RGBA palette) | PNG-8 (indexed + `tRNS`) | WebP (lossy) |
| --- | --- | --- | --- |
| 1 | 5 colors (1 semitransparent) · **314 B** | 2 bit · 346 B | Q10 · 634 B |
| 2 | 6 colors (2 semitransparent) · **361 B** | 3 bit · 449 B | Q20 · 672 B |
| 3 | 7 colors (3 semitransparent) · **386 B** | 4 bit · 638 B | Q30 · 710 B |

**Quality findings**:

- **VADG**: smallest at every tier, while **preserving antialiased edges** — each joint-palette entry carries its own RGBA, so more semitransparent slots mean smoother transitions; **no color shift and no geometric distortion**, with decoded pixels byte-for-byte identical to the source.
- **PNG-8**: also small and **color-exact** (palette colors are precise), but `tRNS` expresses only 1 bit of transparency, forcing antialiased edges into fully transparent / fully opaque buckets — **visible jaggies on edges**.
- **WebP (lossy)**: actually the largest at each tier, and the lossy transform introduces **color shifts and blocky distortion** — artifacts along the arrow's diagonal edges and the green rim.

All three VADG tiers are smaller than their PNG-8 and WebP counterparts; the largest (386 B) is under 61% of PNG-8 4-bit (638 B) and about 54% of WebP Q30 (710 B). The interactive comparison (click images to zoom) is at `JavaScript/usage-demo/format-comparison/index.html`.

> This is a measurement on a specific sample, illustrating design trade-offs. For real selection decisions, measure size and quality on your own asset set.

---

## Format Overview

VADG is an **open format**: it specifies "how to write a self-describing organization of an image into a file", while the actual organization is up to the encoder. The customizable dimensions are **orthogonal**; any legal combination uses the same file structure, and a decoder can fully determine "how this image is organized" after reading the 36-byte header:

| Dimension | Field | Allowed values |
| --- | --- | --- |
| Indexed-color mode | `color_model` | `0x00` = yes (`INDEXED`, palette + indices) / `0x01` = no (`NON_INDEXED`, no palette) |
| Alpha layer present | `alpha_depth` + `flags.bit1` | `0` = no separate alpha layer (under a joint palette alpha comes from entry A; bit1 is still 1); `1–16` = chosen bit depth |
| Palette layout | `flags.bit5` | `0` = two independent palettes (default); `1` = joint RGBA palette (INDEXED only) |
| RGB layer bit depth | `color_depth` + `color_format` | 1–16 bits; index width in INDEXED, bits per channel in NON_INDEXED |
| Alpha layer bit depth | `alpha_depth` + `alpha_format` | 1–16 bits; U8 / U16 / F16 / F32 |
| Compression per layer | `color_scheme_id` / `alpha_scheme_id` | `S0`/`S8` chosen independently per layer, or `CUSTOM` (0xFF) self-described |
| Filtering per layer | per-layer `filter_method` | None / Sub / Up / Average / Paeth; the two layers may differ |
| Layer storage order | `flags.bit0` | color layer first / alpha layer first |
| Additional metadata | ancillary chunks (`chunk_id ≥ 0x80`) | color space, ICC, gamma, physical size, background color, orientation, time, custom `meta`/`extd` |

Developers can therefore derive **private formats** from the VADG skeleton: fix certain field values, implement only the schemes in use, plug in proprietary algorithms via `CUSTOM`, and carry business data in `extd`/`meta`. Ancillary chunks can be safely skipped by unknown decoders, so derived formats still interoperate at a basic level with general decoders. The specification publishes every field definition and codec flow and is by itself a complete implementation basis.

---

## Schemes and Selection

The two scheme fields in the header share one registry:

| ID | Name | Stage pipeline | Model | Layers | Lossy | Decode level |
| --- | --- | --- | --- | --- | --- | --- |
| `0x00` | `S0` / NONE | empty (uncompressed) | both | both | no | L1 |
| `0x08` | `S8` / ALPHA_PLANE_CTX | bit planes + neighborhood context | INDEXED only | alpha, standalone RGB index color layer, bit5=1 joint palette color layer | no | L2 |
| `0xFF` | `CUSTOM` | self-described by the layer's `stages` | both | both | depends | L3 |

`0x04` (S4) and `0x05` (CTX_ARITH) have been permanently retired as of Rev.27 and must not be reused.

The following are **empirical recommendations** (not written into files, not format requirements); UI assets are mostly INDEXED, and real gains should be measured on complete file byte counts:

| Combination | Model | UI scenario | Color layer | Alpha layer |
| --- | --- | --- | --- | --- |
| `R1` | INDEXED | icons / textures / sprites (near-binary alpha + antialiased edges) | `S8` (filter 0) | `S8` (filter 0) |
| `R2` | INDEXED | buttons / cards / UI elements with gradient transitions | `S8` (filter 0) | `S8` (filter 0) |
| `R3` | INDEXED | opaque UI assets / flat-color backgrounds | `S8` (filter 0) | `S0` (`alpha_depth=0`) |
| `R4` | INDEXED | very small images or L1 compatibility | `S0` | `S0` |

> The boundary between indexed and non-indexed modes is roughly where the palette approaches fullness (index bit depth ≥ 8); UI assets have few colors, so INDEXED is clearly better. Evaluating total size must compare complete file bytes — `compression_ratio` is a per-layer field and does not reflect gains from omitting palette data.

---

## A Minimal VADG File (and Target Domains)

Take a 2×2 indexed image as an example (see specification Appendix B): a 9-byte signature + a 27-byte header (including CRC) + `RGB_PLT` (palette) + `RGB_LYR` (layer) + `IEND`. Once the header is written, everything is determined: whether a palette is used, whether alpha exists, each layer's bit depth and compression scheme, and the chunk order — no external configuration needed. The palette entry count is not stored in the header; it is derived from chunk length ÷ bytes per entry, and non-powers of two are allowed (e.g. 5 colors need only 5 entries at 3-bit depth).

### Target Domains

VADG focuses on UI graphics and icons, where low color counts and low bit depths give clear advantages. For **small icons**, VADG files can approach SVG in size, which is useful in environments without SVG support (embedded systems), and its decoder is far smaller than an SVG decoder. It does not target photographs, animation or interlacing — those scenarios already have mature ecosystems and better size/quality trade-offs in PNG / JPEG / WebP.

**Good fits**: UI icons / sprites / textures (near-binary alpha + antialiasing); buttons / cards / decorative UI elements (must match design tokens exactly); pixel art with precise palette control; UI assets archived "to a bit-depth budget" (the same image exported at 1/3/8/16-bit alpha).

**Poor fits**: animation / multi-frame (`flags.bit3` is reserved and must be 0); interlacing (only `interlace_method = 0` is allowed); photographs / continuous-tone assets; scenarios requiring plug-and-play ecosystem compatibility (VADG has no native browser or mainstream image library support yet — you must ship a decoder).

---

## Repository Layout and Build

The repository is split by language/platform into C/C++ and JavaScript lines, each containing `codec-lib` (reusable library) and `usage-demo` (runnable examples / tools).

| Path | Contents |
| --- | --- |
| `README.md` | Project overview and format quick reference (this document, English) |
| `README_ZH.md` | Chinese version of this document |
| `C_C++/使用说明.md` / `JavaScript/使用说明.md` | Full getting-started guides for both platforms (build / integration / API / examples / FAQ) |
| `VADG_格式规格说明书_v1.0.md` | Complete normative text; basis for implementation and conformance testing |
| `C_C++/codec-lib/` | C++17 reference codec: C ABI header, implementation, CMake and tests |
| `C_C++/usage-demo/viewer-vc/` | Win32 / GDI+ viewer and encoder tool (optional, requires GDI+) |
| `C_C++/usage-demo/viewer-qt/` | Cross-platform Qt viewer / transcoder, statically linked to the codec |
| `C_C++/usage-demo/tools/` | Historical experiments and validation programs, not part of the core library |
| `JavaScript/codec-lib/` | JS library for reuse: ESM entry, algorithm sources, single-file minified builds and API docs |
| `JavaScript/usage-demo/` | Node project: build / test scripts and code; `viewer/` opens directly by double-click |
| `release/v1.1.0/` | GitHub Release attachment layout of prebuilt artifacts |
| `.github/workflows/release.yml` | Automatically builds all variants and uploads them on `v*` tags |
| `LICENSE` | Apache License 2.0 |

### Building the Reference Codec

Requires CMake ≥ 3.16 and a C++17 compiler:

```bash
cmake -S C_C++/codec-lib -B build
cmake --build build
cd build && ctest --output-on-failure
```

Outputs are a dynamic library (`vadg.dll` / `libvadg.so`) and the test program; the public API is in `C_C++/codec-lib/include/vadg_codec.h`.

### Prebuilt Release Package

`release/v1.1.0/` follows the GitHub Release attachment structure, with both "decode-only" and "full encode-decode" builds on every platform:

```text
release/v1.1.0/
├── C_C++/{win-x64,win-x86}/{dynamic,static}/{decode-only,encode-decode}/
└── JavaScript/{decode-only,encode-decode,viewer}/
```

- **C++**: `-DVADG_DECODE_ONLY=ON` builds the decode-only variant, the `vadg_static` target builds static libraries, and `vadg_test` is always built in full. All 8 variants are built with MinGW-w64 GCC 16.2 using size optimization (`-Os` + section GC + exceptions/RTTI disabled + strip; CMake option `VADG_SIZE_OPT` is on by default), reducing size by 72–78%; the DLLs depend only on `KERNEL32.dll` and `msvcrt.dll`, and all passed round-trip self-tests and independent link verification.
- **JavaScript**: `vadg-decode.min.js` is decode-only; `vadg-all.min.js` exposes both `VADG` and `VADGEncoder`; `viewer/` provides a viewer / transcoder page that opens directly by double-click.
- See `release/v1.1.0/README.md` and `BUILD_MATRIX.md` for details; `SHA256SUMS.txt` covers all files in the release directory.

### Optional Viewers

- **Win32**: run `C_C++/usage-demo/viewer/build.bat` in a "Developer Command Prompt for VS"; without MSVC, run `build_zig.bat` (requires Zig). At runtime, place `vadg.dll` next to `vadg_viewer.exe`.
- **Qt (cross-platform)**: requires Qt 5.15+ or Qt 6 Widgets:

  ```bash
  cmake -S C_C++/usage-demo/viewer-qt -B build-viewer-qt
  cmake --build build-viewer-qt
  ```

---

## Browser Decoding and Transcoding

`JavaScript/codec-lib/` holds the library files for reuse; every single-file build is an IIFE with zero external dependencies. Once included in a static page, a canvas plus a URL is enough to display an image:

```html
<canvas id="view"></canvas>
<script src="./vadg-decode.min.js"></script>
<script>VADG.render('#view', './image.vadg');</script>
```

Transcode PNG / JPEG / WebP etc. to `.vadg`:

```html
<input id="file" type="file" accept="image/*">
<script src="./vadg-encode.min.js"></script>
<script>
  document.getElementById('file').addEventListener('change', async (e) => {
    VADGEncoder.downloadVadg(await VADGEncoder.imageToVadg(e.target.files[0]), 'image.vadg');
  });
</script>
```

**One-click auto optimization**: `encodeVadgAuto` takes decoded RGBA8888 bytes; the encoder counts distinct color / alpha levels, clusters near-identical colors and chooses the minimum bit depth (e.g. drops the alpha layer entirely for a fully opaque image), then exhaustively evaluates all legal schemes for the smallest result. Since Rev.24 it also builds a joint RGBA palette candidate from the same quantization and compares complete file bytes against the two-layer scheme. C++ reports the chosen parameters through `VadgAutoResult`; JS returns analysis information via `encodeVadgAutoDetailed()` (`analysis.jointPalette`). All three viewers have an "auto optimize" button, and both language implementations produce byte-for-byte identical output.

**Manually limiting the joint palette size**: the browser viewer offers "joint palette colors N" plus "semitransparent colors to keep". Fully transparent pixels are merged into a single entry; semitransparent colors exclusively occupy the reserved slots (default `max(0, floor(log2(N/8)))`: 0 for N<16, 1 for 16–31, 2 for 32–63, 3 for 64–127, 4 for 128–255, 5 from 256; updated automatically when N changes and manually overridable); opaque colors take the remaining slots, and the two classes never compete. Representative values come from frequency-weighted clustering of the real alpha histogram (not equidistant fixed steps); RGB values indistinguishable to the eye are merged by perceptual distance; when a class has more combinations than slots and its first few entries cover over 80% of that class's pixels, the high-frequency entries are taken directly to preserve the silhouette, otherwise slots are assigned after three-level deduplication ("perceptual color group → exact RGB → appended alpha level") using `count^0.5 × distance²` as the selection score; remaining empty slots are filled by reconstruction error; finally slots are sorted by Morton RGB locality (alpha as secondary key) before index mapping, improving S8 bit-plane context compression (lossless, S0 size unchanged, manually specified palettes are not reordered). The library API is `buildJointPaletteLimited()` or `encodeVadg({jointMaxColors, jointSemiColorCount, jointColorMergeEpsilon, jointOutlineCoverage})`.

For API details see `JavaScript/codec-lib/README.md`; for build / test and page instructions see `JavaScript/usage-demo/README.md`.

---

## Versioning and Compatibility Policy

**v1.1 changes (Rev.25–27)**

- Encoders now write the compact LayerData with `version_minor=1` by default: `raw_size`/`compressed_size` narrowed from u64 to u32, `compression_ratio` removed; official-scheme stages are derived from header fields and no longer written into the file (only `CUSTOM` keeps self-description), and all-zero `cspc` chunks are omitted.
- Decoders read both the v1.1 compact layout and the v1.0 legacy layout (including the old 52-byte header) according to `version_minor`.
- Rev.26: `S8` extended to the standalone RGB index color layer under INDEXED, no longer limited to alpha and the joint palette; `filter_method` is still forced to 0.
- Rev.27: `S4` (0x04) and `CTX_ARITH` (0x05) completely removed and their IDs permanently retired; schemes converge to S0/S8/CUSTOM and the only algorithmic building block is `ALPHA_PLANE_CTX`. Measurements show S8 generally performs better on structured index matrices, and decoder size shrank after removing the interval coder.
- Implementations removed the retired S1/RLE/Huffman, route filter 0 through `memcpy`, and provide compile-time switches for auto encoding, the joint palette and filters 1–4.

**Compatibility rules**

- **Minor version bump**: backward-compatible extensions such as new ancillary chunks, algorithm IDs, enum values or flag bits; older decoders skip unknown ancillary chunks by value-range rules.
- **Major version bump**: incompatible changes such as signature, byte order, header field structure, common chunk structure or critical chunk semantics.
- **One-way compatibility**: new decoders read v1.0 files and the old 52-byte header; old decoders cannot read v1.1 files. The `color_model` field occupies a formerly reserved byte (previously required to be 0), so files written before it was introduced are recognized correctly by new decoders, but old decoders reject `color_model = 1` because a reserved bit is non-zero.

The specification is still a **draft**; since no formal release has been made, no migration path for old files is required.

---

## Implementation Safety Notes

- **Integer overflow**: all `2^d`, `N×B`, `H×row_bytes` and `W×3×color_depth` computations must use integers of at least 64 bits.
- **Memory and size limits**: recommended caps `raw_size ≤ 1 GiB` and `width×height ≤ 2^30`; exceeding them may be treated as a fatal error. INDEXED palettes are always ≤512 KiB.
- **Decompression bombs**: limit the expansion ratio between `compressed_size` and `raw_size` (e.g. ≤1000:1).
- **Segment count**: cap the number of segments in a single logical body (e.g. ≤65535) to prevent malicious construction of huge numbers of tiny chunks.
- **Proprietary algorithms / formats**: accept only trusted sources and avoid executing untrusted parameters.
- **`compression_ratio` is a hint only** (v1.0): never use it in place of `raw_size`/`compressed_size` for length calculation or memory allocation.

---

## Decoder Conformance Levels

| Level | Schemes that must be supported | Capabilities that must be supported |
| --- | --- | --- |
| **L1 Basic** | Files with `S0` in both scheme fields (either model) | Signature and header (including CRC), `color_model` determination, critical chunks (including segments), filter 0, palette layouts for both models, critical/ancillary chunk rules, fatal error handling |
| **L2 Standard** | `S0`, `S8` | L1 + `ALPHA_PLANE_CTX` + common ancillary chunks (`cspc`/`gama`/`phys`/`bkgd`/`ornt`/`time`/`meta`) |
| **L3 Complete** | `S0`/`S8`/`CUSTOM` | L2 + `CUSTOM` self-described stages + `iccp`/`comp`/`extd` + very large layer segment handling |

A decoder must not claim a level beyond what it actually supports; the two scheme fields are evaluated independently.

---

## Contributing

VADG is at the "draft specification + reference implementation" stage. Contributions are welcome in these areas:

1. **Reference implementations**: encoder and decoder (start with L1, then work up to L2/L3), with cross-language consistency cases.
2. **Conformance test suite**: legal and illegal samples covering every check in specification chapter 13 (especially model bindings #26/#27 and critical chunk set consistency #29).
3. **Benchmarks**: measure complete file byte counts and encode/decode time for each scheme on real image sets.
4. **Specification errata**: for anything that conflicts with implementations, is ambiguous or internally inconsistent, please open an Issue describing the scenario and expected behavior.

When submitting a PR, please update all affected sections — quick-reference tables, checklists, conformance claims and pseudocode are cross-linked in the specification, so a change in one place usually requires a full-document pass. Repository URL, CI status and code of conduct will be added once initialized.

---

## Glossary

| Term | Meaning |
| --- | --- |
| Bit depth | In INDEXED, the index width (determines the addressable limit `2^depth`; the actual entry count comes from chunk length and need not be a power of two); in NON_INDEXED, the bits per channel or per alpha sample (1–16) |
| Representation model | `color_model` indicates indexed mode: `0` = yes (INDEXED), `1` = no (NON_INDEXED, no palette) |
| Layer | Color layer or alpha layer, each with independent pixel data, filtering and compression pipeline; only one color layer remains in joint-palette mode |
| Joint palette | `flags.bit5` selects "two independent palettes" or "a single joint RGBA palette"; INDEXED only |
| Stage (Stage) | One operation in a compression pipeline, carrying `algorithm_id`, `params` and `compressed_size` |
| Scheme | A predefined stage pipeline for one layer, selected by `color_scheme_id`/`alpha_scheme_id`, implying its applicable model and layer |
| Scanline | The (packed) byte sequence for one row of pixels, top to bottom, left to right within a row |
| Segment | `chunk_data` of consecutive chunks of the same type concatenated into one logical data body (layers only) |
| Critical / ancillary chunk | Distinguished by the high bit of `chunk_id`: must be understood (critical) or may be safely ignored (ancillary) |
| Lossy | Pixels are not reproduced exactly after encoding; flagged by `flags.bit4` (`COLOR_QUANTIZED`) |

---

## References and License

| Document | Purpose |
| --- | --- |
| PNG specification (ISO/IEC 15948:2004 / W3C PNG 1.2) | Design reference for chunk structure, CRC, row filters, gamma/chromaticity/physical dimensions, etc. |
| ICC.1 | Color profiles embedded in `iccp` chunks |
| IEEE 754-2008 | Bit patterns for `F16`/`F32` floating-point alpha |
| RFC 3629 (UTF-8) | Text encoding in `meta` chunks |

VADG borrows the **ideas** rather than the concrete values of these mature formats: the signature's first byte is independently chosen as `0xA5` to clearly distinguish it from PNG, chunk types are 1-byte IDs to save overhead, and original features such as variable bit depth, independent two-layer compression and configurable layer order are retained.

This project is licensed under the [Apache License 2.0](LICENSE). The specification text and reference implementations are provided under the same license; contributed code must follow it as well.
