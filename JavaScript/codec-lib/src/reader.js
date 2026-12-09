// Low-level byte/bit helpers shared by the VADG decoder.
// All on-disk integers are big-endian.

export class VadgError extends Error {
  constructor(message) {
    super(message);
    this.name = 'VadgError';
  }
}

export function fail(message) {
  throw new VadgError(message);
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; ++i) {
    let c = i;
    for (let k = 0; k < 8; ++k) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes, start = 0, end = bytes.length) {
  let c = 0xFFFFFFFF;
  for (let i = start; i < end; ++i) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export class ByteReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
  }

  get length() { return this.bytes.length; }
  left(n) { return this.pos <= this.bytes.length && n <= this.bytes.length - this.pos; }

  u8() {
    if (!this.left(1)) fail('unexpected end of data');
    return this.bytes[this.pos++];
  }

  u16() {
    if (!this.left(2)) fail('unexpected end of data');
    const v = (this.bytes[this.pos] << 8) | this.bytes[this.pos + 1];
    this.pos += 2;
    return v;
  }

  u32() {
    if (!this.left(4)) fail('unexpected end of data');
    const b = this.bytes;
    const p = this.pos;
    const v = ((b[p] * 0x1000000) + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3]) >>> 0;
    this.pos += 4;
    return v;
  }

  u64() {
    const hi = this.u32();
    const lo = this.u32();
    const v = hi * 0x100000000 + lo;
    if (!Number.isSafeInteger(v)) fail('64-bit value exceeds JavaScript safe integer range');
    return v;
  }

  bytesOf(n) {
    if (!this.left(n)) fail('unexpected end of data');
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }

  skip(n) {
    if (!this.left(n)) fail('unexpected end of data');
    this.pos += n;
  }
}

export class BitReader {
  constructor(bytes) {
    this.bytes = bytes;
    this.pos = 0;
    this.acc = 0;
    this.bits = 0;
  }

  get(count) {
    let value = 0;
    for (let i = 0; i < count; ++i) {
      if (this.bits === 0) {
        if (this.pos >= this.bytes.length) fail('truncated bit stream');
        this.acc = this.bytes[this.pos++];
        this.bits = 8;
      }
      value = (value << 1) | ((this.acc >>> 7) & 1);
      this.acc = (this.acc << 1) & 0xFF;
      --this.bits;
    }
    return value;
  }
}

export function ceilDiv(a, b) {
  return Math.floor((a + b - 1) / b);
}

export function unpackRow(input, count, depth, out = new Uint16Array(count)) {
  if (depth < 1 || depth > 16) fail('invalid sample depth');
  const inSize = ceilDiv(count * depth, 8);
  if (input.length !== inSize) fail('packed row length mismatch');
  let acc = 0;
  let have = 0;
  let pos = 0;
  const mask = (1 << depth) - 1;
  for (let i = 0; i < count; ++i) {
    while (have < depth) {
      if (pos >= inSize) fail('truncated packed row');
      acc = (acc << 8) | input[pos++];
      have += 8;
    }
    have -= depth;
    out[i] = (acc >>> have) & mask;
    acc &= (1 << have) - 1;
  }
  return out;
}

export function packRow(values, depth, outSize) {
  if (depth < 1 || depth > 16) fail('invalid sample depth');
  const out = new Uint8Array(outSize);
  const limit = 1 << depth;
  let acc = 0;
  let used = 0;
  let p = 0;
  for (let i = 0; i < values.length; ++i) {
    const v = values[i];
    if (v >= limit) fail('sample value out of range');
    acc = (acc << depth) | v;
    used += depth;
    while (used >= 8) {
      used -= 8;
      out[p++] = (acc >>> used) & 0xFF;
      acc &= (1 << used) - 1;
    }
  }
  if (used) out[p] = (acc << (8 - used)) & 0xFF;
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export function reverseFilters(filtered, rowBytes, height, method) {
  if (method > 4) fail('invalid filter method');
  if (rowBytes === 0 || height === 0) fail('empty image');
  if (rowBytes * height !== filtered.length) fail('filtered data length mismatch');
  const out = new Uint8Array(filtered.length);
  for (let y = 0; y < height; ++y) {
    const base = y * rowBytes;
    const prev = y ? (y - 1) * rowBytes : -1;
    for (let x = 0; x < rowBytes; ++x) {
      const a = x ? out[base + x - 1] : 0;
      const b = prev >= 0 ? out[prev + x] : 0;
      const c = (prev >= 0 && x) ? out[prev + x - 1] : 0;
      let pred = 0;
      if (method === 1) pred = a;
      else if (method === 2) pred = b;
      else if (method === 3) pred = (a + b) >> 1;
      else if (method === 4) pred = paeth(a, b, c);
      out[base + x] = (filtered[base + x] + pred) & 0xFF;
    }
  }
  return out;
}

export function scaleUp(value, depth) {
  const max = (1 << depth) - 1;
  if (max === 0) return 0;
  return Math.floor((value * 255 + Math.floor(max / 2)) / max);
}

export function halfToAlpha(bits) {
  const sign = (bits & 0x8000) >>> 15;
  const exp = (bits >>> 10) & 0x1F;
  const mant = bits & 0x03FF;
  let value;
  if (exp === 0) value = (mant / 1024) * Math.pow(2, -14);
  else if (exp === 31) value = mant ? NaN : Infinity;
  else value = (1 + mant / 1024) * Math.pow(2, exp - 15);
  if (sign) value = -value;
  return floatToAlpha(value);
}

export function floatBitsToAlpha(bits) {
  const view = new DataView(new ArrayBuffer(4));
  view.setUint32(0, bits >>> 0, false);
  return floatToAlpha(view.getFloat32(0, false));
}

function floatToAlpha(value) {
  if (!(value > 0)) return 0;
  if (value >= 1) return 255;
  return Math.round(value * 255);
}
