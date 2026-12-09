#ifndef VADG_COMMON_H
#define VADG_COMMON_H

#include "../include/vadg_codec.h"
#include "vadg_port.h"

#include <stdint.h>
#include <stdio.h>
#include <string.h>


namespace vadg {

/* STL-free container aliases: eliminate libc++ from the codec DLL. */
template <class T> using Vec = port::Vec<T>;
using Str = port::Str;

/* ---------- helpers ---------- */

uint32_t crc32(const uint8_t* data, size_t size);
uint32_t crc32(const Vec<uint8_t>& data);

inline uint16_t readBe16(const uint8_t* p) {
    return uint16_t(uint32_t(p[0]) << 8 | p[1]);
}
inline uint32_t readBe32(const uint8_t* p) {
    return uint32_t(p[0]) << 24 | uint32_t(p[1]) << 16 | uint32_t(p[2]) << 8 | p[3];
}
inline uint64_t readBe64(const uint8_t* p) {
    return uint64_t(readBe32(p)) << 32 | readBe32(p + 4);
}
inline uint64_t ceilDiv(uint64_t a, uint64_t b) { return (a + b - 1) / b; }
inline uint64_t checkedMul(uint64_t a, uint64_t b) {
    if (a != 0 && b > UINT64_MAX / a) return 0;
    return a * b;
}

void setStatus(VadgStatusInfo* st, int code, const char* fmt, ...);
bool fail(VadgStatusInfo* st, int code, const char* fmt, ...);
/* Same as fail(), but returns the status code for int-returning API functions. */
int failApi(VadgStatusInfo* st, int code, const char* fmt, ...);

/* ---------- byte sinks / sources ---------- */

class ByteWriter {
public:
    Vec<uint8_t> bytes;
    void u8(uint8_t v) { bytes.push_back(v); }
    void u16(uint16_t v) { u8(uint8_t(v >> 8)); u8(uint8_t(v)); }
    void u32(uint32_t v) {
        u8(uint8_t(v >> 24)); u8(uint8_t(v >> 16));
        u8(uint8_t(v >> 8)); u8(uint8_t(v));
    }
    void u64(uint64_t v) {
        u32(uint32_t(v >> 32)); u32(uint32_t(v));
    }
    void raw(const uint8_t* p, size_t n) {
        if (n) bytes.insert(bytes.end(), p, p + n);
    }
    void raw(const Vec<uint8_t>& v) { raw(v.data(), v.size()); }
};

class ByteReader {
public:
    const uint8_t* p;
    size_t n;
    size_t pos;

    ByteReader() : p(nullptr), n(0), pos(0) {}
    ByteReader(const uint8_t* data, size_t size) : p(data), n(size), pos(0) {}
    explicit ByteReader(const Vec<uint8_t>& v) : p(v.data()), n(v.size()), pos(0) {}

    bool left(size_t k) const { return pos <= n && k <= n - pos; }
    bool u8(uint8_t& out) {
        if (!left(1)) return false;
        out = p[pos++];
        return true;
    }
    bool u16(uint16_t& out) {
        if (!left(2)) return false;
        out = uint16_t(uint32_t(p[pos]) << 8 | uint32_t(p[pos + 1]));
        pos += 2;
        return true;
    }
    bool u32(uint32_t& out) {
        if (!left(4)) return false;
        out = uint32_t(p[pos]) << 24 | uint32_t(p[pos + 1]) << 16 |
              uint32_t(p[pos + 2]) << 8 | uint32_t(p[pos + 3]);
        pos += 4;
        return true;
    }
    bool u64(uint64_t& out) {
        uint32_t hi, lo;
        if (!u32(hi) || !u32(lo)) return false;
        out = uint64_t(hi) << 32 | lo;
        return true;
    }
    bool raw(uint8_t* dst, size_t k) {
        if (!left(k)) return false;
        if (k) memcpy(dst, p + pos, k);
        pos += k;
        return true;
    }
    bool skip(size_t k) { if (!left(k)) return false; pos += k; return true; }
};

/* ---------- MSB-first bit stream ---------- */

class BitWriter {
public:
    Vec<uint8_t> out;
    uint32_t acc = 0;
    int bits = 0;

    void put(uint32_t value, int count) {
        for (int i = count - 1; i >= 0; --i) {
            acc = (acc << 1) | ((value >> i) & 1u);
            if (++bits == 8) {
                out.push_back(uint8_t(acc));
                acc = 0;
                bits = 0;
            }
        }
    }
    void align() {
        if (bits) {
            acc <<= (8 - bits);
            out.push_back(uint8_t(acc));
            acc = 0;
            bits = 0;
        }
    }
};

class BitReader {
public:
    const uint8_t* p;
    size_t n;
    size_t pos = 0;
    uint32_t acc = 0;
    int bits = 0;

    BitReader() : p(nullptr), n(0) {}
    BitReader(const uint8_t* data, size_t size) : p(data), n(size) {}
    explicit BitReader(const Vec<uint8_t>& v) : p(v.data()), n(v.size()) {}

    bool get(int count, uint32_t& value) {
        value = 0;
        for (int i = 0; i < count; ++i) {
            if (bits == 0) {
                if (pos >= n) return false;
                acc = p[pos++];
                bits = 8;
            }
            value = (value << 1) | ((acc >> 7) & 1u);
            acc <<= 1;
            --bits;
        }
        return true;
    }
};

/* ---------- index/sample packing (3.1, 3.4) ---------- */

bool packRow(const uint16_t* values, uint32_t count, uint8_t depth, uint8_t* out, size_t outSize);
bool unpackRow(const uint8_t* in, size_t inSize, uint32_t count, uint8_t depth, uint16_t* out);

/* ---------- scanline filters (3.2) ---------- */

bool applyFilters(const Vec<uint8_t>& raw, uint32_t rowBytes, uint32_t height,
                  uint8_t method, Vec<uint8_t>& out);
bool reverseFilters(const Vec<uint8_t>& filtered, uint32_t rowBytes, uint32_t height,
                    uint8_t method, Vec<uint8_t>& out);

/* ---------- little endian LEB128 (8.4) ---------- */

void putVarint(Vec<uint8_t>& out, uint64_t v);
bool getVarint(ByteReader& r, uint64_t& v);

} // namespace vadg

#endif /* VADG_COMMON_H */
