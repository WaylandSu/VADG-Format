#include "../include/vadg_codec.h"
#include "vadg_common.h"
#include "vadg_algorithms.h"

#include <stdlib.h>
#include <string.h>

namespace vadg {
namespace {

/* ---------- constants ---------- */

const uint8_t SIGNATURE[9] = {0xA5, 'V', 'A', 'D', 'G', 0x0D, 0x0A, 0x1A, 0x0A};
const uint8_t ID_RGB_PLT = 0x00, ID_RGB_LYR = 0x01, ID_ALF_PLT = 0x02;
const uint8_t ID_ALF_LYR = 0x03, ID_IEND = 0x04;
const size_t MAX_CHUNK = 0x7FFFFFFFu;
const size_t SEGMENT_SIZE = 8u * 1024u * 1024u;
const uint64_t MAX_RAW_SIZE = 1ull << 30;
const uint64_t MAX_PIXELS = 1ull << 30;
const uint8_t FORMAT_VERSION_MAJOR = 1;
const uint8_t FORMAT_VERSION_MINOR = 1; /* v1.1 compact LayerData */

#ifndef VADG_ENABLE_FILTERS
#define VADG_ENABLE_FILTERS 1
#endif
#ifndef VADG_ENABLE_JOINT
#define VADG_ENABLE_JOINT 1
#endif
#ifndef VADG_ENABLE_AUTO
#define VADG_ENABLE_AUTO 1
#endif
/* Decode-only builds target current v1.1 files only: no v1.0 headers, no
 * CUSTOM stage descriptors and no legacy Stage-list validation. Full builds
 * (including tests) keep all compatibility paths. */
#ifndef VADG_MINIMAL_DECODER
# if defined(VADG_DECODE_ONLY)
#  define VADG_MINIMAL_DECODER 1
# else
#  define VADG_MINIMAL_DECODER 0
# endif
#endif

struct Color { uint8_t r = 0, g = 0, b = 0, a = 255; };

/* ---------- STL-free algorithm helpers (Vec-based) ---------- */

/* A (Color, weight) pair, previously std::pair<Color, uint32_t>. */
struct ColorSample {
    Color c;
    uint32_t weight;
};

/* A (uint32 key, uint16 index) pair, previously std::map<uint32_t,uint16_t>. */
struct KeyIdx {
    uint32_t key;
    uint16_t idx;
};

template <class T>
struct Ascending {
    bool operator()(const T& a, const T& b) const { return a < b; }
};

struct KeyIdxLess {
    bool operator()(const KeyIdx& a, const KeyIdx& b) const { return a.key < b.key; }
};

/* Stable merge sort (same pattern as vadg_algorithms.cpp), no <algorithm>. */
template <class T, class Less>
void portSort(T* a, size_t n, Less less) {
    if (n < 2) return;
    Vec<T> buf(n);
    for (size_t width = 1; width < n; width *= 2) {
        for (size_t lo = 0; lo < n; lo += 2 * width) {
            size_t mid = lo + width < n ? lo + width : n;
            size_t hi = mid + width < n ? mid + width : n;
            size_t i = lo, j = mid, k = lo;
            while (i < mid && j < hi) buf[k++] = less(a[j], a[i]) ? a[j++] : a[i++];
            while (i < mid) buf[k++] = a[i++];
            while (j < hi) buf[k++] = a[j++];
        }
        for (size_t t = 0; t < n; ++t) a[t] = buf[t];
    }
}

/* First slot with key >= / > the given key (binary search on sorted Vec). */
template <class T>
size_t lowerBoundKey(const Vec<T>& v, uint32_t key) {
    size_t lo = 0, hi = v.size();
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (v[mid].key < key) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

template <class T>
size_t upperBoundKey(const Vec<T>& v, uint32_t key) {
    size_t lo = 0, hi = v.size();
    while (lo < hi) {
        size_t mid = lo + (hi - lo) / 2;
        if (v[mid].key <= key) lo = mid + 1;
        else hi = mid;
    }
    return lo;
}

/* Vec has no operator==; used where std::vector comparison was used. */
template <class T>
bool vecEqual(const Vec<T>& a, const Vec<T>& b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); ++i) if (!(a[i] == b[i])) return false;
    return true;
}

/* ---------- small numeric helpers ---------- */

uint16_t scaleDown(uint32_t v, uint8_t depth) {
    uint32_t max = (1u << depth) - 1;
    if (max == 0) return 0;
    return uint16_t((v * max + 127) / 255);
}

uint8_t scaleUp(uint32_t v, uint8_t depth) {
    uint32_t max = (1u << depth) - 1;
    if (max == 0) return 0;
    return uint8_t((v * 255 + max / 2) / max);
}

uint16_t floatToHalf(float f) {
    uint32_t bits = 0;
    memcpy(&bits, &f, 4);
    uint32_t sign = (bits >> 16) & 0x8000u;
    int exp = int((bits >> 23) & 0xFFu) - 127 + 15;
    uint32_t mant = bits & 0x7FFFFFu;
    if (((bits >> 23) & 0xFFu) == 0) return uint16_t(sign);
    if (exp <= 0) return uint16_t(sign);
    if (exp >= 31) return uint16_t(sign | 0x7C00u);
    return uint16_t(sign | (uint32_t(exp) << 10) | (mant >> 13));
}

float halfToFloat(uint16_t h) {
    uint32_t sign = uint32_t(h & 0x8000u) << 16;
    uint32_t exp = (h >> 10) & 0x1Fu;
    uint32_t mant = h & 0x03FFu;
    uint32_t bits = 0;
    if (exp == 0) {
        if (mant == 0) bits = sign;
        else {
            while (!(mant & 0x0400u)) { mant <<= 1; --exp; }
            exp += 127 - 15 + 1;
            mant &= 0x03FFu;
            bits = sign | (exp << 23) | (mant << 13);
        }
    } else if (exp == 31) {
        bits = sign | 0x7F800000u | (mant << 13);
    } else {
        bits = sign | ((exp + 127 - 15) << 23) | (mant << 13);
    }
    float f = 0;
    memcpy(&f, &bits, 4);
    return f;
}

uint8_t alphaFromF16(uint16_t h) {
    float f = halfToFloat(h);
    if (!(f > 0)) return 0;
    if (f >= 1) return 255;
    return uint8_t(f * 255 + 0.5f);
}

uint8_t alphaFromF32(uint32_t bits) {
    float f = 0;
    memcpy(&f, &bits, 4);
    if (!(f > 0)) return 0;
    if (f >= 1) return 255;
    return uint8_t(f * 255 + 0.5f);
}

/* ---------- palette formats ---------- */

size_t colorEntryBytes(uint8_t format) {
    switch (format) {
        case 0: case 2: return 3;
        case 1: case 3: return 4;
        case 4: return 1;
        case 5: return 2;
        case 6: return 6;
        case 7: return 8;
        default: return 0;
    }
}

size_t alphaEntryBytes(uint8_t format) {
    switch (format) {
        case 0: case 2: return 2;
        case 1: return 1;
        case 3: return 4;
        default: return 0;
    }
}

void writeColorEntry(ByteWriter& w, uint8_t format, const Color& c) {
    uint8_t luma = uint8_t((77u * c.r + 150u * c.g + 29u * c.b + 128u) / 256u);
    switch (format) {
        case 0: w.u8(c.r); w.u8(c.g); w.u8(c.b); break;
        case 1: w.u8(c.r); w.u8(c.g); w.u8(c.b); w.u8(c.a); break;
        case 2: w.u8(c.b); w.u8(c.g); w.u8(c.r); break;
        case 3: w.u8(c.b); w.u8(c.g); w.u8(c.r); w.u8(c.a); break;
        case 4: w.u8(luma); break;
        case 5: w.u16(uint16_t(luma) * 257u); break;
        case 6: w.u16(c.r * 257u); w.u16(c.g * 257u); w.u16(c.b * 257u); break;
        case 7: w.u16(c.r * 257u); w.u16(c.g * 257u); w.u16(c.b * 257u); w.u16(c.a * 257u); break;
        default: break;
    }
}

Color readColorEntry(ByteReader& r, uint8_t format) {
    Color c;
    switch (format) {
        case 0: r.u8(c.r); r.u8(c.g); r.u8(c.b); break;
        case 1: r.u8(c.r); r.u8(c.g); r.u8(c.b); r.u8(c.a); break;
        case 2: r.u8(c.b); r.u8(c.g); r.u8(c.r); break;
        case 3: r.u8(c.b); r.u8(c.g); r.u8(c.r); r.u8(c.a); break;
        case 4: { uint8_t l; r.u8(l); c.r = c.g = c.b = l; break; }
        case 5: { uint16_t l; r.u16(l); c.r = c.g = c.b = uint8_t(l >> 8); break; }
        case 6: {
            uint16_t v;
            r.u16(v); c.r = uint8_t(v >> 8);
            r.u16(v); c.g = uint8_t(v >> 8);
            r.u16(v); c.b = uint8_t(v >> 8);
            break;
        }
        case 7: {
            uint16_t v;
            r.u16(v); c.r = uint8_t(v >> 8);
            r.u16(v); c.g = uint8_t(v >> 8);
            r.u16(v); c.b = uint8_t(v >> 8);
            r.u16(v); c.a = uint8_t(v >> 8);
            break;
        }
        default: break;
    }
    return c;
}

void writeAlphaEntry(ByteWriter& w, uint8_t format, uint8_t a) {
    switch (format) {
        case 0: w.u16(uint16_t(a) * 257u); break;
        case 1: w.u8(a); break;
        case 2: w.u16(floatToHalf(a / 255.0f)); break;
        case 3: {
            float f = a / 255.0f;
            uint32_t bits = 0;
            memcpy(&bits, &f, 4);
            w.u32(bits);
            break;
        }
        default: break;
    }
}

uint8_t readAlphaEntry(ByteReader& r, uint8_t format) {
    switch (format) {
        case 0: { uint16_t v; r.u16(v); return uint8_t(v >> 8); }
        case 1: { uint8_t v; r.u8(v); return v; }
        case 2: { uint16_t v; r.u16(v); return alphaFromF16(v); }
        case 3: { uint32_t v; r.u32(v); return alphaFromF32(v); }
        default: return 255;
    }
}

/* ---------- median cut palette ---------- */

Vec<Color> medianCut(const Vec<ColorSample>& samples, size_t maxColors) {
    struct Box { Vec<ColorSample> items; };
    Vec<Box> boxes;
    Box initial;
    initial.items.reserve(samples.size());
    for (size_t i = 0; i < samples.size(); ++i) initial.items.push_back(samples[i]);
    boxes.push_back(initial);

    while (boxes.size() < maxColors) {
        size_t bestBox = boxes.size(), bestChannel = 0;
        uint64_t bestScore = 0;
        for (size_t bi = 0; bi < boxes.size(); ++bi) {
            Box& box = boxes[bi];
            if (box.items.size() < 2) continue;
            for (int ch = 0; ch < 3; ++ch) {
                uint8_t lo = 255, hi = 0;
                for (size_t k = 0; k < box.items.size(); ++k) {
                    const ColorSample& e = box.items[k];
                    uint8_t v = ch == 0 ? e.c.r : (ch == 1 ? e.c.g : e.c.b);
                    lo = port::pmin(lo, v); hi = port::pmax(hi, v);
                }
                uint64_t score = uint64_t(hi - lo) * box.items.size();
                if (score > bestScore) { bestScore = score; bestBox = bi; bestChannel = size_t(ch); }
            }
        }
        if (bestBox == boxes.size()) break;
        Box& box = boxes[bestBox];
        auto get = [&](const ColorSample& e) -> uint8_t {
            return bestChannel == 0 ? e.c.r : (bestChannel == 1 ? e.c.g : e.c.b);
        };
        portSort(box.items.data(), box.items.size(),
                 [&](const ColorSample& a, const ColorSample& b) { return get(a) < get(b); });
        size_t mid = box.items.size() / 2;
        Box second;
        second.items.assign(box.items.data() + mid, box.items.data() + box.items.size());
        box.items.resize(mid);
        boxes.push_back(second);
    }

    Vec<Color> result;
    result.reserve(boxes.size());
    for (size_t bi = 0; bi < boxes.size(); ++bi) {
        const Box& box = boxes[bi];
        uint64_t weight = 0, r = 0, g = 0, b = 0;
        for (size_t k = 0; k < box.items.size(); ++k) {
            const ColorSample& e = box.items[k];
            weight += e.weight;
            r += uint64_t(e.c.r) * e.weight;
            g += uint64_t(e.c.g) * e.weight;
            b += uint64_t(e.c.b) * e.weight;
        }
        Color c;
        c.r = weight ? uint8_t(r / weight) : 0;
        c.g = weight ? uint8_t(g / weight) : 0;
        c.b = weight ? uint8_t(b / weight) : 0;
        c.a = 255;
        result.push_back(c);
    }
    return result;
}

/* ---------- chunk helpers ---------- */

bool writeChunk(ByteWriter& w, uint8_t chunkId, const uint8_t* data, size_t size) {
    if (size > MAX_CHUNK) return false;
    w.u32(uint32_t(size));
    w.u8(chunkId);
    w.raw(data, size);
    Vec<uint8_t> digest;
    digest.reserve(size + 1);
    digest.push_back(chunkId);
    if (size) digest.appendRaw(data, size);
    w.u32(crc32(digest));
    return true;
}

struct Chunk {
    uint8_t id = 0;
    Vec<uint8_t> data;
    bool crcOk = true;
};

bool readChunks(const Vec<uint8_t>& file, size_t offset,
                Vec<Chunk>& critical, Vec<Chunk>& auxiliary,
                Str& err) {
    size_t pos = offset;
    bool ended = false;
    while (pos < file.size()) {
        ByteReader r(file.data() + pos, file.size() - pos);
        uint32_t length = 0;
        uint8_t id = 0;
        if (!r.u32(length) || !r.u8(id)) { err = "truncated chunk header"; return false; }
        if (length > MAX_CHUNK || !r.left(length)) { err = "invalid or truncated chunk length"; return false; }
        const uint8_t* data = r.p + r.pos;
        r.pos += length;
        uint32_t storedCrc = 0;
        if (!r.u32(storedCrc)) { err = "truncated chunk CRC"; return false; }
        pos += r.pos;

        Vec<uint8_t> digest;
        digest.reserve(size_t(length) + 1);
        digest.push_back(id);
        digest.appendRaw(data, length);
        bool ok = crc32(digest) == storedCrc;
        Chunk chunk;
        chunk.id = id;
        chunk.data.assign(data, data + length);
        chunk.crcOk = ok;

        if (id <= 0x7F) {
            if (!ok) { err = "critical chunk CRC mismatch"; return false; }
            if (id > ID_IEND) { err = "unknown critical chunk"; return false; }
            if (ended) { err = "data after IEND"; return false; }
            if (id == ID_IEND) {
                if (length != 0) { err = "IEND must be empty"; return false; }
                ended = true;
            } else {
                critical.push_back(chunk);
            }
        } else {
            auxiliary.push_back(chunk);
        }
    }
    if (!ended) { err = "missing IEND"; return false; }
    return true;
}

/* ---------- LayerData ---------- */

struct StageRuntime { uint8_t algorithmId = 0; Vec<uint8_t> params; uint64_t compressedSize = 0; };
struct LayerData {
    uint64_t rawSize = 0;
    uint8_t filter = 0;
    Vec<StageRuntime> stages;
    Vec<uint8_t> finalBlob;
};

/* v1.1 compact layout: u32 raw_size, filter_method, and (CUSTOM only)
 * stage descriptors with u32 compressed_size. Standard schemes derive their
 * stages from the header, so no descriptor bytes are written. */
Vec<uint8_t> serializeLayer(const LayerData& layer, bool compact, bool customStages) {
    ByteWriter w;
    if (compact) {
        w.u32(uint32_t(layer.rawSize));
        w.u8(layer.filter);
        if (customStages) {
            w.u8(uint8_t(layer.stages.size()));
            for (size_t i = 0; i < layer.stages.size(); ++i) {
                const StageRuntime& s = layer.stages[i];
                w.u8(s.algorithmId);
                w.u16(uint16_t(s.params.size()));
                w.raw(s.params);
                w.u32(uint32_t(s.compressedSize));
            }
        }
    } else {
        w.u64(layer.rawSize);
        w.u16(256);
        w.u8(layer.filter);
        w.u8(uint8_t(layer.stages.size()));
        for (size_t i = 0; i < layer.stages.size(); ++i) {
            const StageRuntime& s = layer.stages[i];
            w.u8(s.algorithmId);
            w.u16(uint16_t(s.params.size()));
            w.raw(s.params);
            w.u64(s.compressedSize);
        }
    }
    w.raw(layer.finalBlob);
    return w.bytes;
}

bool parseLayer(const Vec<uint8_t>& data, bool compact, bool customStages,
                LayerData& layer, Str& err) {
    ByteReader r(data);
#if VADG_MINIMAL_DECODER
    uint32_t rawSize32 = 0;
    if (!r.u32(rawSize32) || !r.u8(layer.filter)) {
        err = "LayerData: truncated compact header";
        return false;
    }
    layer.rawSize = rawSize32;
    if (layer.filter != 0) { err = "LayerData: invalid filter_method"; return false; }
#else
    if (compact) {
        uint32_t rawSize32 = 0;
        if (!r.u32(rawSize32) || !r.u8(layer.filter)) {
            err = "LayerData: truncated compact header";
            return false;
        }
        layer.rawSize = rawSize32;
        if (customStages) {
            uint8_t stageCount = 0;
            if (!r.u8(stageCount)) { err = "LayerData: truncated stage_count"; return false; }
            layer.stages.resize(stageCount);
            for (uint8_t i = 0; i < stageCount; ++i) {
                uint16_t paramsLen = 0;
                uint32_t compressedSize32 = 0;
                StageRuntime& s = layer.stages[i];
                if (!r.u8(s.algorithmId) || !r.u16(paramsLen) || !r.left(paramsLen)) {
                    err = "LayerData: truncated stage descriptor";
                    return false;
                }
                s.params.assign(r.p + r.pos, r.p + r.pos + paramsLen);
                r.pos += paramsLen;
                if (!r.u32(compressedSize32)) { err = "LayerData: truncated compressed_size"; return false; }
                s.compressedSize = compressedSize32;
                if (!findAlgorithm(s.algorithmId)) { err = "LayerData: unknown algorithm id"; return false; }
            }
        }
    } else {
        uint8_t stageCount = 0;
        uint16_t ratio = 0;
        if (!r.u64(layer.rawSize) || !r.u16(ratio) || !r.u8(layer.filter) ||
            !r.u8(stageCount)) {
            err = "LayerData: truncated header";
            return false;
        }
        layer.stages.resize(stageCount);
        for (uint8_t i = 0; i < stageCount; ++i) {
            uint16_t paramsLen = 0;
            StageRuntime& s = layer.stages[i];
            if (!r.u8(s.algorithmId) || !r.u16(paramsLen) || !r.left(paramsLen)) {
                err = "LayerData: truncated stage descriptor";
                return false;
            }
            s.params.assign(r.p + r.pos, r.p + r.pos + paramsLen);
            r.pos += paramsLen;
            if (!r.u64(s.compressedSize)) { err = "LayerData: truncated compressed_size"; return false; }
            if (!findAlgorithm(s.algorithmId)) { err = "LayerData: unknown algorithm id"; return false; }
        }
    }
    if (layer.filter > 4) { err = "LayerData: invalid filter_method"; return false; }
#endif
    layer.finalBlob.assign(r.p + r.pos, r.p + data.size());
    if (!layer.stages.empty() && layer.finalBlob.size() != size_t(layer.stages.back().compressedSize)) {
        err = "LayerData: final_blob length mismatch";
        return false;
    }
#if !VADG_MINIMAL_DECODER
    if (!compact && layer.stages.empty() && layer.finalBlob.size() != size_t(layer.rawSize)) {
        err = "LayerData: final_blob length mismatch";
        return false;
    }
#endif
    if (layer.rawSize > MAX_RAW_SIZE) { err = "LayerData: raw_size exceeds implementation limit"; return false; }
    return true;
}

void appendWarning(Str& warnings, const char* text) {
    if (!warnings.empty()) warnings.append("; ");
    warnings.append(text);
}

/* ---------- one layer's raw data ---------- */

struct PackedLayer {
    Vec<uint8_t> packed;
    uint32_t rowBytes = 0;
};

bool packIndexed(const uint8_t* rgba, uint32_t width, uint32_t height,
                 uint8_t depth, bool alphaChannel, PackedLayer& out) {
    out.rowBytes = uint32_t(ceilDiv(uint64_t(width) * depth, 8));
    out.packed.assign(uint64_t(out.rowBytes) * height, 0);
    Vec<uint16_t> values(width);
    uint64_t maxIndex = (1ull << depth) - 1;
    for (uint32_t y = 0; y < height; ++y) {
        for (uint32_t x = 0; x < width; ++x) {
            uint32_t a = rgba[(uint64_t(y) * width + x) * 4 + 3];
            if (depth == 0) values[x] = 0;
            else {
                uint64_t v = (uint64_t(a) * maxIndex + 127) / 255;
                values[x] = uint16_t(port::pmin<uint64_t>(v, maxIndex));
            }
        }
        if (!packRow(values.data(), width, depth,
                     out.packed.data() + uint64_t(y) * out.rowBytes, out.rowBytes)) return false;
    }
    return true;
}

bool packDirectColor(const uint8_t* rgba, uint32_t width, uint32_t height,
                     uint8_t depth, PackedLayer& out) {
    out.rowBytes = uint32_t(ceilDiv(uint64_t(width) * 3 * depth, 8));
    out.packed.assign(uint64_t(out.rowBytes) * height, 0);
    Vec<uint16_t> values(size_t(width) * 3);
    for (uint32_t y = 0; y < height; ++y) {
        for (uint32_t x = 0; x < width; ++x) {
            const uint8_t* p = rgba + (uint64_t(y) * width + x) * 4;
            values[size_t(x) * 3] = scaleDown(p[0], depth);
            values[size_t(x) * 3 + 1] = scaleDown(p[1], depth);
            values[size_t(x) * 3 + 2] = scaleDown(p[2], depth);
        }
        if (!packRow(values.data(), width * 3, depth,
                     out.packed.data() + uint64_t(y) * out.rowBytes, out.rowBytes)) return false;
    }
    return true;
}

/* ---------- RGBA palette construction (aligned with the JS reference) ---------- */

struct RgbaSample {
    uint32_t key;
    uint32_t first;
    uint64_t r, g, b;   /* accumulated channel sums */
    uint32_t count;
};

struct KeyFirst { uint32_t key; uint32_t first; };

struct MedianBox {
    Vec<size_t> ids;
    double weight;
    double rmin, rmax, gmin, gmax, bmin, bmax;
};

static uint32_t spreadBits32(uint32_t v) {
    v = (v | (v << 16)) & 0x030000FFu;
    v = (v | (v << 8)) & 0x0300F00Fu;
    v = (v | (v << 4)) & 0x030C30C3u;
    v = (v | (v << 2)) & 0x09249249u;
    return v;
}

static void sortPaletteByLocality(Vec<uint32_t>& keys) {
    struct Entry { uint32_t key; uint32_t order; size_t idx; };
    Vec<Entry> e;
    e.reserve(keys.size());
    for (size_t i = 0; i < keys.size(); ++i) {
        const uint32_t k = keys[i];
        Entry x;
        x.key = k;
        x.order = spreadBits32((k >> 16) & 0xFFu)
                | (spreadBits32((k >> 8) & 0xFFu) << 1)
                | (spreadBits32(k & 0xFFu) << 2);
        x.idx = i;
        e.push_back(x);
    }
    portSort(e.data(), e.size(), [](const Entry& a, const Entry& b) {
        if (a.order != b.order) return a.order < b.order;
        return a.idx < b.idx;
    });
    for (size_t i = 0; i < keys.size(); ++i) keys[i] = e[i].key;
}

/* Remove unused palette slots and remap indices, preserving entry order. */
template <typename T>
static void compactPaletteByUsage(Vec<T>& palette, Vec<uint16_t>& indices) {
    if (palette.empty()) return;
    Vec<uint8_t> used(palette.size(), 0);
    for (size_t i = 0; i < indices.size(); ++i) {
        uint16_t idx = indices[i];
        if (idx < palette.size()) used[idx] = 1;
    }
    Vec<uint16_t> map(palette.size(), 0);
    Vec<T> compact;
    for (size_t i = 0; i < palette.size(); ++i) {
        map[i] = uint16_t(compact.size());
        if (used[i]) compact.push_back(palette[i]);
    }
    for (size_t i = 0; i < indices.size(); ++i) {
        uint16_t idx = indices[i];
        indices[i] = idx < map.size() ? map[idx] : 0;
    }
    palette = compact;
}

template <typename T>
static void fillPaletteRemainder(Vec<T>& out, size_t n) {
    if (out.empty() || out.size() >= n) return;
    const size_t base = out.size();
    while (out.size() < n) {
        // Copy the value before push_back: the reference would dangle if
        // Vec::reserve reallocates while appending.
        const uint32_t value = out[out.size() % base];
        out.push_back(value);
    }
}

static void collectRgbaSamples(const uint8_t* rgba, uint32_t width, uint32_t height,
                               Vec<RgbaSample>& out) {
    const uint64_t pixels = uint64_t(width) * height;
    const size_t step = size_t(port::pmax<uint64_t>(1, pixels / 200000));
    Vec<KeyFirst> raw;
    for (uint64_t i = 0; i < pixels; i += step) {
        const uint8_t* p = rgba + i * 4;
        KeyFirst x;
        x.key = uint32_t(p[0]) << 16 | uint32_t(p[1]) << 8 | p[2];
        x.first = uint32_t(i / step);
        raw.push_back(x);
    }
    portSort(raw.data(), raw.size(), [](const KeyFirst& a, const KeyFirst& b) {
        if (a.key != b.key) return a.key < b.key;
        return a.first < b.first;
    });
    for (size_t i = 0; i < raw.size();) {
        size_t j = i + 1;
        while (j < raw.size() && raw[j].key == raw[i].key) ++j;
        RgbaSample s;
        s.key = raw[i].key;
        s.first = raw[i].first;
        s.count = uint32_t(j - i);
        s.r = uint64_t((s.key >> 16) & 0xFFu) * s.count;
        s.g = uint64_t((s.key >> 8) & 0xFFu) * s.count;
        s.b = uint64_t(s.key & 0xFFu) * s.count;
        out.push_back(s);
        i = j;
    }
    /* JS Map preserves first-seen order; restore it explicitly. */
    portSort(out.data(), out.size(), [](const RgbaSample& a, const RgbaSample& b) {
        return a.first < b.first;
    });
}

static MedianBox makeMedianBox(const Vec<RgbaSample>& entries, const Vec<size_t>& ids) {
    MedianBox box;
    box.ids = ids;
    box.weight = 0;
    box.rmin = box.gmin = box.bmin = 255;
    box.rmax = box.gmax = box.bmax = 0;
    for (size_t id : ids) {
        const RgbaSample& e = entries[id];
        const double w = double(e.count);
        box.weight += w;
        const double r = double(e.r) / w;
        const double g = double(e.g) / w;
        const double b = double(e.b) / w;
        if (r < box.rmin) box.rmin = r; if (r > box.rmax) box.rmax = r;
        if (g < box.gmin) box.gmin = g; if (g > box.gmax) box.gmax = g;
        if (b < box.bmin) box.bmin = b; if (b > box.bmax) box.bmax = b;
    }
    return box;
}

static double sampleChannel(const RgbaSample& e, int ch) {
    const double w = double(e.count);
    if (ch == 0) return double(e.r) / w;
    if (ch == 1) return double(e.g) / w;
    return double(e.b) / w;
}

static Vec<uint32_t> medianCutKeys(const Vec<RgbaSample>& entries, size_t maxColors,
                                   bool perceptual) {
    Vec<uint32_t> keys;
    if (entries.empty()) { keys.push_back(0); return keys; }
    const size_t target = port::pmin<size_t>(maxColors, 4096);
    const double wr = perceptual ? 0.30 : 1.0;
    const double wg = perceptual ? 0.59 : 1.0;
    const double wb = perceptual ? 0.11 : 1.0;
    Vec<MedianBox> boxes;
    Vec<size_t> all;
    for (size_t i = 0; i < entries.size(); ++i) all.push_back(i);
    boxes.push_back(makeMedianBox(entries, all));
    while (boxes.size() < target) {
        size_t best = SIZE_MAX;
        double bestScore = -1.0;
        for (size_t i = 0; i < boxes.size(); ++i) {
            const MedianBox& b = boxes[i];
            if (b.ids.size() < 2) continue;
            const double rr = (b.rmax - b.rmin) * wr;
            const double gg = (b.gmax - b.gmin) * wg;
            const double bb = (b.bmax - b.bmin) * wb;
            const double score = port::pmax(rr, port::pmax(gg, bb)) * b.weight;
            if (score > bestScore) { bestScore = score; best = i; }
        }
        if (best == SIZE_MAX) break;
        MedianBox& box = boxes[best];
        const double rr = (box.rmax - box.rmin) * wr;
        const double gg = (box.gmax - box.gmin) * wg;
        const double bb = (box.bmax - box.bmin) * wb;
        const int ch = (rr >= gg && rr >= bb) ? 0 : (gg >= bb ? 1 : 2);
        portSort(box.ids.data(), box.ids.size(), [&](size_t a, size_t b) {
            return sampleChannel(entries[a], ch) < sampleChannel(entries[b], ch);
        });
        const double half = box.weight / 2;
        double acc = 0;
        size_t cut = 1;
        for (; cut < box.ids.size(); ++cut) {
            acc += entries[box.ids[cut - 1]].count;
            if (acc >= half) break;
        }
        if (cut >= box.ids.size()) cut = port::pmax<size_t>(1, box.ids.size() >> 1);
        Vec<size_t> secondIds;
        for (size_t k = cut; k < box.ids.size(); ++k) secondIds.push_back(box.ids[k]);
        box.ids.resize(cut);
        box = makeMedianBox(entries, box.ids);
        boxes.push_back(makeMedianBox(entries, secondIds));
    }
    for (const MedianBox& box : boxes) {
        if (!box.weight) { keys.push_back(0); continue; }
        uint64_t sr = 0, sg = 0, sb = 0;
        for (size_t id : box.ids) {
            sr += entries[id].r;
            sg += entries[id].g;
            sb += entries[id].b;
        }
        const uint32_t cr = uint32_t(double(sr) / box.weight + 0.5);
        const uint32_t cg = uint32_t(double(sg) / box.weight + 0.5);
        const uint32_t cb = uint32_t(double(sb) / box.weight + 0.5);
        keys.push_back((cr << 16) | (cg << 8) | cb);
    }
    /* Non-power-of-two palette sizes are legal: only real cluster centers
     * are emitted, never padded duplicates. */
    return keys;
}

static Vec<uint32_t> extractColorPaletteKeys(const uint8_t* rgba, uint32_t width,
                                             uint32_t height, uint8_t depth,
                                             uint8_t method, bool& quantized,
                                             size_t* distinct = nullptr) {
    const size_t maxColors = depth == 0 ? 1 : (size_t(1) << depth);
    Vec<RgbaSample> entries;
    collectRgbaSamples(rgba, width, height, entries);
    quantized = entries.size() > maxColors;
    if (distinct) *distinct = entries.size();
    Vec<uint32_t> keys;
    if (entries.empty()) {
        keys.push_back(0);
    } else if (entries.size() <= maxColors) {
        for (size_t i = 0; i < entries.size(); ++i) keys.push_back(entries[i].key);
    } else if (method == 1) { /* SELECTIVE: most frequent first */
        struct Rank { uint32_t key; uint32_t count; size_t idx; };
        Vec<Rank> rank;
        for (size_t i = 0; i < entries.size(); ++i) {
            Rank r; r.key = entries[i].key; r.count = entries[i].count; r.idx = i;
            rank.push_back(r);
        }
        portSort(rank.data(), rank.size(), [](const Rank& a, const Rank& b) {
            if (a.count != b.count) return a.count > b.count;
            return a.idx < b.idx;
        });
        for (size_t i = 0; i < maxColors && i < rank.size(); ++i) keys.push_back(rank[i].key);
    } else {
        keys = medianCutKeys(entries, maxColors, method == 2);
    }
    sortPaletteByLocality(keys);
    return keys;
}

static uint16_t nearestColorIndex(uint32_t key, const Vec<uint32_t>& palette,
                                  bool perceptual) {
    const int r = int((key >> 16) & 0xFFu);
    const int g = int((key >> 8) & 0xFFu);
    const int b = int(key & 0xFFu);
    uint16_t best = 0;
    uint64_t bestDist = ~0ull;
    for (size_t i = 0; i < palette.size(); ++i) {
        const uint32_t p = palette[i];
        const int dr = r - int((p >> 16) & 0xFFu);
        const int dg = g - int((p >> 8) & 0xFFu);
        const int db = b - int(p & 0xFFu);
        const uint64_t d = perceptual
            ? uint64_t(dr * dr) * 30 + uint64_t(dg * dg) * 59 + uint64_t(db * db) * 11
            : uint64_t(dr * dr + dg * dg + db * db);
        if (d < bestDist) { bestDist = d; best = uint16_t(i); }
        if (d == 0) break;
    }
    return best;
}

static int32_t floorDiv16(int32_t v) {
    return v >= 0 ? v / 16 : -((-v + 15) / 16);
}

static void diffuseColor(Vec<int32_t>& errR, Vec<int32_t>& errG, Vec<int32_t>& errB,
                         size_t i, uint32_t width, size_t pixels,
                         int dr, int dg, int db) {
    const size_t next = i + 1, down = i + width;
    if (next < pixels) {
        errR[next] += floorDiv16(dr * 7); errG[next] += floorDiv16(dg * 7); errB[next] += floorDiv16(db * 7);
    }
    if (i % width > 0 && down >= width && down - 1 < pixels) {
        errR[down - 1] += floorDiv16(dr * 3); errG[down - 1] += floorDiv16(dg * 3); errB[down - 1] += floorDiv16(db * 3);
    }
    if (down < pixels) {
        errR[down] += floorDiv16(dr * 5); errG[down] += floorDiv16(dg * 5); errB[down] += floorDiv16(db * 5);
    }
    if (i % width + 1 < width && down + 1 < pixels) {
        errR[down + 1] += floorDiv16(dr); errG[down + 1] += floorDiv16(dg); errB[down + 1] += floorDiv16(db);
    }
}

void buildColorPalette(const uint8_t* rgba, uint32_t width, uint32_t height,
                       uint8_t depth, uint8_t colorMethod, uint16_t quantizeColors,
                       Vec<Color>& palette, Vec<uint16_t>& indices, bool& quantized) {
    const size_t pixels = size_t(uint64_t(width) * height);
    size_t distinct = 0;
    Vec<uint32_t> keys = extractColorPaletteKeys(rgba, width, height, depth,
                                                 colorMethod, quantized, &distinct);
    size_t target = depth == 0 ? 1 : (size_t(1) << depth);
    if (quantizeColors && quantizeColors < target)
        target = port::pmin<size_t>(target, size_t(quantizeColors));
    /* quantizeColors caps the palette independently of the bit depth; when it
     * actually drops colors the file must carry the lossy flag. */
    if (distinct > target) quantized = true;
    if (keys.size() > target) keys.resize(target);

    palette.clear();
    for (size_t i = 0; i < keys.size(); ++i) {
        Color c;
        c.r = uint8_t((keys[i] >> 16) & 0xFFu);
        c.g = uint8_t((keys[i] >> 8) & 0xFFu);
        c.b = uint8_t(keys[i] & 0xFFu);
        c.a = 255;
        palette.push_back(c);
    }
    if (palette.empty()) {
        Color c; c.r = 0; c.g = 0; c.b = 0; c.a = 255;
        palette.push_back(c);
    }

    const bool perceptual = colorMethod == 2;
    const bool dither = colorMethod == 3;
    Vec<int32_t> errR, errG, errB;
    if (dither) {
        errR.assign(pixels + width + 2, 0);
        errG.assign(pixels + width + 2, 0);
        errB.assign(pixels + width + 2, 0);
    }
    Vec<KeyIdx> cache;
    indices.assign(pixels, 0);
    for (size_t i = 0; i < pixels; ++i) {
        const uint8_t* p = rgba + i * 4;
        int r = p[0], g = p[1], b = p[2];
        if (dither) {
            r = port::pmax(0, port::pmin(255, r + errR[i]));
            g = port::pmax(0, port::pmin(255, g + errG[i]));
            b = port::pmax(0, port::pmin(255, b + errB[i]));
        }
        const uint32_t key = uint32_t(r) << 16 | uint32_t(g) << 8 | uint32_t(b);
        const size_t cpos = lowerBoundKey(cache, key);
        uint16_t idx;
        if (cpos < cache.size() && cache[cpos].key == key) {
            idx = cache[cpos].idx;
        } else {
            idx = nearestColorIndex(key, keys, perceptual);
            KeyIdx ce; ce.key = key; ce.idx = idx;
            cache.push_back(ce);
            for (size_t q = cache.size() - 1; q > cpos; --q) {
                KeyIdx tmp = cache[q]; cache[q] = cache[q - 1]; cache[q - 1] = tmp;
            }
        }
        indices[i] = idx;
        if (dither) {
            const Color& c = palette[idx];
            diffuseColor(errR, errG, errB, i, width, pixels,
                         r - c.r, g - c.g, b - c.b);
        }
    }
    compactPaletteByUsage(palette, indices);
}

/* Alpha levels follow the same Adobe-style methods as the JS reference. */
static Vec<uint8_t> extractAlphaLevels(const uint8_t* rgba, uint32_t width,
                                       uint32_t height, uint8_t depth,
                                       uint8_t method) {
    Vec<uint8_t> out;
    if (!depth) return out;
    const size_t n = size_t(1) << depth;
    const size_t maxIdx = n - 1;
    if (method == 0) { /* ADAPTIVE: lossless scaleUp ladder */
        for (size_t i = 0; i < n; ++i)
            out.push_back(uint8_t((i * 255 + maxIdx / 2) / maxIdx));
        return out;
    }
    if (n >= 256) {
        for (size_t i = 0; i < n; ++i)
            out.push_back(uint8_t((i * 255 * 2 + maxIdx) / (maxIdx * 2)));
        return out;
    }
    const uint64_t pixels = uint64_t(width) * height;
    const size_t step = size_t(port::pmax<uint64_t>(1, pixels / 200000));
    uint64_t hist[256] = {0};
    uint64_t total = 0;
    for (uint64_t i = 0; i < pixels; i += step) {
        ++hist[rgba[i * 4 + 3]];
        ++total;
    }
    if (!total) total = 1;
    Vec<uint32_t> values;
    if (method == 1) { /* SELECTIVE */
        struct Rank { uint32_t v; uint64_t count; int idx; };
        Vec<Rank> rank;
        for (int v = 0; v < 256; ++v) if (hist[v]) {
            Rank r; r.v = uint32_t(v); r.count = hist[v]; r.idx = v;
            rank.push_back(r);
        }
        portSort(rank.data(), rank.size(), [](const Rank& a, const Rank& b) {
            if (a.count != b.count) return a.count > b.count;
            return a.idx < b.idx;
        });
        for (size_t i = 0; i < n && i < rank.size(); ++i) values.push_back(rank[i].v);
    } else { /* PERCEPTUAL / DITHER: cumulative frequency quantiles */
        uint64_t acc = 0;
        size_t v = 0;
        for (size_t k = 1; k <= n; ++k) {
            const uint64_t target = total * k / n;
            while (v < 255 && acc < target) { acc += hist[v]; ++v; }
            values.push_back(uint32_t(v));
        }
    }
    /* No padding: histogram-derived palettes may have fewer than 2^depth
     * entries; the encoder recomputes the effective alpha depth. */
    portSort(values.data(), values.size(), Ascending<uint32_t>());
    for (size_t i = 0; i < values.size(); ++i) out.push_back(uint8_t(values[i]));
    return out;
}

static uint16_t nearestAlphaIndex(uint8_t value, const Vec<uint8_t>& palette) {
    uint16_t best = 0;
    int bestDist = 0x7FFFFFFF;
    for (size_t i = 0; i < palette.size(); ++i) {
        const int pv = int(palette[i]);
        const int d = int(value) > pv ? int(value) - pv : pv - int(value);
        if (d < bestDist) { bestDist = d; best = uint16_t(i); }
        if (d == 0) break;
    }
    return best;
}

static bool packAlphaIndices(const Vec<uint16_t>& values, uint32_t width,
                             uint32_t height, uint8_t depth, PackedLayer& out) {
    out.rowBytes = uint32_t(ceilDiv(uint64_t(width) * depth, 8));
    out.packed.assign(uint64_t(out.rowBytes) * height, 0);
    Vec<uint16_t> row(width);
    for (uint32_t y = 0; y < height; ++y) {
        for (uint32_t x = 0; x < width; ++x)
            row[x] = values[size_t(uint64_t(y) * width + x)];
        if (!packRow(row.data(), width, depth,
                     out.packed.data() + uint64_t(y) * out.rowBytes, out.rowBytes)) return false;
    }
    return true;
}

/* ---------- capped joint RGBA palette (viewer parity with JavaScript) ------ */

struct CappedJointCombo {
    uint32_t key;
    uint8_t r, g, b, a;
    uint64_t count;
};

struct CappedJointRank {
    uint32_t key;
    uint64_t count;
};

struct CappedJointOrder {
    uint32_t key;
    uint32_t order;
};

static uint32_t jointRgbaKey(uint8_t r, uint8_t g, uint8_t b, uint8_t a) {
    return (uint32_t(r) << 24) | (uint32_t(g) << 16) | (uint32_t(b) << 8) | uint32_t(a);
}

static size_t lowerBoundValue(const Vec<uint32_t>& v, uint32_t key) {
    size_t lo = 0, hi = v.size();
    while (lo < hi) {
        const size_t mid = lo + (hi - lo) / 2;
        if (v[mid] < key) lo = mid + 1; else hi = mid;
    }
    return lo;
}

static uint16_t readLe16(const uint8_t* p) {
    return uint16_t(uint32_t(p[0]) | (uint32_t(p[1]) << 8));
}

static uint32_t readLe32(const uint8_t* p) {
    return uint32_t(p[0]) | (uint32_t(p[1]) << 8) |
           (uint32_t(p[2]) << 16) | (uint32_t(p[3]) << 24);
}

static uint8_t jointDepthForCount(size_t n) {
    if (n <= 1) return 0;
    uint8_t d = 0;
    while (d < 16 && (size_t(1) << d) < n) ++d;
    return d;
}

static uint16_t nearestCappedJointIndex(uint32_t key, const Vec<Color>& entries,
                                        Vec<KeyIdx>& cache) {
    const size_t pos = lowerBoundKey(cache, key);
    if (pos < cache.size() && cache[pos].key == key) return cache[pos].idx;
    const int r = int((key >> 24) & 0xFFu), g = int((key >> 16) & 0xFFu);
    const int b = int((key >> 8) & 0xFFu), a = int(key & 0xFFu);
    uint16_t best = 0;
    uint64_t bestDist = ~0ull;
    for (size_t i = 0; i < entries.size(); ++i) {
        const Color& c = entries[i];
        const int dr = r - int(c.r), dg = g - int(c.g);
        const int db = b - int(c.b), da = a - int(c.a);
        const uint64_t d = uint64_t(dr * dr + dg * dg + db * db) +
                           uint64_t(da * da) * 4u;
        if (d < bestDist) { bestDist = d; best = uint16_t(i); }
        if (d == 0) break;
    }
    KeyIdx e; e.key = key; e.idx = best;
    cache.push_back(e);
    for (size_t q = cache.size() - 1; q > pos; --q) {
        const KeyIdx tmp = cache[q]; cache[q] = cache[q - 1]; cache[q - 1] = tmp;
    }
    return best;
}

/* Build at most `maxColors` RGBA entries from the original pixels. Alpha <= 8
 * collapses into one transparent slot; semi slots never steal opaque slots. */
static bool buildCappedJointPalette(const uint8_t* rgba, uint32_t width, uint32_t height,
                                    uint32_t maxColors, uint16_t semiRequest,
                                    uint8_t method, Vec<Color>& entries,
                                    Vec<uint16_t>& indices, uint8_t& depth) {
    const size_t pixels = size_t(uint64_t(width) * height);
    const uint64_t step = uint64_t(port::pmax<uint64_t>(1, uint64_t(pixels) / 200000u));
    Vec<CappedJointCombo> combos;
    uint64_t transparentCount = 0;
    bool hasOpaque = false, hasSemi = false;
    Vec<uint32_t> rgbKeys;

    for (size_t i = 0; i < pixels; i += size_t(step)) {
        const uint8_t r = rgba[i * 4], g = rgba[i * 4 + 1];
        const uint8_t b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
        if (a <= 8) { transparentCount += step; continue; }
        const uint32_t key = jointRgbaKey(r, g, b, a);
        const size_t pos = lowerBoundKey(combos, key);
        if (pos < combos.size() && combos[pos].key == key) {
            combos[pos].count += step;
        } else {
            CappedJointCombo c;
            c.key = key; c.r = r; c.g = g; c.b = b; c.a = a; c.count = step;
            combos.push_back(c);
            for (size_t q = combos.size() - 1; q > pos; --q) {
                const CappedJointCombo tmp = combos[q];
                combos[q] = combos[q - 1]; combos[q - 1] = tmp;
            }
        }
        if (a == 255) hasOpaque = true; else hasSemi = true;
        const uint32_t rk = (uint32_t(r) << 16) | (uint32_t(g) << 8) | uint32_t(b);
        const size_t rp = lowerBoundValue(rgbKeys, rk);
        if (rp == rgbKeys.size() || rgbKeys[rp] != rk) {
            rgbKeys.push_back(rk);
            for (size_t q = rgbKeys.size() - 1; q > rp; --q) {
                const uint32_t tmp = rgbKeys[q]; rgbKeys[q] = rgbKeys[q - 1]; rgbKeys[q - 1] = tmp;
            }
        }
    }

    const uint32_t budget = transparentCount && maxColors > 1
        ? maxColors - 1 : (maxColors ? maxColors : 1);
    uint32_t semiSlots = 0;
    if (hasSemi) {
        uint32_t def = 0;
        if (maxColors >= 8) {
            uint32_t v = maxColors / 8, d = 0;
            while (v >= 2u && d < 16u) { v >>= 1; ++d; }
            def = d;
        }
        semiSlots = semiRequest == 0xFFFFu ? def : uint32_t(semiRequest);
        if (!hasOpaque) semiSlots = budget;
        else if (rgbKeys.size() <= 1) semiSlots = budget > 0 ? budget - 1 : 0;
        const uint32_t maxSemi = budget > 0 ? budget - 1 : 0;
        if (semiSlots > maxSemi) semiSlots = maxSemi;
        if (hasOpaque && maxColors <= 32 && semiSlots > 0) {
            Vec<uint64_t> opaqueCounts;
            for (size_t i = 0; i < combos.size(); ++i)
                if (combos[i].a == 255) opaqueCounts.push_back(combos[i].count);
            portSort(opaqueCounts.data(), opaqueCounts.size(),
                     [](uint64_t a, uint64_t b) { return a > b; });
            uint64_t total = 0;
            for (size_t i = 0; i < opaqueCounts.size(); ++i) total += opaqueCounts[i];
            if (total) {
                while (semiSlots > 0) {
                    uint64_t covered = 0;
                    const size_t slots = size_t(budget - semiSlots);
                    for (size_t i = 0; i < opaqueCounts.size() && i < slots; ++i)
                        covered += opaqueCounts[i];
                    if (covered * 10u > total * 8u) break;
                    --semiSlots;
                }
            }
        }
    }
    const uint32_t opaqueSlots = budget - semiSlots;

    Vec<uint8_t> used(combos.size(), 0);
    Vec<uint32_t> selected;
    auto pickCounted = [&](bool semiPool, uint32_t slots) {
        if (!slots) return;
        Vec<CappedJointRank> rank;
        for (size_t i = 0; i < combos.size(); ++i) {
            const uint8_t a = combos[i].a;
            if (semiPool ? (a > 8 && a < 255) : (a == 255))
                rank.push_back({combos[i].key, combos[i].count});
        }
        portSort(rank.data(), rank.size(), [](const CappedJointRank& a, const CappedJointRank& b) {
            if (a.count != b.count) return a.count > b.count;
            return a.key < b.key;
        });
        uint32_t added = 0;
        for (size_t i = 0; i < rank.size() && added < slots; ++i) {
            const size_t pos = lowerBoundKey(combos, rank[i].key);
            if (pos >= combos.size() || combos[pos].key != rank[i].key || used[pos]) continue;
            used[pos] = 1; selected.push_back(rank[i].key); ++added;
        }
    };
    pickCounted(true, semiSlots);
    pickCounted(false, opaqueSlots);
    if (selected.size() < budget) {
        Vec<CappedJointRank> rank;
        for (size_t i = 0; i < combos.size(); ++i)
            if (!used[i]) rank.push_back({combos[i].key, combos[i].count});
        portSort(rank.data(), rank.size(), [](const CappedJointRank& a, const CappedJointRank& b) {
            if (a.count != b.count) return a.count > b.count;
            return a.key < b.key;
        });
        for (size_t i = 0; i < rank.size() && selected.size() < budget; ++i) {
            const size_t pos = lowerBoundKey(combos, rank[i].key);
            if (pos >= combos.size() || combos[pos].key != rank[i].key || used[pos]) continue;
            used[pos] = 1; selected.push_back(rank[i].key);
        }
    }

    entries.clear();
    if (transparentCount) entries.push_back({0, 0, 0, 0});
    Vec<KeyIdx> keyToOld;
    for (size_t i = 0; i < selected.size(); ++i) {
        const size_t pos = lowerBoundKey(combos, selected[i]);
        if (pos >= combos.size() || combos[pos].key != selected[i]) continue;
        const CappedJointCombo& c = combos[pos];
        keyToOld.push_back({c.key, uint16_t(entries.size())});
        entries.push_back({c.r, c.g, c.b, c.a});
    }
    portSort(keyToOld.data(), keyToOld.size(), KeyIdxLess());

    Vec<CappedJointOrder> order;
    for (size_t i = 0; i < entries.size(); ++i) {
        const Color& c = entries[i];
        order.push_back({jointRgbaKey(c.r, c.g, c.b, c.a),
                         spreadBits32(c.r) | (spreadBits32(c.g) << 1) | (spreadBits32(c.b) << 2)});
    }
    portSort(order.data(), order.size(), [](const CappedJointOrder& a, const CappedJointOrder& b) {
        if (a.order != b.order) return a.order < b.order;
        return a.key < b.key;
    });
    Vec<Color> sortedEntries;
    for (size_t i = 0; i < order.size(); ++i) {
        const size_t cp = lowerBoundKey(combos, order[i].key);
        if (cp < combos.size() && combos[cp].key == order[i].key)
            sortedEntries.push_back({combos[cp].r, combos[cp].g, combos[cp].b, combos[cp].a});
        else sortedEntries.push_back({0, 0, 0, 0});
    }
    entries = sortedEntries;

    Vec<KeyIdx> exact;
    for (size_t i = 0; i < entries.size(); ++i) {
        const Color& c = entries[i];
        exact.push_back({jointRgbaKey(c.r, c.g, c.b, c.a), uint16_t(i)});
    }
    portSort(exact.data(), exact.size(), KeyIdxLess());

    indices.resize(pixels);
    Vec<KeyIdx> cache;
    const bool dither = method == 3;
    Vec<int32_t> errR, errG, errB;
    if (dither) {
        errR.resize(pixels); errG.resize(pixels); errB.resize(pixels);
    }
    for (size_t i = 0; i < pixels; ++i) {
        int r = rgba[i * 4], g = rgba[i * 4 + 1];
        int b = rgba[i * 4 + 2];
        const uint8_t a = rgba[i * 4 + 3];
        if (dither) {
            r = int(port::pmin<int32_t>(255, port::pmax<int32_t>(0, r + errR[i])));
            g = int(port::pmin<int32_t>(255, port::pmax<int32_t>(0, g + errG[i])));
            b = int(port::pmin<int32_t>(255, port::pmax<int32_t>(0, b + errB[i])));
        }
        const uint32_t key = jointRgbaKey(uint8_t(r), uint8_t(g), uint8_t(b), a);
        const uint16_t idx = nearestCappedJointIndex(key, entries, cache);
        indices[i] = idx;
        if (dither) {
            const Color& c = entries[idx];
            diffuseColor(errR, errG, errB, i, width, pixels,
                         r - int(c.r), g - int(c.g), b - int(c.b));
        }
    }
    depth = jointDepthForCount(entries.size());
    return !entries.empty();
}

} // namespace

