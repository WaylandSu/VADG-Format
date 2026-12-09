#include "../include/vadg_codec.h"

#include <cmath>
#include <cstdio>
#include <cstring>
#include <string>
#include <vector>

namespace {

int gFailures = 0;
int gChecks = 0;

void check(bool ok, const std::string& name, const std::string& detail = "") {
    ++gChecks;
    if (!ok) {
        ++gFailures;
        std::printf("[FAIL] %s %s\n", name.c_str(), detail.c_str());
    }
}

uint16_t scaleDown(uint32_t v, uint8_t depth) {
    uint32_t max = (1u << depth) - 1;
    return uint16_t((v * max + 127) / 255);
}

uint8_t scaleUp(uint32_t v, uint8_t depth) {
    uint32_t max = (1u << depth) - 1;
    return uint8_t((v * 255 + max / 2) / max);
}

std::vector<uint8_t> makeImage(uint32_t w, uint32_t h, int pattern) {
    static const uint8_t palette[][3] = {
        {255, 0, 0}, {0, 255, 0}, {0, 0, 255}, {255, 255, 255},
        {0, 0, 0}, {255, 255, 0}, {255, 0, 255}, {0, 255, 255},
        {128, 64, 32}, {32, 64, 128}, {200, 100, 50}, {10, 20, 30},
        {90, 180, 70}, {70, 90, 180}, {180, 70, 90}, {240, 240, 120}
    };
    std::vector<uint8_t> rgba(size_t(w) * h * 4);
    for (uint32_t y = 0; y < h; ++y) {
        for (uint32_t x = 0; x < w; ++x) {
            uint8_t* p = rgba.data() + (size_t(y) * w + x) * 4;
            if (pattern == 0) { // limited palette, near-binary alpha with edge pixels
                const uint8_t* c = palette[(x * 3 + y * 5) % 16];
                p[0] = c[0]; p[1] = c[1]; p[2] = c[2];
                p[3] = ((x + y * 2) % 7 == 0) ? 64 : (((x + y) % 5 == 0) ? 128 : 255);
            } else if (pattern == 1) { // smooth gradients
                p[0] = uint8_t(x * 255 / (w - 1));
                p[1] = uint8_t(y * 255 / (h - 1));
                p[2] = uint8_t((x + y) * 255 / (w + h - 2));
                p[3] = uint8_t((x * 13 + y * 7) % 256);
            } else { // repeated runs
                p[0] = uint8_t(((x / 4) * 37) % 256);
                p[1] = uint8_t(((y / 3) * 53) % 256);
                p[2] = uint8_t(((x / 4 + y / 3) * 19) % 256);
                p[3] = (x % 6 < 3) ? 0 : 255;
            }
        }
    }
    return rgba;
}

std::vector<uint8_t> expectedImage(const VadgEncodeParams& p) {
    std::vector<uint8_t> out(size_t(p.width) * p.height * 4);
    for (uint32_t i = 0; i < p.width * p.height; ++i) {
        const uint8_t* src = p.rgba + size_t(i) * 4;
        uint8_t* dst = out.data() + size_t(i) * 4;
        if (p.colorModel == VADG_MODEL_DIRECT) {
            dst[0] = scaleUp(scaleDown(src[0], p.colorDepth), p.colorDepth);
            dst[1] = scaleUp(scaleDown(src[1], p.colorDepth), p.colorDepth);
            dst[2] = scaleUp(scaleDown(src[2], p.colorDepth), p.colorDepth);
        } else {
            dst[0] = src[0]; dst[1] = src[1]; dst[2] = src[2];
        }
        if (p.alphaDepth == 0) {
            dst[3] = p.colorModel == VADG_MODEL_INDEXED && p.colorFormat == VADG_CF_RGBA8 ? src[3] : 255;
        } else if (p.colorModel == VADG_MODEL_DIRECT) {
            dst[3] = scaleUp(scaleDown(src[3], p.alphaDepth), p.alphaDepth);
        } else {
            uint32_t max = (1u << p.alphaDepth) - 1;
            uint16_t idx = uint16_t((src[3] * max + 127) / 255);
            dst[3] = scaleUp(idx, p.alphaDepth);
        }
    }
    return out;
}

void roundtrip(const std::string& name, VadgEncodeParams p, bool checkPixels = true,
               bool expectFailure = false) {
    VadgBuffer file{};
    VadgStatusInfo status{};
    int rc = encodeVadg(&p, &file, &status);
    if (expectFailure) {
        check(rc != VADG_OK, name + " (expected encode rejection)", status.message);
        return;
    }
    if (rc != VADG_OK) {
        check(false, name, std::string("encode: ") + status.message);
        return;
    }
    VadgImage image{};
    rc = decodeVadg(file.data, file.size, &image, &status);
    if (rc != VADG_OK) {
        check(false, name, std::string("decode: ") + status.message);
        vadgBufferFree(&file);
        return;
    }
    bool ok = image.width == p.width && image.height == p.height &&
              image.rgbaSize == size_t(p.width) * p.height * 4;
    std::string detail;
    if (!ok) {
        char buf[160];
        std::snprintf(buf, sizeof(buf), "header: got %ux%u size=%zu expected %ux%u size=%zu",
                      image.width, image.height, image.rgbaSize,
                      p.width, p.height, size_t(p.width) * p.height * 4);
        detail = buf;
    }
    if (ok && checkPixels) {
        std::vector<uint8_t> expected = expectedImage(p);
        size_t diff = 0, first = 0;
        bool haveFirst = false;
        for (size_t i = 0; i < expected.size(); ++i)
            if (expected[i] != image.rgba[i]) { ++diff; if (!haveFirst) { first = i; haveFirst = true; } }
        ok = diff == 0;
        if (diff) {
            char buf[256];
            std::snprintf(buf, sizeof(buf),
                          "pixel mismatches=%zu/%zu first@%zu(x=%zu,y=%zu) exp=[%d,%d,%d,%d] got=[%d,%d,%d,%d]",
                          diff, expected.size(), first, (first / 4) % p.width, (first / 4) / p.width,
                          expected[first], expected[first + 1 <= expected.size() - 1 ? first + 1 : first],
                          expected[first + 2 <= expected.size() - 1 ? first + 2 : first],
                          expected[first + 3 <= expected.size() - 1 ? first + 3 : first],
                          image.rgba[first], image.rgba[first + 1 <= image.rgbaSize - 1 ? first + 1 : first],
                          image.rgba[first + 2 <= image.rgbaSize - 1 ? first + 2 : first],
                          image.rgba[first + 3 <= image.rgbaSize - 1 ? first + 3 : first]);
            detail = buf;
        }
    }
    check(ok, name, detail);
    vadgImageFree(&image);
    vadgBufferFree(&file);
}


int layerFilter(const VadgBuffer& file, uint8_t chunkId)
{
    size_t pos = (size_t(file.data[11]) << 8) | file.data[12];
    while (pos + 9 <= file.size) {
        const uint32_t len = (uint32_t(file.data[pos]) << 24) |
                             (uint32_t(file.data[pos + 1]) << 16) |
                             (uint32_t(file.data[pos + 2]) << 8) |
                             uint32_t(file.data[pos + 3]);
        if (pos + 9 + len > file.size) return -1;
        if (file.data[pos + 4] == chunkId) {
            // v1.1 compact layer: u32 raw_size then filter_method (offset 9);
            // v1.0: u64 raw_size + u16 ratio then filter_method (offset 15).
            return file.data[pos + 9 + (file.data[10] == 0 ? 6 : 0)];
        }
        pos += 9 + size_t(len);
    }
    return -1;
}

void filterRuleTests()
{
    const uint32_t W = 19, H = 13;
    std::vector<uint8_t> rgba = makeImage(W, H, 1);
    for (uint8_t scheme : {uint8_t(VADG_SCHEME_S0_NONE)}) {
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = rgba.data(); p.rgbaSize = rgba.size();
        p.colorModel = VADG_MODEL_DIRECT;
        p.colorDepth = 8; p.alphaDepth = 8;
        p.colorFormat = 0; p.alphaFormat = 0; p.premultipliedHint = 0;
        p.colorScheme = scheme; p.alphaScheme = scheme;
        p.colorFilter = 4; p.alphaFilter = 4; // ignored
        VadgBuffer file{}; VadgStatusInfo status{};
        int rc = encodeVadg(&p, &file, &status);
        check(rc == VADG_OK, "encode filter-rule sample", status.message);
        if (rc == VADG_OK) {
            for (uint8_t id : {uint8_t(0x01), uint8_t(0x03)})
                check(layerFilter(file, id) == 0, "compact layer filter is None");
        }
        vadgBufferFree(&file);
    }
}

void errorTests() {
    VadgEncodeParams p;
    vadgEncodeParamsInit(&p);
    p.width = 8; p.height = 8;
    std::vector<uint8_t> rgba = makeImage(8, 8, 1);
    p.rgba = rgba.data(); p.rgbaSize = rgba.size();
    p.colorModel = VADG_MODEL_DIRECT;
    p.colorFormat = 0; p.alphaFormat = 0; p.premultipliedHint = 0;
    p.colorDepth = 8; p.alphaDepth = 8;
    p.colorScheme = VADG_SCHEME_S0_NONE;
    p.alphaScheme = VADG_SCHEME_S0_NONE;
    VadgBuffer file{};
    VadgStatusInfo status{};
    check(encodeVadg(&p, &file, &status) == VADG_OK, "error tests: baseline encode", status.message);

    { // bad signature
        std::vector<uint8_t> bad(file.data, file.data + file.size);
        bad[0] ^= 0xFF;
        VadgImage image{};
        check(decodeVadg(bad.data(), bad.size(), &image, &status) != VADG_OK &&
              status.code == VADG_ERR_MALFORMED, "reject bad signature");
    }
    { // bad header CRC
        std::vector<uint8_t> bad(file.data, file.data + file.size);
        bad[20] ^= 1;
        VadgImage image{};
        check(decodeVadg(bad.data(), bad.size(), &image, &status) != VADG_OK, "reject bad header CRC");
    }
    { // truncated file
        VadgImage image{};
        check(decodeVadg(file.data, file.size / 2, &image, &status) != VADG_OK, "reject truncated file");
    }
    { // invalid color model
        std::vector<uint8_t> bad(file.data, file.data + file.size);
        bad[30] = 3;
        uint32_t crc = 0xFFFFFFFFu;
        for (size_t i = 0; i < 32; ++i) {
            crc ^= bad[i];
            for (int k = 0; k < 8; ++k)
                crc = (crc & 1) ? (0xEDB88320u ^ (crc >> 1)) : (crc >> 1);
        }
        crc ^= 0xFFFFFFFFu;
        for (int i = 0; i < 4; ++i) bad[32 + i] = uint8_t(crc >> (24 - i * 8));
        VadgImage image{};
        check(decodeVadg(bad.data(), bad.size(), &image, &status) != VADG_OK, "reject invalid color_model");
    }
    { // retired scheme 0x0A (former S10/zstd) is rejected on both models
        VadgEncodeParams bad = p;
        bad.colorScheme = 0x0A;
        roundtrip("reject retired scheme 0x0A", bad, false, true);
    }
    { // deprecated filter field is ignored; filter_method is scheme-driven
        VadgEncodeParams bad = p;
        bad.colorFilter = 5;
        bad.alphaFilter = 5;
        roundtrip("ignored deprecated filter", bad);
    }
    vadgBufferFree(&file);
}

void nonPowerPaletteTests()
{
    const uint32_t W = 8, H = 8;
    std::vector<uint8_t> rgba(size_t(W) * H * 4);
    const uint8_t colors[5][3] = {
        {255, 0, 0}, {0, 255, 0}, {0, 0, 255}, {255, 255, 0}, {255, 0, 255}
    };
    const uint8_t alpha[5] = {0, 64, 128, 192, 255};
    for (uint32_t i = 0; i < W * H; ++i) {
        const uint8_t* c = colors[i % 5];
        rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2];
        rgba[i * 4 + 3] = alpha[i % 5];
    }
    VadgEncodeParams p;
    vadgEncodeParamsInit(&p);
    p.width = W; p.height = H; p.rgba = rgba.data(); p.rgbaSize = rgba.size();
    p.colorModel = VADG_MODEL_INDEXED; p.colorDepth = 4; p.alphaDepth = 4;
    p.colorScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
    p.alphaScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
    VadgBuffer file{}; VadgStatusInfo status{};
    check(encodeVadg(&p, &file, &status) == VADG_OK, "non-power palette encode", status.message);
    if (status.code == VADG_OK) {
        check(file.data[11] == 0 && file.data[12] == 36, "36-byte header");
        check(file.data[13] == 3, "color_depth=ceil(log2(5))");
        check(file.data[14] == 3, "alpha_depth=ceil(log2(5))");
        VadgImage image{};
        check(decodeVadg(file.data, file.size, &image, &status) == VADG_OK,
              "non-power palette decode", status.message);
        if (status.code == VADG_OK) {
            check(image.rgbaSize == rgba.size(), "non-power decoded size");
            size_t diff = 0;
            for (size_t i = 0; i < W * H; ++i) {
                const uint8_t expectedA = scaleUp(scaleDown(alpha[i % 5], 4), 4); /* quantized before compaction */
                if (image.rgba[i * 4] != rgba[i * 4] ||
                    image.rgba[i * 4 + 1] != rgba[i * 4 + 1] ||
                    image.rgba[i * 4 + 2] != rgba[i * 4 + 2] ||
                    image.rgba[i * 4 + 3] != expectedA) ++diff;
            }
            check(diff == 0, "non-power palette pixel roundtrip");
            vadgImageFree(&image);
        }
        vadgBufferFree(&file);
    }
}

} // namespace

