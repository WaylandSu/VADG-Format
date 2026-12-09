#include "vadg_common.h"

#include <stdarg.h>

#ifndef VADG_ENABLE_FILTERS
#define VADG_ENABLE_FILTERS 1
#endif

/* Decode-only builds only ever pass literal strings or "%s" to the status
 * helpers. A tiny copy routine avoids pulling vsnprintf (and the CRT stdio
 * import) into the decode DLL. Encoder builds keep the general formatter. */
#ifndef VADG_MINIMAL_STATUS
# if defined(VADG_DECODE_ONLY)
#  define VADG_MINIMAL_STATUS 1
# else
#  define VADG_MINIMAL_STATUS 0
# endif
#endif

namespace vadg {

static const uint32_t* crcTable() {
    static uint32_t table[256];
    static bool ready = false;
    if (!ready) {
        for (uint32_t i = 0; i < 256; ++i) {
            uint32_t c = i;
            for (int k = 0; k < 8; ++k)
                c = (c & 1) ? (0xEDB88320u ^ (c >> 1)) : (c >> 1);
            table[i] = c;
        }
        ready = true;
    }
    return table;
}

uint32_t crc32(const uint8_t* data, size_t size) {
    const uint32_t* table = crcTable();
    uint32_t c = 0xFFFFFFFFu;
    for (size_t i = 0; i < size; ++i)
        c = table[(c ^ data[i]) & 0xFFu] ^ (c >> 8);
    return c ^ 0xFFFFFFFFu;
}

uint32_t crc32(const Vec<uint8_t>& data) {
    return crc32(data.data(), data.size());
}

#if VADG_MINIMAL_STATUS
static void writeStatus(VadgStatusInfo* st, int code, const char* fmt, va_list ap) {
    if (!st) return;
    st->code = code;
    const char* text = fmt;
    if (fmt[0] == '%' && fmt[1] == 's' && fmt[2] == 0) text = va_arg(ap, const char*);
    size_t n = text ? strlen(text) : 0;
    if (n >= sizeof(st->message)) n = sizeof(st->message) - 1;
    if (n) memcpy(st->message, text, n);
    st->message[n] = 0;
}
#else
static void writeStatus(VadgStatusInfo* st, int code, const char* fmt, va_list ap) {
    if (!st) return;
    st->code = code;
    vsnprintf(st->message, sizeof(st->message), fmt, ap);
    st->message[sizeof(st->message) - 1] = 0;
}
#endif

void setStatus(VadgStatusInfo* st, int code, const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    writeStatus(st, code, fmt, ap);
    va_end(ap);
}

bool fail(VadgStatusInfo* st, int code, const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    writeStatus(st, code, fmt, ap);
    va_end(ap);
    return false;
}

int failApi(VadgStatusInfo* st, int code, const char* fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    writeStatus(st, code, fmt, ap);
    va_end(ap);
    return code;
}

bool packRow(const uint16_t* values, uint32_t count, uint8_t depth,
             uint8_t* out, size_t outSize) {
    if (depth == 0 || depth > 16) return false;
    if (outSize != ceilDiv(uint64_t(count) * depth, 8)) return false;
    memset(out, 0, outSize);
    uint32_t acc = 0;
    int used = 0;
    uint32_t limit = 1u << depth;
    for (uint32_t i = 0; i < count; ++i) {
        if (values[i] >= limit) return false;
        acc = (acc << depth) | values[i];
        used += depth;
        while (used >= 8) {
            used -= 8;
            *out++ = uint8_t(acc >> used);
            acc &= (1u << used) - 1;
        }
    }
    if (used) *out = uint8_t(acc << (8 - used)); // MSB-first zero padding
    return true;
}

bool unpackRow(const uint8_t* in, size_t inSize, uint32_t count, uint8_t depth,
               uint16_t* out) {
    if (depth == 0 || depth > 16) return false;
    if (inSize != ceilDiv(uint64_t(count) * depth, 8)) return false;
    uint32_t acc = 0;
    int have = 0;
    size_t pos = 0;
    for (uint32_t i = 0; i < count; ++i) {
        while (have < depth) {
            if (pos >= inSize) return false;
            acc = (acc << 8) | in[pos++];
            have += 8;
        }
        have -= depth;
        out[i] = uint16_t((acc >> have) & ((1u << depth) - 1));
        acc &= (1u << have) - 1;
    }
    return true;
}

static inline uint8_t paeth(uint8_t a, uint8_t b, uint8_t c) {
    int p = int(a) + int(b) - int(c);
    int pa = p - int(a); if (pa < 0) pa = -pa;
    int pb = p - int(b); if (pb < 0) pb = -pb;
    int pc = p - int(c); if (pc < 0) pc = -pc;
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

bool applyFilters(const Vec<uint8_t>& raw, uint32_t rowBytes, uint32_t height,
                  uint8_t method, Vec<uint8_t>& out) {
#if !VADG_ENABLE_FILTERS
    if (method != 0) return false;
#endif
    if (method > 4) return false;
    if (rowBytes == 0 || height == 0) return false;
    if (checkedMul(rowBytes, height) != raw.size()) return false;
    if (method == 0) { out = raw; return true; }
    out.assign(raw.size(), 0);
    for (uint32_t y = 0; y < height; ++y) {
        const uint8_t* src = raw.data() + uint64_t(y) * rowBytes;
        uint8_t* dst = out.data() + uint64_t(y) * rowBytes;
        const uint8_t* prevRaw = y ? raw.data() + uint64_t(y - 1) * rowBytes : nullptr;
        for (uint32_t x = 0; x < rowBytes; ++x) {
            // PNG semantics: predictors use the left/above ORIGINAL bytes.
            // The inverse filter uses the already reconstructed bytes instead.
            uint8_t a = x ? src[x - 1] : 0;
            uint8_t b = prevRaw ? prevRaw[x] : 0;
            uint8_t c = (prevRaw && x) ? prevRaw[x - 1] : 0;
            uint8_t pred = 0;
            switch (method) {
                case 0: pred = 0; break;
                case 1: pred = a; break;
                case 2: pred = b; break;
                case 3: pred = uint8_t((uint16_t(a) + b) >> 1); break;
                case 4: pred = paeth(a, b, c); break;
                default: return false;
            }
            dst[x] = uint8_t(src[x] - pred);
        }
    }
    return true;
}

bool reverseFilters(const Vec<uint8_t>& filtered, uint32_t rowBytes, uint32_t height,
                    uint8_t method, Vec<uint8_t>& out) {
#if !VADG_ENABLE_FILTERS
    if (method != 0) return false;
#endif
    if (method > 4) return false;
    if (rowBytes == 0 || height == 0) return false;
    if (checkedMul(rowBytes, height) != filtered.size()) return false;
    if (method == 0) { out = filtered; return true; }
    out.assign(filtered.size(), 0);
    for (uint32_t y = 0; y < height; ++y) {
        const uint8_t* src = filtered.data() + uint64_t(y) * rowBytes;
        uint8_t* dst = out.data() + uint64_t(y) * rowBytes;
        const uint8_t* prev = y ? out.data() + uint64_t(y - 1) * rowBytes : nullptr;
        for (uint32_t x = 0; x < rowBytes; ++x) {
            uint8_t a = x ? dst[x - 1] : 0;
            uint8_t b = prev ? prev[x] : 0;
            uint8_t c = (prev && x) ? prev[x - 1] : 0;
            uint8_t pred = 0;
            switch (method) {
                case 0: pred = 0; break;
                case 1: pred = a; break;
                case 2: pred = b; break;
                case 3: pred = uint8_t((uint16_t(a) + b) >> 1); break;
                case 4: pred = paeth(a, b, c); break;
                default: return false;
            }
            dst[x] = uint8_t(src[x] + pred);
        }
    }
    return true;
}

void putVarint(Vec<uint8_t>& out, uint64_t v) {
    while (v >= 0x80) {
        out.push_back(uint8_t((v & 0x7F) | 0x80));
        v >>= 7;
    }
    out.push_back(uint8_t(v));
}

bool getVarint(ByteReader& r, uint64_t& v) {
    v = 0;
    for (int shift = 0; shift < 70; shift += 7) {
        uint8_t b;
        if (!r.u8(b)) return false;
        if (shift == 63 && (b & 0x7E)) return false;
        v |= uint64_t(b & 0x7F) << shift;
        if (!(b & 0x80)) return true;
    }
    return false;
}

} // namespace vadg