/* ========================================================================== */
/* Public API                                                                  */
/* ========================================================================== */

#ifndef VADG_DECODE_ONLY
extern "C" VADG_API void vadgEncodeParamsInit(VadgEncodeParams* p) {
    if (!p) return;
    memset(p, 0, sizeof(*p));
    p->colorModel = VADG_MODEL_INDEXED;
    p->colorDepth = 8;
    p->alphaDepth = 8;
    p->colorFormat = VADG_CF_RGB8;
    p->alphaFormat = VADG_AF_U8;
    p->colorScheme = VADG_SCHEME_S0_NONE;
    p->alphaScheme = VADG_SCHEME_S0_NONE;
}

namespace {

bool validateEncodeParams(const VadgEncodeParams& p, VadgStatusInfo* st) {
    if (p.width == 0 || p.height == 0) return fail(st, VADG_ERR_INVALID_ARGUMENT, "width and height must be >= 1");
    if (!p.rgba) return fail(st, VADG_ERR_INVALID_ARGUMENT, "rgba is null");
    if (uint64_t(p.width) * p.height > MAX_PIXELS) return fail(st, VADG_ERR_INVALID_ARGUMENT, "image too large");
    if (p.rgbaSize < uint64_t(p.width) * p.height * 4) return fail(st, VADG_ERR_INVALID_ARGUMENT, "rgba buffer too small");
    if (p.colorModel > 1) return fail(st, VADG_ERR_INVALID_ARGUMENT, "color_model must be 0 or 1");
    if (p.colorDepth > 16 || p.alphaDepth > 16) return fail(st, VADG_ERR_INVALID_ARGUMENT, "bit depth must be <= 16");
    if (p.colorModel == VADG_MODEL_DIRECT) {
        if (p.colorDepth == 0) return fail(st, VADG_ERR_INVALID_ARGUMENT, "DIRECT requires color_depth >= 1");
        if (p.colorFormat || p.alphaFormat || p.premultipliedHint)
            return fail(st, VADG_ERR_INVALID_ARGUMENT, "DIRECT requires color_format=alpha_format=0 and no premultiply hint");
    } else {
        if (!colorEntryBytes(p.colorFormat)) return fail(st, VADG_ERR_INVALID_ARGUMENT, "unsupported color_format");
        if (p.alphaDepth && !alphaEntryBytes(p.alphaFormat))
            return fail(st, VADG_ERR_INVALID_ARGUMENT, "unsupported alpha_format");
    }
    if (p.layerOrder > 1 || p.premultipliedHint > 1) return fail(st, VADG_ERR_INVALID_ARGUMENT, "invalid flag value");
    /* reserved[0/1] carry the Adobe-style palette methods. */
    if (p.reserved[0] > 3 || p.reserved[1] > 3)
        return fail(st, VADG_ERR_INVALID_ARGUMENT, "invalid palette method");
    if (p.reserved[2] > 2)
        return fail(st, VADG_ERR_INVALID_ARGUMENT, "invalid joint palette mode");
    if (p.reserved[3] > 4)
        return fail(st, VADG_ERR_INVALID_ARGUMENT, "invalid joint palette method");
    const uint32_t jointMaxColors = readLe32(p.reserved + 4);
    if (jointMaxColors && (jointMaxColors < 2 || jointMaxColors > 65536))
        return fail(st, VADG_ERR_INVALID_ARGUMENT, "invalid joint palette cap");
    const uint16_t jointSemi = readLe16(p.reserved + 8);
    if (jointSemi != 0xFFFFu && jointSemi >= jointMaxColors && jointMaxColors)
        return fail(st, VADG_ERR_INVALID_ARGUMENT, "invalid semi slot count");
    for (size_t i = 10; i < sizeof(p.reserved); ++i)
        if (p.reserved[i]) return fail(st, VADG_ERR_INVALID_ARGUMENT, "reserved bytes must be zero");
    return true;
}

struct LayerBuildInput {
    PackedLayer packed;
    uint8_t filter = 0;
    uint8_t scheme = 0;
    const VadgStageConfig* customStages = nullptr;
    uint8_t customStageCount = 0;
};

bool buildLayerOnce(const LayerBuildInput& input, const AlgorithmContext& ctx,
                    LayerData& layer, Str& err) {
    Vec<uint8_t> filtered;
    if (input.filter == 0) filtered = input.packed.packed;
    else if (!VADG_ENABLE_FILTERS) {
        err = "scanline filters are disabled in this build";
        return false;
    } else if (!applyFilters(input.packed.packed, input.packed.rowBytes, ctx.height, input.filter, filtered)) {
        err = "failed to apply scanline filter";
        return false;
    }
    layer.rawSize = filtered.size();
    layer.filter = input.filter;

    Vec<uint8_t> stageIds;
    if (input.scheme == VADG_SCHEME_CUSTOM) {
        if (!input.customStages || input.customStageCount == 0) {
            err = "CUSTOM requires stage descriptors";
            return false;
        }
        for (uint8_t i = 0; i < input.customStageCount; ++i) {
            if (!findAlgorithm(input.customStages[i].algorithmId)) {
                err = "unknown algorithm in CUSTOM stage list";
                return false;
            }
            stageIds.push_back(input.customStages[i].algorithmId);
        }
    } else if (!expandScheme(input.scheme, ctx.colorModel, ctx.layer, ctx.depth, stageIds, err,
                             ctx.jointPalette)) {
        return false;
    }

    Vec<uint8_t> current = filtered;
    for (size_t i = 0; i < stageIds.size(); ++i) {
        uint8_t alg = stageIds[i];
        Vec<uint8_t> params;
        if (input.scheme == VADG_SCHEME_CUSTOM) {
            const VadgStageConfig& cfg = input.customStages[i];
            if (cfg.paramsLen && !cfg.params) { err = "CUSTOM stage params pointer is null"; return false; }
            params.assign(cfg.params, cfg.params + cfg.paramsLen);
        } else if (!makeDefaultParams(alg, ctx, params, err)) {
            return false;
        }
        const AlgorithmEntry* entry = findAlgorithm(alg);
        Vec<uint8_t> next;
        Str stageErr;
        if (!entry || !entry->encode(current, params, ctx, next, stageErr)) {
            err = Str("stage ") + algorithmName(alg) + ": " + stageErr;
            return false;
        }
        StageRuntime sr;
        sr.algorithmId = alg;
        sr.params = params;
        sr.compressedSize = next.size();
        layer.stages.push_back(sr);
        current = next;
    }
    layer.finalBlob = current;
    return true;
}

bool buildLayer(const LayerBuildInput& input, const AlgorithmContext& ctx,
                LayerData& layer, Str& err) {
    return buildLayerOnce(input, ctx, layer, err);
}

bool writeLayerChunks(ByteWriter& w, uint8_t chunkId, const LayerData& layer,
                      bool compact, bool customStages) {
    Vec<uint8_t> bytes = serializeLayer(layer, compact, customStages);
    size_t pos = 0;
    while (pos < bytes.size()) {
        size_t n = port::pmin(SEGMENT_SIZE, bytes.size() - pos);
        if (!writeChunk(w, chunkId, bytes.data() + pos, n)) return false;
        pos += n;
    }
    if (bytes.empty()) return writeChunk(w, chunkId, nullptr, 0);
    return true;
}

} // namespace

