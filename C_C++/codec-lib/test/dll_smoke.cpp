/* Smoke-test: load vadg.dll at runtime and call every exported symbol. */
#include <windows.h>

#include "../include/vadg_codec.h"

#include <cstdio>
#include <cstring>

int main() {
    std::setvbuf(stdout, nullptr, _IONBF, 0);
    HMODULE dll = LoadLibraryA("vadg.dll");
    if (!dll) { std::printf("LoadLibrary failed: %lu\n", GetLastError()); return 1; }

    auto init = reinterpret_cast<void (*)(VadgEncodeParams*)>(
        GetProcAddress(dll, "vadgEncodeParamsInit"));
    auto encode = reinterpret_cast<int (*)(const VadgEncodeParams*, VadgBuffer*, VadgStatusInfo*)>(
        GetProcAddress(dll, "encodeVadg"));
    auto decode = reinterpret_cast<int (*)(const uint8_t*, size_t, VadgImage*, VadgStatusInfo*)>(
        GetProcAddress(dll, "decodeVadg"));
    auto freeBuf = reinterpret_cast<void (*)(VadgBuffer*)>(GetProcAddress(dll, "vadgBufferFree"));
    auto freeImg = reinterpret_cast<void (*)(VadgImage*)>(GetProcAddress(dll, "vadgImageFree"));
    auto algName = reinterpret_cast<const char* (*)(uint8_t)>(
        GetProcAddress(dll, "vadgAlgorithmName"));
    auto schemeName = reinterpret_cast<const char* (*)(uint8_t)>(
        GetProcAddress(dll, "vadgSchemeName"));
    auto version = reinterpret_cast<int (*)(void)>(GetProcAddress(dll, "vadgLibraryVersion"));
    if (!init || !encode || !decode || !freeBuf || !freeImg || !algName || !schemeName || !version) {
        std::printf("missing export\n");
        return 1;
    }

    std::printf("version=0x%06X alg=%s scheme=%s\n", version(), algName(0x08), schemeName(0x08));

    uint8_t pixels[4 * 4 * 4];
    for (int i = 0; i < 4 * 4; ++i) {
        pixels[i * 4 + 0] = static_cast<uint8_t>(i * 17);
        pixels[i * 4 + 1] = static_cast<uint8_t>(255 - i * 11);
        pixels[i * 4 + 2] = static_cast<uint8_t>(i * 7);
        pixels[i * 4 + 3] = static_cast<uint8_t>(i < 8 ? 0 : 255);
    }
    VadgEncodeParams p;
    init(&p);
    p.width = 4;
    p.height = 4;
    p.rgba = pixels;
    p.rgbaSize = sizeof(pixels);
    p.colorModel = VADG_MODEL_DIRECT;
    p.colorFormat = 0;
    p.alphaFormat = 0;
    p.colorDepth = 8;
    p.alphaDepth = 8;
    p.colorScheme = VADG_SCHEME_S0_NONE;
    p.alphaScheme = VADG_SCHEME_S0_NONE;
    p.colorFilter = 1;
    p.alphaFilter = 2;

    VadgBuffer file{};
    VadgStatusInfo st{};
    int rc = encode(&p, &file, &st);
    if (rc != VADG_OK || file.size == 0) {
        std::printf("encode failed: %d %s\n", rc, st.message);
        return 1;
    }
    VadgImage img{};
    rc = decode(file.data, file.size, &img, &st);
    if (rc != VADG_OK) {
        std::printf("decode failed: %d %s\n", rc, st.message);
        return 1;
    }
    bool ok = img.width == 4 && img.height == 4 && img.rgbaSize == sizeof(pixels) &&
              std::memcmp(img.rgba, pixels, sizeof(pixels)) == 0;
    std::printf("DLL roundtrip %s (%u bytes)\n", ok ? "OK" : "FAILED",
                static_cast<unsigned>(file.size));
    freeImg(&img);
    freeBuf(&file);
    FreeLibrary(dll);
    return ok ? 0 : 1;
}