int main() {
    std::setvbuf(stdout, nullptr, _IONBF, 0);
    const uint32_t W = 17, H = 11;
    std::vector<uint8_t> limited = makeImage(W, H, 0);
    std::vector<uint8_t> gradient = makeImage(W, H, 1);
    std::vector<uint8_t> runs = makeImage(W, H, 2);

    nonPowerPaletteTests();
    std::printf("VADG codec self-test (library 0x%06X)\n", vadgLibraryVersion());

    // --- DIRECT: all DIRECT-capable official schemes, several bit depths ---
    for (uint8_t scheme : {uint8_t(VADG_SCHEME_S0_NONE)}) {
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = gradient.data(); p.rgbaSize = gradient.size();
        p.colorModel = VADG_MODEL_DIRECT; p.colorDepth = 8; p.alphaDepth = 8;
        p.colorFormat = 0; p.alphaFormat = 0; p.premultipliedHint = 0;
        p.colorScheme = scheme; p.alphaScheme = scheme;
        p.colorFilter = 1; p.alphaFilter = 4;
        char name[80];
        std::snprintf(name, sizeof(name), "DIRECT scheme 0x%02X filter1/4", scheme);
        roundtrip(name, p);
    }

    for (uint8_t depth : {uint8_t(1), uint8_t(4), uint8_t(12), uint8_t(16)}) {
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = gradient.data(); p.rgbaSize = gradient.size();
        p.colorModel = VADG_MODEL_DIRECT; p.colorDepth = depth; p.alphaDepth = depth;
        p.colorFormat = 0; p.alphaFormat = 0; p.premultipliedHint = 0;
        p.colorScheme = VADG_SCHEME_S0_NONE;
        p.alphaScheme = VADG_SCHEME_S0_NONE;
        p.colorFilter = 4; p.alphaFilter = 2;
        char name[80];
        std::snprintf(name, sizeof(name), "DIRECT depth %u/ bit-depth roundtrip", depth);
        roundtrip(name, p);
    }

    { // no alpha layer
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = gradient.data(); p.rgbaSize = gradient.size();
        p.colorModel = VADG_MODEL_DIRECT; p.colorDepth = 8; p.alphaDepth = 0;
        p.colorFormat = 0; p.alphaFormat = 0; p.premultipliedHint = 0;
        p.colorScheme = VADG_SCHEME_S0_NONE;
        roundtrip("DIRECT alpha_depth=0", p);
    }

    // --- INDEXED: all INDEXED-capable schemes (S8 covers color + alpha) ---
    for (uint8_t scheme : {uint8_t(VADG_SCHEME_S0_NONE),
                           uint8_t(VADG_SCHEME_S8_ALPHA_PLANE_CTX)}) {
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = limited.data(); p.rgbaSize = limited.size();
        p.colorDepth = 8; p.alphaDepth = 3;
        p.colorScheme = scheme; p.alphaScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
        p.colorFilter = 0; p.alphaFilter = 1;
        char name[80];
        std::snprintf(name, sizeof(name), "INDEXED color scheme 0x%02X", scheme);
        roundtrip(name, p);
    }

    for (uint8_t scheme : {uint8_t(VADG_SCHEME_S0_NONE),
                           uint8_t(VADG_SCHEME_S8_ALPHA_PLANE_CTX)}) {
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = limited.data(); p.rgbaSize = limited.size();
        p.colorDepth = 4; p.alphaDepth = 3;
        p.colorScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX; p.alphaScheme = scheme;
        p.colorFilter = 0; p.alphaFilter = (scheme == 0x08) ? 0 : 3;
        char name[80];
        std::snprintf(name, sizeof(name), "INDEXED alpha scheme 0x%02X", scheme);
        roundtrip(name, p);
    }

    { // palette quantization with S8: decode must succeed and report lossy via flags.bit4
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = gradient.data(); p.rgbaSize = gradient.size();
        p.colorModel = VADG_MODEL_INDEXED; p.colorDepth = 8; p.alphaDepth = 0;
        p.colorScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
        p.quantizeColors = 32;
        VadgBuffer file{};
        VadgStatusInfo status{};
        check(encodeVadg(&p, &file, &status) == VADG_OK, "quantized S8 encode", status.message);
        if (file.data) {
            VadgImage image{};
            int rc = decodeVadg(file.data, file.size, &image, &status);
            check(rc == VADG_OK && image.colorLossy == 1 && image.colorDepth == 5,
                  "quantized S8 decode + lossy flag + rewritten depth", status.message);
            vadgImageFree(&image);
            vadgBufferFree(&file);
        }
    }

    { // alpha-first layer order, alpha palette F16
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = limited.data(); p.rgbaSize = limited.size();
        p.colorDepth = 4; p.alphaDepth = 8; p.alphaFormat = VADG_AF_F16;
        p.layerOrder = 1;
        p.colorScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
        p.alphaScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
        p.alphaFilter = 2;
        roundtrip("INDEXED alpha-first, F16 alpha palette", p);
    }

    { // zero color depth: single color
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = limited.data(); p.rgbaSize = limited.size();
        p.colorModel = VADG_MODEL_INDEXED; p.colorDepth = 0; p.alphaDepth = 4;
        p.colorScheme = VADG_SCHEME_S0_NONE;
        p.alphaScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
        VadgBuffer file{};
        VadgStatusInfo status{};
        check(encodeVadg(&p, &file, &status) == VADG_OK, "color_depth=0 encode", status.message);
        if (file.data) {
            VadgImage image{};
            check(decodeVadg(file.data, file.size, &image, &status) == VADG_OK,
                  "color_depth=0 decode", status.message);
            vadgImageFree(&image);
            vadgBufferFree(&file);
        }
    }

    // --- CUSTOM: exercise every registered algorithm as a single stage ---
    struct Case { uint8_t alg; uint8_t model; uint8_t colorDepth; uint8_t alphaDepth;
                  uint8_t layer; const uint8_t* image; };
    const uint8_t algs[] = {0x08};
    for (uint8_t alg : algs) {
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = runs.data(); p.rgbaSize = runs.size();
        if (alg == 0x08) {
            p.colorModel = VADG_MODEL_INDEXED; p.colorDepth = 8; p.alphaDepth = 3;
            p.colorScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX; p.alphaScheme = VADG_SCHEME_CUSTOM;
        } else {
            p.colorModel = VADG_MODEL_DIRECT; p.colorDepth = 8; p.alphaDepth = 8;
            p.colorScheme = VADG_SCHEME_CUSTOM; p.alphaScheme = VADG_SCHEME_CUSTOM;
        }
        p.colorFormat = 0; p.alphaFormat = 0; p.premultipliedHint = 0;
        p.colorFilter = 1; p.alphaFilter = 1;
        uint8_t params[4] = {uint8_t(alg == 0x08 ? 1 : 8), uint8_t(alg == 0x08 ? 0 : 32), 0, 0};
        VadgStageConfig stage{};
        stage.algorithmId = alg;
        stage.paramsLen = 4;
        stage.params = params;
        if (alg != 0x08) { p.customColorStages = &stage; p.customColorStageCount = 1; }
        p.customAlphaStages = &stage; p.customAlphaStageCount = 1;
        char name[80];
        std::snprintf(name, sizeof(name), "CUSTOM stage 0x%02X (%s)", alg, vadgAlgorithmName(alg));
        roundtrip(name, p);
    }

    filterRuleTests();
    errorTests();

    // --- joint RGBA palette (flags.bit5) ---
    {
        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = limited.data(); p.rgbaSize = limited.size();
        p.colorDepth = 3; p.alphaDepth = 2;
        p.colorScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
        p.alphaScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
        VadgBuffer dual{}, joint{}, automatic{};
        VadgStatusInfo status{};
        p.reserved[2] = 0;
        check(encodeVadg(&p, &dual, &status) == VADG_OK, "joint: dual encode", status.message);
        p.reserved[2] = 2;
        check(encodeVadg(&p, &joint, &status) == VADG_OK, "joint: forced encode", status.message);
        p.reserved[2] = 1;
        check(encodeVadg(&p, &automatic, &status) == VADG_OK, "joint: auto encode", status.message);
        check(dual.data && joint.data && !(dual.data[19] & 0x20) && (joint.data[19] & 0x20),
              "joint: bit5 set only on joint files");
        check(automatic.size <= dual.size, "joint: auto keeps smaller file");
        VadgImage di{}, ji{};
        check(decodeVadg(dual.data, dual.size, &di, &status) == VADG_OK, "joint: dual decode", status.message);
        check(decodeVadg(joint.data, joint.size, &ji, &status) == VADG_OK, "joint: joint decode", status.message);
        size_t diff = 0;
        for (size_t i = 0; i < di.rgbaSize && i < ji.rgbaSize; ++i)
            if (di.rgba[i] != ji.rgba[i]) ++diff;
        check(diff == 0, "joint: pixel-identical to dual", std::to_string(diff));
        check(ji.alphaDepth == 0 && ji.colorFormat == VADG_CF_RGBA8,
              "joint: alpha_depth=0 with RGBA8 palette");
        vadgImageFree(&di); vadgImageFree(&ji);
        vadgBufferFree(&dual); vadgBufferFree(&joint); vadgBufferFree(&automatic);
    }

    // --- capped joint palette (viewer N / semi-transparent controls) ---
    {
        std::vector<uint8_t> capRgba(size_t(W) * H * 4);
        for (uint32_t y = 0; y < H; ++y) {
            for (uint32_t x = 0; x < W; ++x) {
                const size_t i = (size_t(y) * W + x) * 4;
                capRgba[i]     = uint8_t((x * 13 + y * 3) & 0xFFu);
                capRgba[i + 1] = uint8_t((y * 17 + x * 5) & 0xFFu);
                capRgba[i + 2] = uint8_t((x * 7 + y * 11) & 0xFFu);
                capRgba[i + 3] = ((x + y) % 7 == 0) ? 0 :
                                 (((x + y) % 5 == 0) ? 128 : 255);
            }
        }
        uint8_t preview[8 * 4] = {};
        size_t previewEntries = 0;
        const int prc = vadgPreviewJointPalette(capRgba.data(), capRgba.size(),
                                                W, H, 8, 2, 4,
                                                preview, sizeof(preview), &previewEntries);
        check(prc == VADG_OK && previewEntries >= 1 && previewEntries <= 8,
              "capped joint: preview respects N", std::to_string(previewEntries));

        VadgEncodeParams p;
        vadgEncodeParamsInit(&p);
        p.width = W; p.height = H; p.rgba = capRgba.data(); p.rgbaSize = capRgba.size();
        p.colorDepth = 8; p.alphaDepth = 8;
        p.colorScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
        p.alphaScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
        p.reserved[2] = 2;  // force joint
        p.reserved[3] = 4;  // current joint palette method
        p.reserved[4] = 8;  // cap N = 8
        p.reserved[8] = 2;  // two semi-transparent slots
        VadgBuffer out{}; VadgStatusInfo status{}; VadgImage img{};
        const bool ok = encodeVadg(&p, &out, &status) == VADG_OK;
        check(ok, "capped joint: encode", status.message);
        if (ok) {
            check((out.data[19] & 0x20) != 0, "capped joint: bit5 set",
                  std::to_string(out.data[19]));
            check(out.data[13] <= 3, "capped joint: depth derives from actual entries",
                  std::to_string(out.data[13]));
            check(decodeVadg(out.data, out.size, &img, &status) == VADG_OK,
                  "capped joint: decode", status.message);
            vadgImageFree(&img);
        }
        vadgBufferFree(&out);
    }

    // --- joint color layer honors caller colorScheme S0 / S8 ---
    {
        const uint8_t schemes[] = {
            VADG_SCHEME_S0_NONE, VADG_SCHEME_S8_ALPHA_PLANE_CTX,
        };
        for (uint8_t scheme : schemes) {
            VadgEncodeParams p;
            vadgEncodeParamsInit(&p);
            p.width = W; p.height = H; p.rgba = limited.data(); p.rgbaSize = limited.size();
            p.colorDepth = 3; p.alphaDepth = 2;
            p.colorScheme = scheme;
            p.alphaScheme = VADG_SCHEME_S8_ALPHA_PLANE_CTX;
            p.reserved[2] = 2; // force joint
            VadgBuffer f{}; VadgStatusInfo status{}; VadgImage img{};
            bool ok = encodeVadg(&p, &f, &status) == VADG_OK;
            check(ok, "joint scheme: encode", status.message);
            if (ok) {
                check((f.data[19] & 0x20) && f.data[28] == scheme,
                      "joint scheme: bit5 + header colorScheme",
                      std::to_string(f.data[28]));
                ok = decodeVadg(f.data, f.size, &img, &status) == VADG_OK;
                check(ok, "joint scheme: decode", status.message);
                vadgImageFree(&img);
            }
            vadgBufferFree(&f);
        }
    }

    std::printf("%d checks, %d failures\n", gChecks, gFailures);
    return gFailures ? 1 : 0;
}