extern "C" VADG_API int encodeVadg(const VadgEncodeParams* params, VadgBuffer* outFile,
                                   VadgStatusInfo* status) {
    setStatus(status, VADG_OK, "ok");
    if (!params || !outFile) return failApi(status, VADG_ERR_INVALID_ARGUMENT, "null argument");
    outFile->data = nullptr;
    outFile->size = 0;
    if (!validateEncodeParams(*params, status)) return status->code;

    const uint32_t W = params->width, H = params->height;
    const uint8_t* rgba = params->rgba;
    const uint8_t model = params->colorModel;
    const bool indexed = model == VADG_MODEL_INDEXED;
    uint8_t colorDepth = params->colorDepth;
    uint8_t alphaDepth = params->alphaDepth;
    uint8_t colorScheme = params->colorScheme, alphaScheme = params->alphaScheme;
    /* bit5 joint RGBA palette (reserved[2]: 0=dual, 1=auto, 2=force).
     * Needed up front so color-scheme validation can allow S8 on either
     * INDEXED color layer (dual RGB or joint RGBA). */
#if VADG_ENABLE_JOINT
    const uint8_t jointMode = indexed ? params->reserved[2] : 0;
#else
    const uint8_t jointMode = 0;
#endif

    Vec<Color> colorPalette;
    Vec<uint16_t> colorIndices;
    Vec<Color> alphaPalette;
    Vec<uint16_t> alphaIndices;
    bool quantized = false;

    if (indexed) {
        buildColorPalette(rgba, W, H, colorDepth, params->reserved[0],
                          params->quantizeColors, colorPalette, colorIndices, quantized);
        // Palette quantization rewrites the effective bit depth in the header (8.1.2).
        // Must also run when the source already has exactly `quantizeColors` distinct
        // colors (quantized=false): the palette is still smaller than 2^colorDepth.
        {
            uint8_t d = 0;
            uint16_t n = uint16_t(colorPalette.size());
            while ((1u << d) < n && d < 16) ++d;
            colorDepth = d;
            /* No dual color layer when depth=0 -> S0. In joint mode the color
             * layer still exists (jointDepth is derived separately), so keep
             * the caller's scheme for it. */
            if (colorDepth == 0 && !jointMode && colorScheme != VADG_SCHEME_S0_NONE)
                colorScheme = VADG_SCHEME_S0_NONE;
        }

        const Vec<uint8_t> levels = extractAlphaLevels(rgba, W, H, alphaDepth, params->reserved[1]);
        for (size_t i = 0; i < levels.size(); ++i) {
            Color c;
            c.r = 0; c.g = 0; c.b = 0; c.a = levels[i];
            alphaPalette.push_back(c);
        }
        const bool alphaDither = params->reserved[1] == 3 && alphaDepth > 0;
        const size_t pixels = size_t(uint64_t(W) * H);
        Vec<int32_t> errA;
        if (alphaDither) errA.assign(pixels + W + 2, 0);
        alphaIndices.assign(pixels, 0);
        Vec<KeyIdx> aCache;
        for (size_t i = 0; i < pixels; ++i) {
            int a = rgba[i * 4 + 3];
            if (alphaDither) a = port::pmax(0, port::pmin(255, a + errA[i]));
            const uint32_t key = uint32_t(a);
            const size_t cpos = lowerBoundKey(aCache, key);
            uint16_t idx;
            if (cpos < aCache.size() && aCache[cpos].key == key) {
                idx = aCache[cpos].idx;
            } else {
                idx = nearestAlphaIndex(uint8_t(a), levels);
                KeyIdx ce; ce.key = key; ce.idx = idx;
                aCache.push_back(ce);
                for (size_t q = aCache.size() - 1; q > cpos; --q) {
                    KeyIdx tmp = aCache[q]; aCache[q] = aCache[q - 1]; aCache[q - 1] = tmp;
                }
            }
            alphaIndices[i] = idx;
            if (alphaDither) {
                const int delta = a - int(levels[idx]);
                const size_t next = i + 1, down = i + W;
                if (next < pixels) errA[next] += floorDiv16(delta * 7);
                if (i % W > 0 && down >= W && down - 1 < pixels) errA[down - 1] += floorDiv16(delta * 3);
                if (down < pixels) errA[down] += floorDiv16(delta * 5);
                if (i % W + 1 < W && down + 1 < pixels) errA[down + 1] += floorDiv16(delta);
            }
        }
        compactPaletteByUsage(alphaPalette, alphaIndices);
        if (alphaDepth > 0) {
            uint8_t d = 0;
            uint16_t n = uint16_t(alphaPalette.size());
            while ((1u << d) < n && d < 16) ++d;
            /* A single alpha level still needs one bit to carry a layer. */
            alphaDepth = n <= 1 ? 1 : d;
        }
    }

    /* ---------- pack layers ---------- */

    PackedLayer colorPacked, alphaPacked;
    if (indexed) {
        if (colorDepth > 0) {
            colorPacked.rowBytes = uint32_t(ceilDiv(uint64_t(W) * colorDepth, 8));
            colorPacked.packed.assign(uint64_t(colorPacked.rowBytes) * H, 0);
            Vec<uint8_t> tmp(colorPacked.rowBytes);
            Vec<uint16_t> row(W);
            for (uint32_t y = 0; y < H; ++y) {
                for (uint32_t x = 0; x < W; ++x)
                    row[x] = colorIndices[uint64_t(y) * W + x];
                if (!packRow(row.data(), W, colorDepth, tmp.data(), tmp.size()))
                    return failApi(status, VADG_ERR_INTERNAL, "color index packing failed");
                for (size_t k = 0; k < tmp.size(); ++k)
                    colorPacked.packed[uint64_t(y) * colorPacked.rowBytes + k] = tmp[k];
            }
        }
        if (alphaDepth > 0 && !packAlphaIndices(alphaIndices, W, H, alphaDepth, alphaPacked))
            return failApi(status, VADG_ERR_INTERNAL, "alpha index packing failed");
    } else {
        if (!packDirectColor(rgba, W, H, colorDepth, colorPacked))
            return failApi(status, VADG_ERR_INTERNAL, "DIRECT color packing failed");
        if (alphaDepth > 0) {
            alphaPacked.rowBytes = uint32_t(ceilDiv(uint64_t(W) * alphaDepth, 8));
            alphaPacked.packed.assign(uint64_t(alphaPacked.rowBytes) * H, 0);
            Vec<uint16_t> row(W);
            for (uint32_t y = 0; y < H; ++y) {
                for (uint32_t x = 0; x < W; ++x)
                    row[x] = scaleDown(rgba[(uint64_t(y) * W + x) * 4 + 3], alphaDepth);
                if (!packRow(row.data(), W, alphaDepth,
                             alphaPacked.packed.data() + uint64_t(y) * alphaPacked.rowBytes,
                             alphaPacked.rowBytes))
                    return failApi(status, VADG_ERR_INTERNAL, "DIRECT alpha packing failed");
            }
        }
    }

    /* ---------- validate schemes ---------- */

    /* S8 works on any INDEXED color layer (dual RGB indices or joint RGBA
     * indices). Keep a separate variable so a single-color dual layer can
     * force S0 without changing the scheme requested for a joint layer. */
    uint8_t dualColorScheme = colorScheme;
    if (indexed && colorDepth == 0) dualColorScheme = VADG_SCHEME_S0_NONE;

    Str err;
    if (indexed && colorDepth == 0 && !jointMode && colorScheme != 0)
        return failApi(status, VADG_ERR_INVALID_ARGUMENT, "color_depth=0 forces color scheme S0");
    if (alphaDepth == 0 && alphaScheme != 0)
        return failApi(status, VADG_ERR_INVALID_ARGUMENT, "alpha_depth=0 forces alpha scheme S0");
    auto schemeSupported = [](uint8_t s) {
        return s == 0x00 || s == 0x08 || s == 0xFF;
    };
    if (!schemeSupported(colorScheme))
        return failApi(status, VADG_ERR_UNSUPPORTED, "unsupported color scheme id");
    if (!schemeSupported(alphaScheme))
        return failApi(status, VADG_ERR_UNSUPPORTED, "unsupported alpha scheme id");

    Vec<uint8_t> colorStageIds, alphaStageIds;
    if (dualColorScheme != VADG_SCHEME_CUSTOM &&
        !expandScheme(dualColorScheme, model, 0, colorDepth, colorStageIds, err))
        return failApi(status, VADG_ERR_INVALID_ARGUMENT, "%s", err.c_str());
    if (alphaDepth && alphaScheme != VADG_SCHEME_CUSTOM &&
        !expandScheme(alphaScheme, model, 1, alphaDepth, alphaStageIds, err))
        return failApi(status, VADG_ERR_INVALID_ARGUMENT, "%s", err.c_str());
    /* ---------- build layers ---------- */

    AlgorithmContext colorCtx;
    colorCtx.width = W; colorCtx.height = H; colorCtx.colorModel = model;
    colorCtx.layer = 0; colorCtx.depth = colorDepth; colorCtx.colorFormat = params->colorFormat;
    colorCtx.rowBytes = colorPacked.rowBytes;
    LayerBuildInput colorInput;
    colorInput.packed = colorPacked;
    colorInput.filter = 0;
    colorInput.scheme = dualColorScheme;
    colorInput.customStages = params->customColorStages;
    colorInput.customStageCount = params->customColorStageCount;
    LayerData colorLayer;
    if (indexed && colorDepth == 0) {
        colorLayer.rawSize = 0;
    } else if (!buildLayer(colorInput, colorCtx, colorLayer, err)) {
        return failApi(status, VADG_ERR_INTERNAL, "%s", err.c_str());
    }

    LayerData alphaLayer;
    if (alphaDepth > 0) {
        AlgorithmContext alphaCtx = colorCtx;
        alphaCtx.layer = 1; alphaCtx.depth = alphaDepth; alphaCtx.alphaFormat = params->alphaFormat;
        alphaCtx.rowBytes = alphaPacked.rowBytes;
        LayerBuildInput alphaInput;
        alphaInput.packed = alphaPacked;
        alphaInput.filter = 0;
        alphaInput.scheme = alphaScheme;
        alphaInput.customStages = params->customAlphaStages;
        alphaInput.customStageCount = params->customAlphaStageCount;
        if (!buildLayer(alphaInput, alphaCtx, alphaLayer, err))
            return failApi(status, VADG_ERR_INTERNAL, "%s", err.c_str());
    }

    /* ---------- optional joint RGBA palette candidate ---------- */
    /* Built from the same quantized indices, so both candidates are pixel-identical. */
    bool haveJoint = false;
    Vec<Color> jointPalette;
    Vec<uint16_t> jointIndices;
    PackedLayer jointPacked;
    LayerData jointLayer;
    uint8_t jointDepth = 0;
    uint8_t jointScheme = VADG_SCHEME_S0_NONE;
#if VADG_ENABLE_JOINT
    if (jointMode && alphaDepth > 0 && colorScheme != VADG_SCHEME_CUSTOM &&
        alphaScheme != VADG_SCHEME_CUSTOM && !params->premultipliedHint) {
        const uint32_t jointMaxColors = readLe32(params->reserved + 4);
        const uint16_t jointSemi = readLe16(params->reserved + 8);
        if (jointMaxColors) {
            if (!buildCappedJointPalette(params->rgba, W, H,
                                         jointMaxColors, jointSemi, params->reserved[3],
                                         jointPalette, jointIndices, jointDepth))
                return failApi(status, VADG_ERR_INTERNAL, "capped joint palette failed");
            haveJoint = true;
        }
        if (!jointMaxColors) {
        const size_t pixelCount = size_t(uint64_t(W) * H);
        Vec<KeyIdx> combos; /* sorted (color,alpha) key -> joint slot */
        jointIndices.assign(pixelCount, 0);
        bool overflow = false;
        for (size_t i = 0; i < pixelCount; ++i) {
            const uint32_t key = (uint32_t(colorIndices[i]) << 8) | alphaIndices[i];
            const size_t pos = lowerBoundKey(combos, key);
            uint16_t slot;
            if (pos < combos.size() && combos[pos].key == key) {
                slot = combos[pos].idx;
            } else {
                if (combos.size() >= 65536) { overflow = true; break; }
                slot = uint16_t(combos.size());
                KeyIdx e; e.key = key; e.idx = slot;
                combos.push_back(e);
                for (size_t q = combos.size() - 1; q > pos; --q) {
                    KeyIdx tmp = combos[q]; combos[q] = combos[q - 1]; combos[q - 1] = tmp;
                }
            }
            jointIndices[i] = slot;
        }
        if (!overflow && !combos.empty()) {
            struct OrderEntry { uint32_t key; uint32_t order; size_t idx; };
            Vec<OrderEntry> ord;
            ord.reserve(combos.size());
            for (size_t i = 0; i < combos.size(); ++i) {
                const uint32_t key = combos[i].key;
                const Color& col = colorPalette[key >> 8];
                const uint32_t rgb = (uint32_t(col.r) << 16) | (uint32_t(col.g) << 8) | col.b;
                OrderEntry e;
                e.key = key;
                e.order = spreadBits32((rgb >> 16) & 0xFFu)
                        | (spreadBits32((rgb >> 8) & 0xFFu) << 1)
                        | (spreadBits32(rgb & 0xFFu) << 2);
                e.idx = combos[i].idx; /* stable slot assigned during collection */
                ord.push_back(e);
            }
            portSort(ord.data(), ord.size(), [](const OrderEntry& a, const OrderEntry& b) {
                if (a.order != b.order) return a.order < b.order;
                if ((a.key & 0xFFu) != (b.key & 0xFFu)) return (a.key & 0xFFu) < (b.key & 0xFFu);
                return (a.key >> 8) < (b.key >> 8);
            });
            Vec<uint16_t> remap(combos.size());
            for (size_t i = 0; i < ord.size(); ++i) {
                remap[ord[i].idx] = uint16_t(i);
                const uint32_t key = ord[i].key;
                Color col = colorPalette[key >> 8];
                col.a = alphaPalette[key & 0xFFu].a;
                jointPalette.push_back(col);
            }
            for (size_t i = 0; i < jointIndices.size(); ++i) jointIndices[i] = remap[jointIndices[i]];
        }
        }

            uint8_t d = 0;
            while ((1u << d) < jointPalette.size() && d < 16) ++d;
            jointDepth = jointPalette.size() <= 1 ? 0 : d;
            /* Honor the caller's colorScheme for the joint color layer (S0/S8). */
            jointScheme = jointDepth ? colorScheme : VADG_SCHEME_S0_NONE;
            if (jointDepth) {
                jointPacked.rowBytes = uint32_t(ceilDiv(uint64_t(W) * jointDepth, 8));
                jointPacked.packed.assign(uint64_t(jointPacked.rowBytes) * H, 0);
                Vec<uint8_t> tmp(jointPacked.rowBytes);
                Vec<uint16_t> row(W);
                for (uint32_t y = 0; y < H; ++y) {
                    for (uint32_t x = 0; x < W; ++x) row[x] = jointIndices[uint64_t(y) * W + x];
                    if (!packRow(row.data(), W, jointDepth, tmp.data(), tmp.size()))
                        return failApi(status, VADG_ERR_INTERNAL, "joint index packing failed");
                    for (size_t k = 0; k < tmp.size(); ++k)
                        jointPacked.packed[uint64_t(y) * jointPacked.rowBytes + k] = tmp[k];
                }
                AlgorithmContext jctx;
                jctx.width = W; jctx.height = H; jctx.colorModel = model;
                jctx.layer = 0; jctx.depth = jointDepth; jctx.colorFormat = VADG_CF_RGBA8;
                jctx.rowBytes = jointPacked.rowBytes; jctx.jointPalette = true;
                LayerBuildInput jin;
                jin.packed = jointPacked; jin.scheme = jointScheme; jin.filter = 0;
                if (!buildLayer(jin, jctx, jointLayer, err))
                    return failApi(status, VADG_ERR_INTERNAL, "%s", err.c_str());
            }
            haveJoint = true;
        }
#endif /* VADG_ENABLE_JOINT */

    /* ---------- assemble header + chunks for either candidate ---------- */

    auto assemble = [&](bool useJoint, ByteWriter& w) -> bool {
        const uint8_t outDepth = useJoint ? jointDepth : colorDepth;
        const uint8_t outAlphaDepth = useJoint ? 0 : alphaDepth;
        const uint8_t outColorFormat = useJoint ? uint8_t(VADG_CF_RGBA8) : params->colorFormat;
        const uint8_t outAlphaFormat = useJoint ? uint8_t(0) : params->alphaFormat;
        const uint8_t outColorScheme = useJoint ? jointScheme : colorScheme;
        const uint8_t outAlphaScheme = useJoint ? uint8_t(0) : (alphaDepth ? alphaScheme : 0);
        const uint16_t flags = uint16_t((params->layerOrder & 1) |
            ((outAlphaDepth || useJoint) ? 2 : 0) |
            (indexed && params->premultipliedHint ? 4 : 0) |
            (indexed && quantized ? 0x10 : 0) |
            (useJoint ? 0x20 : 0)); /* bit5: joint RGBA palette */

        w.raw(SIGNATURE, 9);
        w.u8(FORMAT_VERSION_MAJOR); w.u8(FORMAT_VERSION_MINOR); w.u16(36);
        w.u8(outDepth); w.u8(outAlphaDepth);
        w.u8(indexed ? outColorFormat : 0);
        w.u8(indexed && outAlphaDepth ? outAlphaFormat : 0);
        w.u8(0); // interlace_method
        w.u16(flags);
        w.u32(W); w.u32(H);
        w.u8(outColorScheme); w.u8(outAlphaScheme);
        w.u8(model); w.u8(0);
        if (w.bytes.size() != 32) return false;
        w.u32(crc32(w.bytes.data(), 32));

        auto writeColorGroup = [&]() -> bool {
            if (indexed) {
                ByteWriter p;
                if (useJoint) {
                    for (size_t i = 0; i < jointPalette.size(); ++i) {
                        const Color& c = jointPalette[i];
                        p.u8(c.r); p.u8(c.g); p.u8(c.b); p.u8(c.a);
                    }
                } else {
                    for (size_t i = 0; i < colorPalette.size(); ++i)
                        writeColorEntry(p, params->colorFormat, colorPalette[i]);
                }
                if (!writeChunk(w, ID_RGB_PLT, p.bytes.data(), p.bytes.size())) return false;
                if (outDepth == 0) return true;
            }
            return writeLayerChunks(w, ID_RGB_LYR, useJoint ? jointLayer : colorLayer,
                                    true, dualColorScheme == VADG_SCHEME_CUSTOM);
        };
        auto writeAlphaGroup = [&]() -> bool {
            if (outAlphaDepth == 0) return true;
            if (indexed) {
                ByteWriter p;
                for (size_t i = 0; i < alphaPalette.size(); ++i)
                    writeAlphaEntry(p, params->alphaFormat, alphaPalette[i].a);
                if (!writeChunk(w, ID_ALF_PLT, p.bytes.data(), p.bytes.size())) return false;
            }
            return writeLayerChunks(w, ID_ALF_LYR, alphaLayer,
                                    true, alphaScheme == VADG_SCHEME_CUSTOM);
        };

        if (params->layerOrder == 0) {
            if (!writeColorGroup() || !writeAlphaGroup()) return false;
        } else {
            if (!writeAlphaGroup() || !writeColorGroup()) return false;
        }
        return writeChunk(w, ID_IEND, nullptr, 0);
    };

    ByteWriter dualWriter;
    if (!assemble(false, dualWriter))
        return failApi(status, VADG_ERR_INTERNAL, "failed to assemble dual-palette file");
    ByteWriter chosen = dualWriter;
    if (haveJoint && jointMode == 2) {
        ByteWriter jointWriter;
        if (!assemble(true, jointWriter))
            return failApi(status, VADG_ERR_INTERNAL, "failed to assemble joint-palette file");
        chosen = jointWriter;
    } else if (haveJoint && jointMode == 1) {
        ByteWriter jointWriter;
        if (!assemble(true, jointWriter))
            return failApi(status, VADG_ERR_INTERNAL, "failed to assemble joint-palette file");
        if (jointWriter.bytes.size() < dualWriter.bytes.size()) chosen = jointWriter;
    }

    outFile->size = chosen.bytes.size();
    outFile->data = static_cast<uint8_t*>(malloc(outFile->size));
    if (!outFile->data) { outFile->size = 0; return failApi(status, VADG_ERR_NO_MEMORY, "malloc failed"); }
    memcpy(outFile->data, chosen.bytes.data(), outFile->size);
    setStatus(status, VADG_OK, "ok");
    return VADG_OK;
}
/* ---------- automatic "one knob" encoder ---------- */
/* Mirrors JavaScript/codec-lib/src/auto.js exactly. Any change here must be
 * applied there too so both languages emit byte-identical files. */

