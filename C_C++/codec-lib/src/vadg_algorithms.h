#ifndef VADG_ALGORITHMS_H
#define VADG_ALGORITHMS_H

#include "vadg_common.h"

namespace vadg {

/* Extra information a stage may need beyond its input bytes. */
struct AlgorithmContext {
    uint32_t width = 0;
    uint32_t height = 0;
    uint8_t colorModel = VADG_MODEL_INDEXED;
    uint8_t layer = 0;          /* 0 = color, 1 = alpha */
    uint8_t depth = 0;          /* index depth (INDEXED) or sample depth (DIRECT) */
    uint8_t colorFormat = 0;
    uint8_t alphaFormat = 0;
    uint32_t rowBytes = 0;      /* packed bytes per scanline of this layer */
    bool jointPalette = false;  /* flags.bit5: S8 may also code a joint color layer */
};

typedef bool (*StageEncodeFunc)(const Vec<uint8_t>& input,
                                const Vec<uint8_t>& params,
                                const AlgorithmContext& ctx,
                                Vec<uint8_t>& output,
                                Str& err);
typedef bool (*StageDecodeFunc)(const Vec<uint8_t>& input,
                                const Vec<uint8_t>& params,
                                const AlgorithmContext& ctx,
                                size_t expectedSize,
                                Vec<uint8_t>& output,
                                Str& err);

struct AlgorithmEntry {
    uint8_t id;
    const char* name;
    StageEncodeFunc encode;
    StageDecodeFunc decode;
};

/* Registry: direct dispatch by algorithm_id stored in each Stage. */
const AlgorithmEntry* findAlgorithm(uint8_t id);
const char* algorithmName(uint8_t id);

/* Scheme expansion: scheme id -> stage id list (8.1). */
bool expandScheme(uint8_t schemeId, uint8_t colorModel, uint8_t layer,
                  uint8_t depth, Vec<uint8_t>& stageIds, Str& err,
                  bool jointPalette = false);
const char* schemeName(uint8_t schemeId);
bool schemeIsLossy(uint8_t schemeId, const Vec<uint8_t>& stageIds);
bool algorithmIsLossy(uint8_t id);

/* Default params for a registered algorithm in the given context. */
bool makeDefaultParams(uint8_t algorithmId, const AlgorithmContext& ctx,
                       Vec<uint8_t>& params, Str& err);

/* Shared adaptive binary range coder (used by ALPHA_PLANE_CTX). */
class BinaryModel {
public:
    uint32_t n0 = 1, n1 = 1;
    uint32_t prob0() const {
        uint64_t total = n0 + n1;
        uint64_t p = (n0 * 65536ull) / total;
        if (p < 1) p = 1;
        if (p > 65535) p = 65535;
        return uint32_t(p);
    }
    void update(uint32_t bit) {
        if (bit) ++n1; else ++n0;
        if (n0 + n1 > 65536) {
            n0 = (n0 >> 1) | 1;
            n1 = (n1 >> 1) | 1;
        }
    }
};

/* Classic binary arithmetic coder with E1/E2/E3 renormalization. */
class RangeEncoder {
public:
    Vec<uint8_t> out;
    uint32_t low = 0, high = 0xFFFFFFFFu, pending = 0;
    int bitCount = 0;

    void putRawBit(uint32_t bit) {
        if ((bitCount & 7) == 0) out.push_back(0);
        out[out.size() - 1] |= uint8_t(bit << (7 - (bitCount & 7)));
        ++bitCount;
    }
    void emitBit(uint32_t bit) {
        putRawBit(bit);
        while (pending) { putRawBit(bit ^ 1u); --pending; }
    }
    void encode(BinaryModel& model, uint32_t bit) {
        uint64_t range = uint64_t(high) - low + 1;
        uint32_t p0 = model.prob0();
        uint32_t split = uint32_t((range * p0) >> 16);
        if (bit == 0) high = uint32_t(low + split - 1);
        else low = uint32_t(low + split);
        for (;;) {
            if (high < 0x80000000u) emitBit(0);
            else if (low >= 0x80000000u) { emitBit(1); low -= 0x80000000u; high -= 0x80000000u; }
            else if (low >= 0x40000000u && high < 0xC0000000u) {
                ++pending;
                low -= 0x40000000u;
                high -= 0x40000000u;
            } else break;
            low = low << 1;
            high = (high << 1) | 1u;
        }
        model.update(bit);
    }
    void finish() {
        // Force E1 or E2 so that all pending E3 bits are emitted.
        emitBit(low < 0x40000000u ? 0u : 1u);
        emitBit(1);
        // Extra zero bits absorb the decoder's trailing renormalizations.
        for (int i = 0; i < 64; ++i) putRawBit(0);
        while (out.size() < 4) out.push_back(0);
    }
};

class RangeDecoder {
public:
    const uint8_t* data = nullptr;
    size_t size = 0;
    size_t bitPos = 0;
    uint32_t code = 0, low = 0, high = 0xFFFFFFFFu;

    RangeDecoder() {}
    RangeDecoder(const uint8_t* p, size_t n) { init(p, n); }

    void init(const uint8_t* p, size_t n) {
        data = p; size = n;
        code = 0;
        for (int i = 0; i < 4; ++i) {
            uint32_t b = (i < int(n)) ? data[i] : 0;
            code = (code << 8) | b;
        }
        bitPos = 32; // first four bytes have been consumed into the code register
    }
    uint32_t nextByte() {
        if (bitPos / 8 >= size) return 0;
        return data[bitPos / 8];
    }
    uint32_t nextBit() {
        uint32_t b = (nextByte() >> (7 - (bitPos & 7))) & 1u;
        ++bitPos;
        return b;
    }
    bool decodeBit(BinaryModel& model, uint32_t& bit) {
        uint64_t range = uint64_t(high) - low + 1;
        uint32_t p0 = model.prob0();
        uint32_t split = uint32_t((range * p0) >> 16);
        uint64_t boundary = uint64_t(low) + split;
        if (uint64_t(code) < boundary) {
            bit = 0;
            high = uint32_t(boundary - 1);
        } else {
            bit = 1;
            low = uint32_t(boundary);
        }
        for (;;) {
            if (high < 0x80000000u) {
                // nothing
            } else if (low >= 0x80000000u) {
                code -= 0x80000000u;
                low -= 0x80000000u;
                high -= 0x80000000u;
            } else if (low >= 0x40000000u && high < 0xC0000000u) {
                code -= 0x40000000u;
                low -= 0x40000000u;
                high -= 0x40000000u;
            } else break;
            low = low << 1;
            high = (high << 1) | 1u;
            code = (code << 1) | nextBit();
        }
        model.update(bit);
        return true;
    }
};

} // namespace vadg

#endif /* VADG_ALGORITHMS_H */
