#include "vadg_algorithms.h"

/* STL-free: vadg_port.h already provides <stdlib.h>/<string.h>/<stdint.h>/<stddef.h>.
 * <algorithm>/<queue>/<map>/<utility> are intentionally gone (-nostdlib++). */


namespace vadg {

/* Vec's count constructor zero-fills raw storage, so BinaryModel's in-class
 * defaults (n0 = n1 = 1) are lost. Restore them after construction. */
static void initModels(Vec<BinaryModel>& models) {
    for (size_t i = 0; i < models.size(); ++i) { models[i].n0 = 1; models[i].n1 = 1; }
}

/* Build a height x width matrix of rows. Vec::resize zero-fills the outer
 * slots, making each inner Vec valid before it is grown. */
static Vec<Vec<uint16_t>> makeRows(uint32_t height, uint32_t width) {
    Vec<Vec<uint16_t>> rows;
    rows.resize(height);
    for (uint32_t y = 0; y < height; ++y) rows[y].resize(width);
    return rows;
}

/* ========================================================================== */
/* 0x08 ALPHA_PLANE_CTX: bit-plane + adaptive range coding                     */
/* ========================================================================== */

namespace alpha_plane {

static int contextId(uint8_t radius, uint32_t plane, uint32_t higher2,
                     uint32_t leftBit, uint32_t topBit, uint32_t diagLeft, uint32_t diagRight) {
    if (radius == 0)
        return int(plane * 32 + higher2 * 4 + (leftBit | (topBit << 1)));
    return int(plane * 32 + higher2 * 4 + (leftBit | (topBit << 1) |
                                           (diagLeft << 2) | (diagRight << 3)));
}

static bool encode(const Vec<uint8_t>& in, const Vec<uint8_t>& params,
                   const AlgorithmContext& ctx, Vec<uint8_t>& out, Str& err) {
    if (ctx.colorModel != VADG_MODEL_INDEXED ||
        ctx.depth == 0 || ctx.depth > 16) {
        err = "ALPHA_PLANE_CTX: valid only for INDEXED alpha or color layers";
        return false;
    }
    uint8_t radius = params.size() >= 1 ? params[0] : 1;
    if (radius > 1) { err = "ALPHA_PLANE_CTX: invalid context_radius"; return false; }
    uint32_t rowBytes = uint32_t(ceilDiv(uint64_t(ctx.width) * ctx.depth, 8));
    if (uint64_t(rowBytes) * ctx.height != in.size()) { err = "ALPHA_PLANE_CTX: input size mismatch"; return false; }
    Vec<Vec<uint16_t>> rows = makeRows(ctx.height, ctx.width);
    for (uint32_t y = 0; y < ctx.height; ++y) {
        if (!unpackRow(in.data() + uint64_t(y) * rowBytes, rowBytes, ctx.width, ctx.depth, rows[y].data())) {
            err = "ALPHA_PLANE_CTX: unpack failed";
            return false;
        }
    }
    Vec<BinaryModel> models(size_t(ctx.depth) * 32); initModels(models);
    RangeEncoder enc;
    for (uint32_t p = 0; p < ctx.depth; ++p) {
        int shift = int(ctx.depth - 1 - p);
        for (uint32_t y = 0; y < ctx.height; ++y) {
            for (uint32_t x = 0; x < ctx.width; ++x) {
                uint16_t v = rows[y][x];
                uint32_t higher2 = p == 0 ? 0 : ((v >> (ctx.depth - p)) & 3);
                uint32_t leftBit = x ? (rows[y][x - 1] >> shift) & 1 : 0;
                uint32_t topBit = y ? (rows[y - 1][x] >> shift) & 1 : 0;
                uint32_t dl = (y && x) ? (rows[y - 1][x - 1] >> shift) & 1 : 0;
                uint32_t dr = (y && x + 1 < ctx.width) ? (rows[y - 1][x + 1] >> shift) & 1 : 0;
                int m = contextId(radius, p, higher2, leftBit, topBit, dl, dr);
                if (m >= int(models.size())) { err = "ALPHA_PLANE_CTX: context overflow"; return false; }
                enc.encode(models[size_t(m)], (v >> shift) & 1);
            }
        }
    }
    enc.finish();
    out = enc.out;
    return true;
}

static bool decode(const Vec<uint8_t>& in, const Vec<uint8_t>& params,
                   const AlgorithmContext& ctx, size_t expectedSize,
                   Vec<uint8_t>& out, Str& err) {
    if (ctx.colorModel != VADG_MODEL_INDEXED ||
        ctx.depth == 0 || ctx.depth > 16) {
        err = "ALPHA_PLANE_CTX: valid only for INDEXED alpha or color layers";
        return false;
    }
    uint8_t radius = params.size() >= 1 ? params[0] : 1;
    if (radius > 1) { err = "ALPHA_PLANE_CTX: invalid context_radius"; return false; }
    uint32_t rowBytes = uint32_t(ceilDiv(uint64_t(ctx.width) * ctx.depth, 8));
    if (in.size() < 4 || uint64_t(rowBytes) * ctx.height != expectedSize) {
        err = "ALPHA_PLANE_CTX: invalid input or expected size";
        return false;
    }
    Vec<Vec<uint16_t>> rows = makeRows(ctx.height, ctx.width);
    Vec<BinaryModel> models(size_t(ctx.depth) * 32); initModels(models);
    RangeDecoder dec(in.data(), in.size());
    for (uint32_t p = 0; p < ctx.depth; ++p) {
        int shift = int(ctx.depth - 1 - p);
        for (uint32_t y = 0; y < ctx.height; ++y) {
            for (uint32_t x = 0; x < ctx.width; ++x) {
                uint16_t v = rows[y][x];
                uint32_t higher2 = p == 0 ? 0 : ((v >> (ctx.depth - p)) & 3);
                uint32_t leftBit = x ? (rows[y][x - 1] >> shift) & 1 : 0;
                uint32_t topBit = y ? (rows[y - 1][x] >> shift) & 1 : 0;
                uint32_t dl = (y && x) ? (rows[y - 1][x - 1] >> shift) & 1 : 0;
                uint32_t dr = (y && x + 1 < ctx.width) ? (rows[y - 1][x + 1] >> shift) & 1 : 0;
                int m = contextId(radius, p, higher2, leftBit, topBit, dl, dr);
                if (m >= int(models.size())) { err = "ALPHA_PLANE_CTX: context overflow"; return false; }
                uint32_t bit = 0;
                if (!dec.decodeBit(models[size_t(m)], bit)) {
                    err = "ALPHA_PLANE_CTX: truncated bit stream";
                    return false;
                }
                rows[y][x] |= uint16_t(bit << shift);
            }
        }
    }
    out.clear();
    out.reserve(expectedSize);
    Vec<uint8_t> tmp(rowBytes);
    for (uint32_t y = 0; y < ctx.height; ++y) {
        if (!packRow(rows[y].data(), ctx.width, ctx.depth, tmp.data(), rowBytes)) {
            err = "ALPHA_PLANE_CTX: pack failed";
            return false;
        }
        out.insert(out.end(), tmp.begin(), tmp.end());
    }
    return true;
}

} // namespace alpha_plane


/* ========================================================================== */
/* Registry and scheme expansion                                               */
/* ========================================================================== */

static const AlgorithmEntry kAlgorithms[] = {
    /* 0x03 retired (former ANS) - must not be reused */
    /* 0x05 retired (former CTX_ARITH) - must not be reused */
    {0x08, "ALPHA_PLANE_CTX",   alpha_plane::encode,  alpha_plane::decode},
};

const AlgorithmEntry* findAlgorithm(uint8_t id) {
    for (const AlgorithmEntry& e : kAlgorithms)
        if (e.id == id) return &e;
    return nullptr;
}

const char* algorithmName(uint8_t id) {
    const AlgorithmEntry* e = findAlgorithm(id);
    return e ? e->name : "UNKNOWN";
}

bool algorithmIsLossy(uint8_t) { return false; } // no lossy algorithm remains; quantization is an encoding option

const char* schemeName(uint8_t id) {
    switch (id) {
        case 0x00: return "S0/NONE";
        /* 0x03 retired (former S3/RLE_ANS) - must not be reused */
        /* 0x04 retired (former S4/CTX_ARITH) - must not be reused */
        case 0x08: return "S8/ALPHA_PLANE_CTX";
        case 0xFF: return "CUSTOM";
        default: return "RESERVED";
    }
}

bool expandScheme(uint8_t schemeId, uint8_t colorModel, uint8_t layer,
                  uint8_t depth, Vec<uint8_t>& ids, Str& err, bool jointPalette) {
    ids.clear();
    const bool indexed = colorModel == VADG_MODEL_INDEXED;
    (void)layer;
    (void)jointPalette;
    switch (schemeId) {
        case 0x00: break;
        /* 0x03 retired (former S3) - must not be reused */
        /* 0x04 retired (former S4/CTX_ARITH) - must not be reused */
        case 0x08:
            if (!indexed) { err = "S8 is INDEXED only"; return false; }
            if (depth == 0) { err = "S8 requires depth > 0"; return false; }
            ids.push_back(0x08);
            break;
        case 0xFF: err = "CUSTOM stages come from the layer descriptor"; return false;
        default: err = "unsupported scheme id"; return false;
    }
    return true;
}

bool schemeIsLossy(uint8_t schemeId, const Vec<uint8_t>& stageIds) {
    for (uint8_t id : stageIds) if (algorithmIsLossy(id)) return true;
    return false;
}

bool makeDefaultParams(uint8_t algorithmId, const AlgorithmContext& ctx,
                       Vec<uint8_t>& params, Str& err) {
    params.clear();
    switch (algorithmId) {
        /* 0x03 retired (former ANS) - must not be reused */
        /* 0x05 retired (former CTX_ARITH) - must not be reused */
        case 0x08: { static const uint8_t v[] = {1, 0, 0, 0}; params.assign(v, v + 4); } break;  // ALPHA_PLANE_CTX
        default: err = "unknown algorithm"; return false;
    }
    return true;
}

} // namespace vadg