namespace {

static uint8_t autoBitsForEpsilon(uint8_t eps) {
    uint8_t shift = 0;
    while ((1u << (shift + 1)) <= eps) ++shift;
    return shift;
}

/* Smallest depth d (0..limit) with (1 << d) >= count. */
static uint8_t autoDepthForCount(uint32_t count, uint8_t limit) {
    if (count <= 1) return 0;
    uint8_t d = 0;
    while (d < limit && (1u << d) < count) ++d;
    return d;
}

static uint32_t autoCountRgb(const uint8_t* rgba, uint32_t width, uint32_t height,
                             uint8_t shift, uint8_t cutoff) {
    /* Distinct bucket keys fit in 24 bits; a sorted Vec is used instead of a
     * hash set to keep the build STL-free. */
    const uint64_t pixels = uint64_t(width) * height;
    Vec<uint32_t> keys;
    for (uint64_t i = 0; i < pixels; ++i) {
        if (rgba[i * 4 + 3] <= cutoff) continue;
        const uint32_t key = ((uint32_t(rgba[i * 4]) >> shift) << 16)
                           | ((uint32_t(rgba[i * 4 + 1]) >> shift) << 8)
                           | (uint32_t(rgba[i * 4 + 2]) >> shift);
        keys.push_back(key);
    }
    portSort(keys.data(), keys.size(), Ascending<uint32_t>());
    uint32_t distinct = 0;
    for (size_t i = 0; i < keys.size(); ++i)
        if (i == 0 || keys[i] != keys[i - 1]) ++distinct;
    return distinct;
}

static uint32_t autoCountAlpha(const uint8_t* rgba, uint32_t width, uint32_t height,
                               uint8_t shift) {
    const uint64_t pixels = uint64_t(width) * height;
    Vec<uint8_t> keys;
    for (uint64_t i = 0; i < pixels; ++i) keys.push_back(uint8_t(rgba[i * 4 + 3] >> shift));
    portSort(keys.data(), keys.size(), Ascending<uint8_t>());
    uint32_t distinct = 0;
    for (size_t i = 0; i < keys.size(); ++i)
        if (i == 0 || keys[i] != keys[i - 1]) ++distinct;
    return distinct;
}

} // namespace

