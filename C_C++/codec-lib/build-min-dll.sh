#!/usr/bin/env bash
# Build the smallest practical decode-only VADG DLL (Windows x64).
# Requires the `ziglang` Python package (python -m ziglang); no MSVC/MinGW install needed.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$ROOT/build-min/vadg_decode.dll}"
OBJ="$ROOT/build-min/obj"
ZIG=(python -m ziglang)

mkdir -p "$(dirname "$OUT")" "$OBJ"

# Two-stage build: -nostdlib also hides compiler headers, so keep the
# normal include search for compilation and drop the runtime only at link
# time. The result imports just three KERNEL32 functions (no UCRT / VC++).
FLAGS=(
  -target x86_64-windows-gnu -std=c++17 -Oz
  -fno-exceptions -fno-rtti -ffunction-sections -fdata-sections
  -DVADG_DECODE_ONLY=1 -DVADG_ENABLE_AUTO=0
  -DVADG_ENABLE_JOINT=0 -DVADG_ENABLE_FILTERS=0
  -I"$ROOT/include"
)
for src in vadg_common vadg_algorithms vadg_codec vadg_nocrt_shim; do
  "${ZIG[@]}" c++ "${FLAGS[@]}" -c "$ROOT/src/$src.cpp" -o "$OBJ/$src.o"
done

"${ZIG[@]}" c++ -target x86_64-windows-gnu -nostdlib -shared \
  -Wl,-e,DllMain -Wl,--gc-sections -lkernel32 -s \
  "$OBJ/vadg_common.o" "$OBJ/vadg_algorithms.o" \
  "$OBJ/vadg_codec.o" "$OBJ/vadg_nocrt_shim.o" \
  -o "$OUT"

# Also emit the import library so callers can link statically against the DLL.
OUTDIR="$(dirname "$OUT")"
STEM="$(basename "$OUT" .dll)"
DEF="$OUTDIR/$STEM.def"
printf 'LIBRARY %s.dll\nEXPORTS\n' "$STEM" > "$DEF"
for sym in decodeVadg vadgBufferFree vadgImageFree vadgAlgorithmName \
           vadgLibraryVersion vadgSchemeName; do
  printf '    %s\n' "$sym" >> "$DEF"
done
"${ZIG[@]}" dlltool -d "$DEF" -D "$STEM.dll" -l "$OUTDIR/$STEM.lib"
# Zig's -nostdlib link may drop a stray import lib named after the first
# object; keep only the intentionally generated one.
find "$OUTDIR" -maxdepth 1 -name '*.lib' ! -name "$STEM.lib" -delete

wc -c "$OUT"
