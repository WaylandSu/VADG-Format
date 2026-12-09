#include "../../codec-lib/src/vadg_algorithms.h"
#include <cstdio>



using namespace vadg;

int main() {
    AlgorithmContext ctx;
    ctx.width = 17; ctx.height = 11; ctx.colorModel = 1; ctx.layer = 0;
    ctx.depth = 8; ctx.rowBytes = 51;
    Vec<uint8_t> input;
    for (int i = 0; i < 561; ++i) input.push_back(uint8_t((i * 7 + i / 9 * 3) % 256));

    const uint8_t ids[] = {0x08};
    for (uint8_t id : ids) {
        Vec<uint8_t> params, encoded, decoded;
        Str err;
        makeDefaultParams(id, ctx, 0, params, err);
        const AlgorithmEntry* e = findAlgorithm(id);
        printf("alg=%s params=%zu ", e->name, params.size());
        bool ok = e->encode(input, params, ctx, encoded, err);
        printf("encode=%d(%s) out=%zu ", ok, err.c_str(), encoded.size());
        if (ok) {
            ok = e->decode(encoded, params, ctx, input.size(), decoded, err);
            printf("decode=%d(%s) out=%zu ", ok, err.c_str(), decoded.size());
            if (ok) {
                size_t diff = 0;
                for (size_t i = 0; i < input.size(); ++i) if (input[i] != decoded[i]) ++diff;
                printf("diff=%zu", diff);
            }
        }
        printf("\n");
    }
    {
        Vec<uint32_t> bits;
        for (int i = 0; i < 200; ++i) bits.push_back((i * 37 + i / 7) % 3 == 0);
        BinaryModel m, m2;
        RangeEncoder e;
        for (uint32_t b : bits) e.encode(m, b);
        e.finish();
        RangeDecoder d(e.out.data(), e.out.size());
        int diff = 0;
        for (size_t i = 0; i < bits.size(); ++i) {
            uint32_t b = 0;
            if (!d.decodeBit(m2, b) || b != bits[i]) { ++diff; printf("bit %zu: exp=%u got=%u code=%u low=%u range=%u pos=%zu\n", i, bits[i], b, d.code, d.low, d.high, d.bitPos); break; }
        }
        printf("range coder diff=%d stream=%zu\n", diff, e.out.size());
    }
    return 0;
}