extern "C" VADG_API int encodeVadgAuto(const uint8_t* rgba, size_t rgbaSize,
                                       uint32_t width, uint32_t height,
                                       VadgBuffer* outFile, VadgStatusInfo* status,
                                       VadgAutoResult* result) {
#if !VADG_ENABLE_AUTO
    setStatus(status, VADG_OK, "ok");
    if (!outFile) return failApi(status, VADG_ERR_INVALID_ARGUMENT, "null outFile");
    outFile->data = nullptr;
    outFile->size = 0;
    if (result) memset(result, 0, sizeof(*result));
    return failApi(status, VADG_ERR_UNSUPPORTED, "auto encoder disabled in this build");
#else
    setStatus(status, VADG_OK, "ok");
    if (!outFile) return failApi(status, VADG_ERR_INVALID_ARGUMENT, "null outFile");
    outFile->data = nullptr;
    outFile->size = 0;
    if (result) memset(result, 0, sizeof(*result));
    if (!rgba) return failApi(status, VADG_ERR_INVALID_ARGUMENT, "null rgba");
    if (width == 0 || height == 0) return failApi(status, VADG_ERR_INVALID_ARGUMENT, "invalid dimensions");
    if (uint64_t(width) * height > MAX_PIXELS) return failApi(status, VADG_ERR_INVALID_ARGUMENT, "image too large");
    if (rgbaSize < uint64_t(width) * height * 4)
        return failApi(status, VADG_ERR_INVALID_ARGUMENT, "rgba buffer too small");

    const uint8_t rgbShift = autoBitsForEpsilon(2);
    const uint8_t alphaShift = autoBitsForEpsilon(2);
    const uint32_t rawColors = autoCountRgb(rgba, width, height, 0, 0);
    const uint32_t clusteredColors = autoCountRgb(rgba, width, height, rgbShift, 0);
    const uint32_t rawAlpha = autoCountAlpha(rgba, width, height, 0);
    const uint32_t clusteredAlpha = autoCountAlpha(rgba, width, height, alphaShift);

    bool opaque = true;
    const uint64_t pixels = uint64_t(width) * height;
    for (uint64_t i = 0; i < pixels; ++i) {
        if (rgba[i * 4 + 3] != 255) { opaque = false; break; }
    }

    uint8_t colorDepth = clusteredColors == 0 ? 0 : autoDepthForCount(clusteredColors, 16);
    if (rawColors > 1 && colorDepth == 0) colorDepth = 1;
    const uint8_t alphaDepth = (opaque || clusteredAlpha <= 1)
                             ? 0 : autoDepthForCount(clusteredAlpha, 16);

    uint8_t colorSchemes[2];
    size_t colorSchemeCount = 0;
    colorSchemes[colorSchemeCount++] = VADG_SCHEME_S0_NONE;
    if (colorDepth > 0) {
        colorSchemes[colorSchemeCount++] = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
    }
    uint8_t alphaSchemes[2];
    size_t alphaSchemeCount = 0;
    alphaSchemes[alphaSchemeCount++] = VADG_SCHEME_S0_NONE;
    if (alphaDepth) {
        alphaSchemes[alphaSchemeCount++] = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
    }

    size_t bestSize = 0;
    uint8_t bestColor = colorSchemes[0];
    uint8_t bestAlpha = alphaSchemes[0];
    Vec<uint8_t> bestBytes;
    bool haveBest = false;
    Str err;

    for (size_t ci = 0; ci < colorSchemeCount; ++ci) {
        for (size_t ai = 0; ai < alphaSchemeCount; ++ai) {
            VadgEncodeParams p;
            vadgEncodeParamsInit(&p);
            p.width = width; p.height = height;
            p.rgba = rgba; p.rgbaSize = rgbaSize;
            p.colorModel = VADG_MODEL_INDEXED;
            p.colorDepth = colorDepth;
            p.alphaDepth = alphaDepth;
            p.colorFormat = VADG_CF_RGB8;
            p.alphaFormat = VADG_AF_U8;
            p.colorScheme = colorSchemes[ci];
            p.alphaScheme = alphaSchemes[ai];
            p.reserved[0] = 0; /* ADAPTIVE */
            p.reserved[1] = 0; /* ADAPTIVE */
            p.reserved[2] = 1; /* auto: dual vs joint palette, keep smaller */

            VadgBuffer trial;
            VadgStatusInfo trialStatus;
            const int rc = encodeVadg(&p, &trial, &trialStatus);
            if (rc != VADG_OK) continue;
            if (!haveBest || trial.size < bestSize) {
                bestSize = trial.size;
                bestColor = colorSchemes[ci];
                bestAlpha = alphaSchemes[ai];
                bestBytes.assign(trial.data, trial.data + trial.size);
                haveBest = true;
            }
            vadgBufferFree(&trial);
        }
    }

    if (!haveBest)
        return failApi(status, VADG_ERR_INTERNAL, "no valid scheme combination for auto encoding");

    outFile->size = bestSize;
    outFile->data = static_cast<uint8_t*>(malloc(bestSize));
    if (!outFile->data) {
        outFile->size = 0;
        return failApi(status, VADG_ERR_NO_MEMORY, "malloc failed");
    }
    memcpy(outFile->data, bestBytes.data(), bestSize);

    if (result) {
        result->distinctColors = rawColors;
        result->clusteredColors = clusteredColors;
        result->distinctAlpha = rawAlpha;
        result->clusteredAlpha = clusteredAlpha;
        result->opaque = opaque ? 1 : 0;
        result->colorDepth = colorDepth;
        result->alphaDepth = alphaDepth;
        result->colorScheme = bestColor;
        result->alphaScheme = bestAlpha;
        result->fileSize = bestSize;
    }
    setStatus(status, VADG_OK, "ok");
    return VADG_OK;
}
#endif /* VADG_ENABLE_AUTO */


