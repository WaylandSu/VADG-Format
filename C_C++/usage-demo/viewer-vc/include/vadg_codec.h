#ifndef VADG_CODEC_H
#define VADG_CODEC_H

/*
 * VADG v1.1 (Rev.25) C ABI. Encoder writes compact v1.1 files;
 * decoder also reads v1.0 files.
 *
 * encodeVadg():  RGBA8888 pixels -> .vadg file bytes
 * decodeVadg():  .vadg file bytes -> RGBA8888 pixels
 *
 * All buffers returned by this library must be released with
 * vadgBufferFree() / vadgImageFree().
 */

#include <stddef.h>
#include <stdint.h>

#if defined(VADG_STATIC)
#define VADG_API
#elif defined(_WIN32)
#define VADG_API __declspec(dllexport)
#else
#define VADG_API __attribute__((visibility("default")))
#endif

#ifdef __cplusplus
extern "C" {
#endif

/* Format version written by the encoder; decoder accepts v1.0 and v1.1. */
#define VADG_FORMAT_VERSION_MAJOR 1
#define VADG_FORMAT_VERSION_MINOR 1

/* Status codes returned by encodeVadg / decodeVadg. */
enum VadgStatus {
    VADG_OK = 0,
    VADG_ERR_INVALID_ARGUMENT = 1,
    VADG_ERR_UNSUPPORTED = 2,
    VADG_ERR_CRC = 3,
    VADG_ERR_MALFORMED = 4,
    VADG_ERR_NO_MEMORY = 5,
    VADG_ERR_INTERNAL = 6
};

/* Registered algorithms (8.8 of the specification). */
enum VadgAlgorithm {
    /* 0x00/0x01 retired (former RLE/Huffman) - must not be reused */
    /* 0x02 retired (former LZ77) - must not be reused */
    /* 0x03 retired (former ANS) - must not be reused */
    /* 0x04 retired - must not be reused */
    /* 0x05 retired (former CTX_ARITH) - must not be reused */
    /* 0x06 retired (former PALETTE_QUANTIZE) - must not be reused */
    /* 0x07 retired (former ALPHA_MASK_SPLIT) - must not be reused */
    VADG_ALG_ALPHA_PLANE_CTX = 0x08
    /* 0x09 retired (former DEFLATE) - must not be reused */
    /* 0x0A retired (former ZSTD) - must not be reused */
};

/* Per-layer schemes (8.1 of the specification). */
enum VadgScheme {
    VADG_SCHEME_S0_NONE = 0x00,
    /* 0x01 retired (former S1/RLE_HUFFMAN) - must not be reused */
    /* 0x02 retired (former S2/LZ_HUFFMAN) - must not be reused */
    /* 0x03 retired (former S3/RLE_ANS) - must not be reused */
    /* 0x04 retired (former S4/CTX_ARITH) - must not be reused */
    /* 0x05 retired - must not be reused */
    /* 0x06 retired (former S6/QUANT_CTX_ARITH) - must not be reused */
    /* 0x07 retired (former S7/ALPHA_MASK_ANS) - must not be reused */
    VADG_SCHEME_S8_ALPHA_PLANE_CTX = 0x08,
    /* 0x09 retired (former S9/DIRECT_DEFLATE) - must not be reused */
    /* 0x0A retired (former S10/DIRECT_ZSTD) - must not be reused */
    VADG_SCHEME_CUSTOM = 0xFF
};

enum VadgColorModel {
    VADG_MODEL_INDEXED = 0,
    VADG_MODEL_DIRECT = 1
};

/* colorFormat values, INDEXED only (5.1). */
enum VadgColorFormat {
    VADG_CF_RGB8 = 0,
    VADG_CF_RGBA8 = 1,
    VADG_CF_BGR8 = 2,
    VADG_CF_BGRA8 = 3,
    VADG_CF_GRAY8 = 4,
    VADG_CF_GRAY16 = 5,
    VADG_CF_RGB16 = 6,
    VADG_CF_RGBA16 = 7
};

/* alphaFormat values, INDEXED only (5.2). */
enum VadgAlphaFormat {
    VADG_AF_U16 = 0,
    VADG_AF_U8 = 1,
    VADG_AF_F16 = 2,
    VADG_AF_F32 = 3
};

typedef struct VadgBuffer {
    uint8_t* data;
    size_t size;
} VadgBuffer;

typedef struct VadgStatusInfo {
    int code;
    char message[256];
} VadgStatusInfo;

#ifndef VADG_DECODE_ONLY
/* Encode-only types below are omitted from decode-only builds. */

/* One Stage descriptor for VADG_SCHEME_CUSTOM. params may be NULL when
 * paramsLen == 0; the library copies the bytes into the file. */
typedef struct VadgStageConfig {
    uint8_t algorithmId;
    uint16_t paramsLen;
    const uint8_t* params;
} VadgStageConfig;

typedef struct VadgEncodeParams {
    /* Input image: RGBA8888, top-down, row-major, 4 bytes per pixel. */
    uint32_t width;
    uint32_t height;
    const uint8_t* rgba;
    size_t rgbaSize;

    /* Header fields. See the specification for model-dependent semantics. */
    uint8_t colorModel;      /* 0=INDEXED (default), 1=DIRECT */
    uint8_t colorDepth;      /* INDEXED: index bits 0..16; DIRECT: bits/channel 1..16 */
    uint8_t alphaDepth;      /* 0 = no alpha layer; otherwise 1..16 */
    uint8_t colorFormat;     /* INDEXED only; must be 0 for DIRECT */
    uint8_t alphaFormat;     /* INDEXED only; must be 0 for DIRECT */
    uint8_t colorScheme;     /* scheme id for the color layer */
    uint8_t alphaScheme;     /* scheme id for the alpha layer */
    uint8_t colorFilter;     /* deprecated: ignored; encoder chooses filter automatically (S1: best of 5) */
    uint8_t alphaFilter;     /* deprecated: ignored; encoder chooses filter automatically (S1: best of 5) */
    uint8_t layerOrder;      /* flags.bit0: 0=color first, 1=alpha first */
    uint8_t premultipliedHint; /* flags.bit2, INDEXED only */

    /* Algorithm hints. 0 means "default". */
    uint16_t quantizeColors; /* INDEXED palette target colors (power of two enforced); 0 = depth ceiling; lossy if colors exceed target */

    /* Used only when the matching scheme field is VADG_SCHEME_CUSTOM. */
    const VadgStageConfig* customColorStages;
    uint8_t customColorStageCount;
    const VadgStageConfig* customAlphaStages;
    uint8_t customAlphaStageCount;

    /* Compatibility fields (all other bytes must remain zero):
     *   reserved[0] = color palette method (0=ADAPTIVE, 1=SELECTIVE,
     *                 2=PERCEPTUAL, 3=DITHER), matching JavaScript's
     *                 PALETTE_METHODS.
     *   reserved[1] = alpha palette method (same enum).
     *   reserved[2] = joint RGBA palette mode: 0=dual palettes (default),
     *                 1=encode both in memory and keep the smaller file,
     *                 2=force the joint palette. INDEXED with alpha only.
     *   reserved[3] = joint palette method (0..3 standard, 4 current algorithm).
     *   reserved[4..7] = joint palette cap N as little-endian u32 (0 = derive
     *                 from color_depth; 2..65536 = explicit cap).
     *   reserved[8..9] = reserved semi-transparent slots as little-endian u16
     *                 (0xFFFF = default floor(log2(N/8))).
     */
    uint8_t reserved[16];
} VadgEncodeParams;
#endif /* VADG_DECODE_ONLY */

typedef struct VadgImage {
    uint8_t* rgba;           /* RGBA8888, top-down, row-major */
    size_t rgbaSize;
    uint32_t width;
    uint32_t height;
    uint8_t colorModel;
    uint8_t colorDepth;
    uint8_t alphaDepth;
    uint8_t colorFormat;
    uint8_t alphaFormat;
    uint8_t colorScheme;
    uint8_t alphaScheme;
    uint8_t colorLossy;      /* derived from scheme / stages (7.1.1) */
    uint8_t alphaLossy;
    char warnings[512];      /* non-fatal diagnostics, NUL terminated */
} VadgImage;

#ifndef VADG_DECODE_ONLY
/* One-call "auto" encoder: supply only decoded RGBA8888 pixels and this
 * function counts colors/alpha, picks the smallest viable bit depths, uses
 * ADAPTIVE palettes, and tries every legal scheme combination to emit the
 * smallest .vadg file. All fields report what was actually chosen. */
typedef struct VadgAutoResult {
    uint32_t distinctColors;      /* exact distinct RGB colors (transparent ignored) */
    uint32_t clusteredColors;     /* after merging near-identical colors */
    uint32_t distinctAlpha;
    uint32_t clusteredAlpha;
    uint8_t opaque;               /* 1 when every pixel has alpha == 255 */
    uint8_t colorDepth;
    uint8_t alphaDepth;
    uint8_t colorScheme;
    uint8_t alphaScheme;
    size_t fileSize;
} VadgAutoResult;

/* Encode RGBA8888 pixels with all options chosen automatically.
 * `result` is optional (may be NULL). The output buffer must be freed with
 * vadgBufferFree(). Output is byte-for-byte identical to the JavaScript
 * encodeVadgAuto() for the same pixels. */
VADG_API int encodeVadgAuto(const uint8_t* rgba, size_t rgbaSize,
                            uint32_t width, uint32_t height,
                            VadgBuffer* outFile, VadgStatusInfo* status,
                            VadgAutoResult* result);

/* Fills *p with specification defaults (INDEXED, 8/8 bit, S0/S0). */
VADG_API void vadgEncodeParamsInit(VadgEncodeParams* p);

/* Encode RGBA8888 pixels into a complete .vadg file. */
VADG_API int encodeVadg(const VadgEncodeParams* params, VadgBuffer* outFile,
                        VadgStatusInfo* status);

/* Extract exactly the palette the encoder will use for an INDEXED layer.
 * `method` uses the same 0..3 enum as the JavaScript PALETTE_METHODS;
 * outRgb receives 3 bytes per entry, outAlpha receives 1 byte per entry.
 * Both buffers must hold 1 << depth entries. Useful for viewer previews. */
VADG_API int vadgExtractColorPalette(const uint8_t* rgba, size_t rgbaSize,
                                     uint32_t width, uint32_t height,
                                     uint8_t depth, uint8_t method,
                                     uint8_t* outRgb, size_t outCount);
VADG_API int vadgExtractAlphaPalette(const uint8_t* rgba, size_t rgbaSize,
                                     uint32_t width, uint32_t height,
                                     uint8_t depth, uint8_t method,
                                     uint8_t* outAlpha, size_t outCount);

/* Build the capped joint RGBA palette used by the encoder. `method` is the
 * same 0..4 enum as reserved[3]; `semiColorCount` uses the same value as
 * reserved[8..9] (0xFFFF = default). outRgba receives 4 bytes per entry;
 * outCount must be >= maxColors*4. On success *outEntries is the actual
 * entry count (may be < maxColors). Useful for viewer previews. */
VADG_API int vadgPreviewJointPalette(const uint8_t* rgba, size_t rgbaSize,
                                     uint32_t width, uint32_t height,
                                     uint32_t maxColors, uint16_t semiColorCount,
                                     uint8_t method, uint8_t* outRgba,
                                     size_t outCount, size_t* outEntries);
#endif /* VADG_DECODE_ONLY */

/* Decode a complete .vadg file into RGBA8888 pixels. */
VADG_API int decodeVadg(const uint8_t* fileData, size_t fileSize,
                        VadgImage* outImage, VadgStatusInfo* status);

/* Memory released by the library. */
VADG_API void vadgBufferFree(VadgBuffer* buffer);
VADG_API void vadgImageFree(VadgImage* image);

/* Introspection helpers. */
VADG_API const char* vadgAlgorithmName(uint8_t algorithmId);
VADG_API const char* vadgSchemeName(uint8_t schemeId);
VADG_API int vadgLibraryVersion(void); /* 0x010100 = v1.1.0 */

#ifdef __cplusplus
}
#endif
#endif /* VADG_CODEC_H */
