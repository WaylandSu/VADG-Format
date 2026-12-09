// Stage decoders. Algorithm IDs match vadg_algorithms.cpp in vadg-codec.
import { ByteReader, BitReader, fail, ceilDiv, unpackRow, packRow } from './reader.js';

export const ALGORITHM_NAMES = {
  0x08: 'ALPHA_PLANE_CTX',
};

class BinaryModel {
  constructor() {
    this.n0 = 1;
    this.n1 = 1;
  }

  prob0() {
    const total = this.n0 + this.n1;
    let p = Math.floor((this.n0 * 65536) / total);
    if (p < 1) p = 1;
    if (p > 65535) p = 65535;
    return p;
  }

  update(bit) {
    if (bit) ++this.n1;
    else ++this.n0;
    if (this.n0 + this.n1 > 65536) {
      this.n0 = ((this.n0 >>> 1) | 1) >>> 0;
      this.n1 = ((this.n1 >>> 1) | 1) >>> 0;
    }
  }
}

// Classic binary range decoder with E1/E2/E3 renormalization.
// Uses plain Numbers for range arithmetic to avoid JS 32-bit signed shifts.
class RangeDecoder {
  constructor(data) {
    this.data = data;
    this.code = 0;
    for (let i = 0; i < 4; ++i) {
      const b = i < data.length ? data[i] : 0;
      this.code = ((this.code << 8) | b) >>> 0;
    }
    this.bitPos = 32;
    this.low = 0;
    this.high = 0xFFFFFFFF;
  }

  nextBit() {
    const byteIndex = (this.bitPos / 8) | 0;
    const byte = byteIndex < this.data.length ? this.data[byteIndex] : 0;
    const bit = (byte >>> (7 - (this.bitPos & 7))) & 1;
    ++this.bitPos;
    return bit;
  }

  decodeBit(model) {
    const range = this.high - this.low + 1;
    const p0 = model.prob0();
    const split = Math.floor((range * p0) / 65536);
    const boundary = this.low + split;
    let bit;
    if (this.code < boundary) {
      bit = 0;
      this.high = (boundary - 1) >>> 0;
    } else {
      bit = 1;
      this.low = boundary >>> 0;
    }

    for (;;) {
      if (this.high < 0x80000000) {
        // E1: nothing to shift out
      } else if (this.low >= 0x80000000) {
        this.code = (this.code - 0x80000000) >>> 0;
        this.low = (this.low - 0x80000000) >>> 0;
        this.high = (this.high - 0x80000000) >>> 0;
      } else if (this.low >= 0x40000000 && this.high < 0xC0000000) {
        this.code = (this.code - 0x40000000) >>> 0;
        this.low = (this.low - 0x40000000) >>> 0;
        this.high = (this.high - 0x40000000) >>> 0;
      } else {
        break;
      }
      this.low = (this.low << 1) >>> 0;
      this.high = ((this.high << 1) | 1) >>> 0;
      this.code = ((this.code << 1) | this.nextBit()) >>> 0;
    }

    model.update(bit);
    return bit;
  }
}

function makeModels(n) {
  return Array.from({ length: n }, () => new BinaryModel());
}

function contextId(radius, plane, higher2, leftBit, topBit, diagLeft, diagRight) {
  if (radius === 0)
    return plane * 32 + higher2 * 4 + (leftBit | (topBit << 1));
  return plane * 32 + higher2 * 4 +
    (leftBit | (topBit << 1) | (diagLeft << 2) | (diagRight << 3));
}

function decodeAlphaPlane(input, params, ctx, expectedSize) {
  if (ctx.colorModel !== 0 || (ctx.layer !== 0 && ctx.layer !== 1) || ctx.depth < 1 || ctx.depth > 16)
    fail('ALPHA_PLANE_CTX: valid only for INDEXED alpha or color layers');
  const radius = params.length >= 1 ? params[0] : 1;
  if (radius > 1) fail('ALPHA_PLANE_CTX: invalid context_radius');
  const rowBytes = ceilDiv(ctx.width * ctx.depth, 8);
  if (input.length < 4 || rowBytes * ctx.height !== expectedSize)
    fail('ALPHA_PLANE_CTX: invalid input or expected size');

  const { width, height, depth } = ctx;
  const rows = new Uint16Array(width * height);
  const models = makeModels(depth * 32);
  const dec = new RangeDecoder(input);

  for (let plane = 0; plane < depth; ++plane) {
    const shift = depth - 1 - plane;
    for (let y = 0; y < height; ++y) {
      for (let x = 0; x < width; ++x) {
        const idx = y * width + x;
        const v = rows[idx];
        const higher2 = plane === 0 ? 0 : ((v >>> (depth - plane)) & 3);
        const leftBit = x ? ((rows[idx - 1] >>> shift) & 1) : 0;
        const topBit = y ? ((rows[idx - width] >>> shift) & 1) : 0;
        const dl = (y && x) ? ((rows[idx - width - 1] >>> shift) & 1) : 0;
        const dr = (y && x + 1 < width) ? ((rows[idx - width + 1] >>> shift) & 1) : 0;
        const m = contextId(radius, plane, higher2, leftBit, topBit, dl, dr);
        if (m >= models.length) fail('ALPHA_PLANE_CTX: context overflow');
        rows[idx] |= dec.decodeBit(models[m]) << shift;
      }
    }
  }

  const out = new Uint8Array(expectedSize);
  const row = new Uint16Array(width);
  for (let y = 0; y < height; ++y) {
    row.set(rows.subarray(y * width, (y + 1) * width));
    out.set(packRow(row, depth, rowBytes), y * rowBytes);
  }
  return out;
}

export function decodeStage(algorithmId, input, params, ctx, expectedSize) {
  switch (algorithmId) {
    case 0x08: return decodeAlphaPlane(input, params, ctx, expectedSize);
    default: fail(`unknown algorithm id 0x${algorithmId.toString(16)}`);
  }
}

export function isKnownAlgorithm(algorithmId) {
  return Object.prototype.hasOwnProperty.call(ALGORITHM_NAMES, algorithmId);
}