/* ---------- exported helpers ---------- */

extern "C" VADG_API int vadgExtractColorPalette(const uint8_t* rgba, size_t rgbaSize,
                                                uint32_t width, uint32_t height,
                                                uint8_t depth, uint8_t method,
                                                uint8_t* outRgb, size_t outCount) {
    if (!rgba || !outRgb || depth > 16 || method > 3 ||
        rgbaSize < uint64_t(width) * height * 4)
        return VADG_ERR_INVALID_ARGUMENT;
    const size_t n = size_t(1) << depth;
    if (outCount < n) return VADG_ERR_INVALID_ARGUMENT;
    bool quantized = false;
    Vec<uint32_t> keys = extractColorPaletteKeys(rgba, width, height, depth, method, quantized);
    fillPaletteRemainder(keys, n); // viewer preview grid keeps 2^depth slots
    for (size_t i = 0; i < n; ++i) {
        outRgb[i * 3]     = uint8_t((keys[i] >> 16) & 0xFFu);
        outRgb[i * 3 + 1] = uint8_t((keys[i] >> 8) & 0xFFu);
        outRgb[i * 3 + 2] = uint8_t(keys[i] & 0xFFu);
    }
    return VADG_OK;
}

extern "C" VADG_API int vadgExtractAlphaPalette(const uint8_t* rgba, size_t rgbaSize,
                                                uint32_t width, uint32_t height,
                                                uint8_t depth, uint8_t method,
                                                uint8_t* outAlpha, size_t outCount) {
    if (!rgba || !outAlpha || depth > 16 || method > 3 ||
        rgbaSize < uint64_t(width) * height * 4)
        return VADG_ERR_INVALID_ARGUMENT;
    const size_t n = size_t(1) << depth;
    if (outCount < n) return VADG_ERR_INVALID_ARGUMENT;
    Vec<uint8_t> levels = extractAlphaLevels(rgba, width, height, depth, method);
    fillPaletteRemainder(levels, n); // viewer preview grid keeps 2^depth slots
    for (size_t i = 0; i < n; ++i) outAlpha[i] = levels[i];
    return VADG_OK;
}

extern "C" VADG_API int vadgPreviewJointPalette(const uint8_t* rgba, size_t rgbaSize,
                                                uint32_t width, uint32_t height,
                                                uint32_t maxColors, uint16_t semiColorCount,
                                                uint8_t method, uint8_t* outRgba,
                                                size_t outCount, size_t* outEntries) {
    if (!rgba || !outRgba || !outEntries || width == 0 || height == 0 ||
        method > 4 || maxColors < 2 || maxColors > 65536 ||
        rgbaSize < uint64_t(width) * height * 4)
        return VADG_ERR_INVALID_ARGUMENT;
    if (outCount < size_t(maxColors) * 4) return VADG_ERR_INVALID_ARGUMENT;
    Vec<Color> entries;
    Vec<uint16_t> indices;
    uint8_t depth = 0;
    if (!buildCappedJointPalette(rgba, width, height, maxColors, semiColorCount,
                                 method, entries, indices, depth))
        return VADG_ERR_INTERNAL;
    const size_t n = port::pmin<size_t>(entries.size(), maxColors);
    for (size_t i = 0; i < n; ++i) {
        outRgba[i * 4] = entries[i].r;
        outRgba[i * 4 + 1] = entries[i].g;
        outRgba[i * 4 + 2] = entries[i].b;
        outRgba[i * 4 + 3] = entries[i].a;
    }
    *outEntries = n;
    return VADG_OK;
}

#endif /* VADG_DECODE_ONLY */

/* ---------- decode helpers ---------- */

namespace {

struct Header {
    uint8_t colorDepth = 0, alphaDepth = 0, colorFormat = 0, alphaFormat = 0;
    uint8_t colorScheme = 0, alphaScheme = 0, colorModel = 0;
    uint16_t flags = 0;
    uint32_t width = 0, height = 0;
    uint8_t versionMinor = 0;
    bool compact = false;
    /* New files have a 36-byte header with no palette-count fields. Legacy
     * 52-byte files are still readable: their counts are ignored and the
     * palette sizes are derived from chunk lengths in both layouts. */
    bool legacyHeader = false;
    bool jointPalette = false;
    size_t chunkOffset = 36;
};

static uint8_t depthForPaletteCount(uint64_t n, bool layerExists) {
    if (n <= 1) return layerExists ? 1 : 0;
    uint8_t d = 0;
    while (d < 16 && (uint64_t(1) << d) < n) ++d;
    return d;
}

bool parseHeader(const Vec<uint8_t>& file, Header& h, Str& err) {
    if (file.size() < 12) { err = "file shorter than header"; return false; }
    if (memcmp(file.data(), SIGNATURE, 9) != 0) { err = "bad signature"; return false; }
    uint16_t headerSize = readBe16(file.data() + 11);
#if VADG_MINIMAL_DECODER
    if (headerSize != 36) { err = "unsupported header_size"; return false; }
    h.legacyHeader = false;
    h.versionMinor = file[10];
    if (h.versionMinor != FORMAT_VERSION_MINOR) { err = "unsupported version_minor"; return false; }
    h.compact = true;
    if (file.size() < 36) { err = "file shorter than 36-byte header"; return false; }
    if (crc32(file.data(), 32) != readBe32(file.data() + 32)) { err = "header CRC mismatch"; return false; }
    h.colorScheme = file[28];
    h.alphaScheme = file[29];
    h.colorModel = file[30];
    if (file[31] != 0) { err = "reserved header byte must be 0"; return false; }
#else
    if (headerSize == 36) {
        h.legacyHeader = false;
        h.versionMinor = file[10];
        if (h.versionMinor > FORMAT_VERSION_MINOR) { err = "unsupported version_minor"; return false; }
        h.compact = h.versionMinor >= 1;
        if (file.size() < 36) { err = "file shorter than 36-byte header"; return false; }
        if (crc32(file.data(), 32) != readBe32(file.data() + 32)) { err = "header CRC mismatch"; return false; }
        h.colorScheme = file[28];
        h.alphaScheme = file[29];
        h.colorModel = file[30];
        if (file[31] != 0) { err = "reserved header byte must be 0"; return false; }
    } else if (headerSize >= 52) {
        h.legacyHeader = true;
        if (file.size() < 52) { err = "file shorter than 52-byte header"; return false; }
        if (crc32(file.data(), 48) != readBe32(file.data() + 48)) { err = "header CRC mismatch"; return false; }
        h.colorScheme = file[44];
        h.alphaScheme = file[45];
        h.colorModel = file[46];
        if (file[47] != 0) { err = "reserved header byte must be 0"; return false; }
    } else {
        err = "unsupported header_size";
        return false;
    }
#endif
    if (file.size() < headerSize) { err = "file shorter than header_size"; return false; }
    h.chunkOffset = headerSize;
    if (file[9] != 1) { err = "unsupported version_major"; return false; }
    h.colorDepth = file[13];
    h.alphaDepth = file[14];
    h.colorFormat = file[15];
    h.alphaFormat = file[16];
    if (file[17] != 0) { err = "interlace_method must be 0"; return false; }
    h.flags = readBe16(file.data() + 18);
    h.width = readBe32(file.data() + 20);
    h.height = readBe32(file.data() + 24);
    if (h.width == 0 || h.height == 0 || uint64_t(h.width) * h.height > MAX_PIXELS) {
        err = "invalid image dimensions";
        return false;
    }
    if (h.flags & 0xFFC8) { err = "reserved flag bits must be 0"; return false; } /* bit3,bit6..15 reserved */
    if (h.colorModel > 1) { err = "invalid color_model"; return false; }
    h.jointPalette = (h.flags & 0x20) != 0;
    if (h.jointPalette) {
        if (h.colorModel != VADG_MODEL_INDEXED) { err = "JOINT_PALETTE requires INDEXED"; return false; }
        if (h.alphaDepth != 0) { err = "JOINT_PALETTE requires alpha_depth=0"; return false; }
        if (h.colorFormat != VADG_CF_RGBA8 && h.colorFormat != VADG_CF_BGRA8 && h.colorFormat != VADG_CF_RGBA16) {
            err = "JOINT_PALETTE requires an alpha-bearing color_format"; return false;
        }
        if (h.alphaScheme != 0) { err = "JOINT_PALETTE requires alpha scheme S0"; return false; }
        if (!(h.flags & 2)) { err = "JOINT_PALETTE requires HAS_ALPHA"; return false; }
    }
    if (h.colorModel == VADG_MODEL_INDEXED) {
        if (h.colorDepth > 16 || h.alphaDepth > 16) { err = "INDEXED depth must be <= 16"; return false; }
        if (!colorEntryBytes(h.colorFormat)) { err = "unsupported color_format"; return false; }
        if (h.alphaDepth && !alphaEntryBytes(h.alphaFormat)) { err = "unsupported alpha_format"; return false; }
    } else {
        if (h.colorDepth == 0 || h.colorDepth > 16 || h.alphaDepth > 16) { err = "invalid NON_INDEXED depth"; return false; }
        if (h.colorFormat || h.alphaFormat || (h.flags & 4)) {
            err = "NON_INDEXED header constraint violated";
            return false;
        }
    }
    // Unregistered official scheme IDs are never reused.
    auto supported = [](uint8_t s) {
#if VADG_MINIMAL_DECODER
        return s == 0x00 || s == 0x08;
#else
        if (s == 0x02 || s == 0x03 || s == 0x04 || s == 0x05 || s == 0x06 ||
            s == 0x07 || s == 0x09 || s == 0x0A) return false;
        return s == 0x00 || s == 0x08 || s == 0xFF;
#endif
    };
    if (!supported(h.colorScheme) || !supported(h.alphaScheme)) { err = "unsupported scheme id"; return false; }
    if (h.alphaDepth == 0 && h.alphaScheme != 0) { err = "alpha_depth=0 requires alpha scheme S0"; return false; }
    if (h.colorModel == VADG_MODEL_INDEXED && h.colorDepth == 0 && h.colorScheme != 0) {
        err = "color_depth=0 requires color scheme S0";
        return false;
    }
    return true;
}

bool expectedCriticalChunks(const Header& h, Vec<uint8_t>& expected) {
    const bool indexed = h.colorModel == VADG_MODEL_INDEXED;
    if (h.flags & 1) {
        if (h.alphaDepth) expected.push_back(indexed ? ID_ALF_PLT : ID_ALF_LYR);
        if (indexed && h.alphaDepth) expected.push_back(ID_ALF_LYR);
        if (indexed) expected.push_back(ID_RGB_PLT);
        if (indexed ? h.colorDepth > 0 : true) expected.push_back(ID_RGB_LYR);
    } else {
        if (indexed) expected.push_back(ID_RGB_PLT);
        if (indexed ? h.colorDepth > 0 : true) expected.push_back(ID_RGB_LYR);
        if (h.alphaDepth) {
            if (indexed) expected.push_back(ID_ALF_PLT);
            expected.push_back(ID_ALF_LYR);
        }
    }
    return true;
}

bool concatenateLayers(const Vec<Chunk>& critical,
                       Vec<uint8_t>& colorBytes, Vec<uint8_t>& alphaBytes,
                       Str& err) {
    uint8_t lastId = 0xFF;
    unsigned seenLayers = 0;
    for (size_t ci = 0; ci < critical.size(); ++ci) {
        const Chunk& c = critical[ci];
        Vec<uint8_t>* target = nullptr;
        if (c.id == ID_RGB_LYR || c.id == ID_ALF_LYR) {
            unsigned bit = c.id == ID_RGB_LYR ? 1u : 2u;
            if ((seenLayers & bit) && lastId != c.id) {
                err = "layer segments are not consecutive";
                return false;
            }
            seenLayers |= bit;
            target = c.id == ID_RGB_LYR ? &colorBytes : &alphaBytes;
        }
        if (target) target->appendRaw(c.data.data(), c.data.size());
        lastId = c.id;
    }
    return true;
}

bool decodeLayerPipeline(LayerData& layer, uint8_t scheme, bool compact,
                         const AlgorithmContext& ctx,
                         Str& warnings, Vec<uint8_t>& packed, Str& err) {
#if VADG_MINIMAL_DECODER
    /* Current v1.1 files omit Stage descriptors; the header scheme is the
     * single source of truth. No CUSTOM / legacy Stage-list handling. */
    Vec<uint8_t> ids;
    Str expandErr;
    if (!expandScheme(scheme, ctx.colorModel, ctx.layer, ctx.depth, ids, expandErr, ctx.jointPalette)) {
        err = expandErr;
        return false;
    }
    layer.stages.resize(ids.size());
    for (size_t i = 0; i < ids.size(); ++i) {
        StageRuntime& s = layer.stages[i];
        s.algorithmId = ids[i];
        s.compressedSize = layer.finalBlob.size();
        if (!makeDefaultParams(s.algorithmId, ctx, s.params, err)) return false;
    }
#else
    if (compact && scheme != VADG_SCHEME_CUSTOM) {
        /* v1.1 omits Stage descriptors for official schemes; rebuild them from
         * the header scheme and use the whole final_blob as the stage output. */
        Vec<uint8_t> ids;
        Str expandErr;
        if (!expandScheme(scheme, ctx.colorModel, ctx.layer, ctx.depth, ids, expandErr, ctx.jointPalette)) {
            err = expandErr;
            return false;
        }
        layer.stages.resize(ids.size());
        for (size_t i = 0; i < ids.size(); ++i) {
            StageRuntime& s = layer.stages[i];
            s.algorithmId = ids[i];
            s.compressedSize = layer.finalBlob.size();
            if (!makeDefaultParams(s.algorithmId, ctx, s.params, err)) return false;
        }
    } else if (!compact && scheme != VADG_SCHEME_CUSTOM && scheme <= 0x08) {
        // v1.0 official schemes: warn on Stage mismatch (#25), but follow the file.
        Vec<uint8_t> expected;
        Str expandErr;
        if (!expandScheme(scheme, ctx.colorModel, ctx.layer, ctx.depth, expected, expandErr, ctx.jointPalette)) {
            err = expandErr;
            return false;
        }
        Vec<uint8_t> actual;
        for (size_t i = 0; i < layer.stages.size(); ++i) actual.push_back(layer.stages[i].algorithmId);
        if (!vecEqual(actual, expected)) appendWarning(warnings, "official scheme stage list differs from file stages");
    }
#endif
    if (scheme == 0x08 && layer.filter != 0) {
        err = "S8 requires filter_method=0";
        return false;
    }
    if (layer.rawSize == 0 && layer.stages.empty()) { packed.clear(); return true; }
    Vec<uint8_t> current = layer.finalBlob;
    for (size_t i = layer.stages.size(); i-- > 0;) {
        const StageRuntime& stage = layer.stages[i];
        size_t expectedLen = i == 0 ? size_t(layer.rawSize) : size_t(layer.stages[i - 1].compressedSize);
        const AlgorithmEntry* entry = findAlgorithm(stage.algorithmId);
        Vec<uint8_t> next;
        Str stageErr;
        if (!entry || !entry->decode(current, stage.params, ctx, expectedLen, next, stageErr)) {
            err = Str("stage ") + algorithmName(stage.algorithmId) + ": " + stageErr;
            return false;
        }
        current = next;
    }
    if (current.size() != layer.rawSize) { err = "layer output size mismatch"; return false; }
    if (!reverseFilters(current, ctx.rowBytes, ctx.height, layer.filter, packed)) {
        err = "inverse scanline filter failed";
        return false;
    }
    return true;
}

} // namespace

extern "C" VADG_API int decodeVadg(const uint8_t* fileData, size_t fileSize,
                                   VadgImage* outImage, VadgStatusInfo* status) {
    setStatus(status, VADG_OK, "ok");
    if (!fileData || !outImage) return failApi(status, VADG_ERR_INVALID_ARGUMENT, "null argument");
    memset(outImage, 0, sizeof(*outImage));

    Vec<uint8_t> file(fileData, fileData + fileSize);
    Header h;
    Str err, warnings;
    if (!parseHeader(file, h, err)) return failApi(status, VADG_ERR_MALFORMED, "%s", err.c_str());

    Vec<uint8_t> expected;
    expectedCriticalChunks(h, expected);
    Vec<Chunk> critical, auxiliary;
    if (!readChunks(file, h.chunkOffset, critical, auxiliary, err))
        return failApi(status, VADG_ERR_MALFORMED, "%s", err.c_str());
    for (size_t i = 0; i < auxiliary.size(); ++i)
        if (!auxiliary[i].crcOk) appendWarning(warnings, "auxiliary chunk CRC mismatch");

    Vec<uint8_t> actual;
    for (size_t i = 0; i < critical.size(); ++i) actual.push_back(critical[i].id);
    if (!vecEqual(actual, expected)) return failApi(status, VADG_ERR_MALFORMED, "critical chunk set/order mismatch");

    Vec<uint8_t> colorBytes, alphaBytes;
    if (!concatenateLayers(critical, colorBytes, alphaBytes, err))
        return failApi(status, VADG_ERR_MALFORMED, "%s", err.c_str());

    Vec<Color> colorPalette, alphaPalette;
    uint64_t colorCount = 0, alphaCount = 0;
    for (size_t ci = 0; ci < critical.size(); ++ci) {
        const Chunk& c = critical[ci];
        if (c.id == ID_RGB_PLT) {
            size_t B = colorEntryBytes(h.colorFormat);
            if (!B || c.data.size() % B != 0) {
                return failApi(status, VADG_ERR_MALFORMED, "RGB_PLT length not a multiple of entry size");
            }
            colorCount = c.data.size() / B;
            if (colorCount < 1 || colorCount > (uint64_t(1) << h.colorDepth) ||
                depthForPaletteCount(colorCount, false) != h.colorDepth) {
                return failApi(status, VADG_ERR_MALFORMED, "RGB_PLT count/depth mismatch");
            }
            ByteReader r(c.data);
            colorPalette.reserve(size_t(colorCount));
            for (uint64_t i = 0; i < colorCount; ++i) colorPalette.push_back(readColorEntry(r, h.colorFormat));
        } else if (c.id == ID_ALF_PLT) {
            size_t B = alphaEntryBytes(h.alphaFormat);
            if (!B || c.data.size() % B != 0) {
                return failApi(status, VADG_ERR_MALFORMED, "ALF_PLT length not a multiple of entry size");
            }
            alphaCount = c.data.size() / B;
            if (alphaCount < 1 || alphaCount > (uint64_t(1) << h.alphaDepth) ||
                depthForPaletteCount(alphaCount, true) != h.alphaDepth) {
                return failApi(status, VADG_ERR_MALFORMED, "ALF_PLT count/depth mismatch");
            }
            ByteReader r(c.data);
            alphaPalette.reserve(size_t(alphaCount));
            for (uint64_t i = 0; i < alphaCount; ++i) {
                Color col;
                col.a = readAlphaEntry(r, h.alphaFormat);
                alphaPalette.push_back(col);
            }
        }
    }

    LayerData colorLayer, alphaLayer;
    if (!colorBytes.empty()) {
        if (!parseLayer(colorBytes, h.compact, h.colorScheme == VADG_SCHEME_CUSTOM,
                        colorLayer, err))
            return failApi(status, VADG_ERR_MALFORMED, "%s", err.c_str());
    }
    if (h.alphaDepth && !alphaBytes.empty()) {
        if (!parseLayer(alphaBytes, h.compact, h.alphaScheme == VADG_SCHEME_CUSTOM,
                        alphaLayer, err))
            return failApi(status, VADG_ERR_MALFORMED, "%s", err.c_str());
    }

    AlgorithmContext ctx;
    ctx.width = h.width; ctx.height = h.height; ctx.colorModel = h.colorModel;
    ctx.colorFormat = h.colorFormat; ctx.alphaFormat = h.alphaFormat;
    ctx.jointPalette = h.jointPalette;

    uint32_t colorRowBytes = 0, alphaRowBytes = 0;
    if (h.colorModel == VADG_MODEL_INDEXED) {
        colorRowBytes = uint32_t(ceilDiv(uint64_t(h.width) * h.colorDepth, 8));
        ctx.rowBytes = colorRowBytes;
    } else {
        colorRowBytes = uint32_t(ceilDiv(uint64_t(h.width) * 3 * h.colorDepth, 8));
        ctx.rowBytes = colorRowBytes;
    }
    alphaRowBytes = uint32_t(ceilDiv(uint64_t(h.width) * h.alphaDepth, 8));

    Vec<uint8_t> colorData, alphaData;
    ctx.layer = 0; ctx.depth = h.colorDepth;
    if (h.colorModel == VADG_MODEL_INDEXED && h.colorDepth == 0) {
        colorData.clear();
    } else {
        if (!decodeLayerPipeline(colorLayer, h.colorScheme, h.compact, ctx, warnings, colorData, err))
            return failApi(status, VADG_ERR_MALFORMED, "%s", err.c_str());
    }
    if (h.alphaDepth) {
        ctx.layer = 1; ctx.depth = h.alphaDepth; ctx.rowBytes = alphaRowBytes;
        if (!decodeLayerPipeline(alphaLayer, h.alphaScheme, h.compact, ctx, warnings, alphaData, err))
            return failApi(status, VADG_ERR_MALFORMED, "%s", err.c_str());
    }

    /* ---------- reconstruct RGBA ---------- */

    size_t pixels = size_t(uint64_t(h.width) * h.height);
    Vec<uint8_t> rgba(pixels * 4, 0);
    Vec<uint16_t> colorVals(size_t(h.width) * (h.colorModel == VADG_MODEL_DIRECT ? 3 : 1));
    Vec<uint16_t> alphaVals(h.width);
    uint16_t colorMax = h.colorDepth ? uint16_t((1u << h.colorDepth) - 1) : 0;
    uint16_t alphaMax = h.alphaDepth ? uint16_t((1u << h.alphaDepth) - 1) : 0;
    bool premultiplied = (h.colorModel == VADG_MODEL_INDEXED) && ((h.flags & 4) != 0);

    for (uint32_t y = 0; y < h.height; ++y) {
        if (!(h.colorModel == VADG_MODEL_INDEXED && h.colorDepth == 0)) {
            if (!unpackRow(colorData.data() + uint64_t(y) * colorRowBytes, colorRowBytes,
                           h.colorModel == VADG_MODEL_DIRECT ? h.width * 3 : h.width,
                           h.colorDepth, colorVals.data()))
                return failApi(status, VADG_ERR_MALFORMED, "color row unpack failed");
        }
        if (h.alphaDepth && !unpackRow(alphaData.data() + uint64_t(y) * alphaRowBytes, alphaRowBytes,
                                       h.width, h.alphaDepth, alphaVals.data()))
            return failApi(status, VADG_ERR_MALFORMED, "alpha row unpack failed");

        for (uint32_t x = 0; x < h.width; ++x) {
            uint8_t* dst = rgba.data() + (uint64_t(y) * h.width + x) * 4;
            uint8_t alpha = 255;
            if (h.colorModel == VADG_MODEL_INDEXED) {
                uint16_t c = 0;
                if (h.colorDepth > 0) {
                    c = colorVals[x];
                    if (c > colorMax) return failApi(status, VADG_ERR_MALFORMED, "color index bit range");
                }
                if (c >= colorPalette.size()) return failApi(status, VADG_ERR_MALFORMED, "color index out of range");
                Color color = colorPalette[c];
                if (premultiplied && color.a) {
                    color.r = uint8_t(port::pmin<uint32_t>(255, (uint32_t(color.r) * 255 + color.a / 2) / color.a));
                    color.g = uint8_t(port::pmin<uint32_t>(255, (uint32_t(color.g) * 255 + color.a / 2) / color.a));
                    color.b = uint8_t(port::pmin<uint32_t>(255, (uint32_t(color.b) * 255 + color.a / 2) / color.a));
                }
                dst[0] = color.r; dst[1] = color.g; dst[2] = color.b;
                if (h.alphaDepth == 0) alpha = color.a;
            } else {
                uint16_t r = colorVals[size_t(x) * 3];
                uint16_t g = colorVals[size_t(x) * 3 + 1];
                uint16_t b = colorVals[size_t(x) * 3 + 2];
                if (r > colorMax || g > colorMax || b > colorMax)
                    return failApi(status, VADG_ERR_MALFORMED, "DIRECT sample out of range");
                dst[0] = scaleUp(r, h.colorDepth);
                dst[1] = scaleUp(g, h.colorDepth);
                dst[2] = scaleUp(b, h.colorDepth);
            }
            if (h.alphaDepth) {
                uint16_t a = alphaVals[x];
                if (a > alphaMax) return failApi(status, VADG_ERR_MALFORMED, "alpha index/sample bit range");
                if (h.colorModel == VADG_MODEL_INDEXED) {
                    if (a >= alphaPalette.size()) return failApi(status, VADG_ERR_MALFORMED, "alpha index out of range");
                    alpha = alphaPalette[a].a;
                } else {
                    alpha = scaleUp(a, h.alphaDepth);
                }
            }
            dst[3] = alpha;
        }
    }

    outImage->rgba = static_cast<uint8_t*>(malloc(rgba.size()));
    if (!outImage->rgba) return failApi(status, VADG_ERR_NO_MEMORY, "malloc failed");
    memcpy(outImage->rgba, rgba.data(), rgba.size());
    outImage->rgbaSize = rgba.size();
    outImage->width = h.width;
    outImage->height = h.height;
    outImage->colorModel = h.colorModel;
    outImage->colorDepth = h.colorDepth;
    outImage->alphaDepth = h.alphaDepth;
    outImage->colorFormat = h.colorFormat;
    outImage->alphaFormat = h.alphaFormat;
    outImage->colorScheme = h.colorScheme;
    outImage->alphaScheme = h.alphaScheme;
    Vec<uint8_t> colorStages, alphaStages;
    if (h.colorScheme == 0xFF) for (size_t i = 0; i < colorLayer.stages.size(); ++i) colorStages.push_back(colorLayer.stages[i].algorithmId);
    if (h.alphaScheme == 0xFF && h.alphaDepth) for (size_t i = 0; i < alphaLayer.stages.size(); ++i) alphaStages.push_back(alphaLayer.stages[i].algorithmId);
    outImage->colorLossy = uint8_t(schemeIsLossy(h.colorScheme, colorStages) || ((h.flags & 0x10) != 0));
    outImage->alphaLossy = uint8_t(h.alphaDepth && schemeIsLossy(h.alphaScheme, alphaStages));
    if (!warnings.empty()) {
        Str w(warnings);
        /* Str capacity (512) equals sizeof(outImage->warnings); the original
         * resize branch is unreachable. Keep equivalent semantics regardless. */
        if (w.size() >= sizeof(outImage->warnings))
            w = Str(w.c_str(), sizeof(outImage->warnings) - 1);
        memcpy(outImage->warnings, w.c_str(), w.size() + 1);
    } else {
        outImage->warnings[0] = 0;
    }
    setStatus(status, VADG_OK, "ok");
    return VADG_OK;
}

} // namespace vadg

extern "C" VADG_API void vadgBufferFree(VadgBuffer* buffer) {
    if (!buffer) return;
    free(buffer->data);
    buffer->data = nullptr;
    buffer->size = 0;
}

extern "C" VADG_API void vadgImageFree(VadgImage* image) {
    if (!image) return;
    free(image->rgba);
    image->rgba = nullptr;
    image->rgbaSize = 0;
}

extern "C" VADG_API const char* vadgAlgorithmName(uint8_t algorithmId) {
    return vadg::algorithmName(algorithmId);
}

extern "C" VADG_API const char* vadgSchemeName(uint8_t schemeId) {
    return vadg::schemeName(schemeId);
}

extern "C" VADG_API int vadgLibraryVersion(void) { return 0x010100; }
