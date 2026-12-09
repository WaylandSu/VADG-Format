(() => {
  // ../codec-lib/src/reader.js
  var VadgError = class extends Error {
    constructor(message) {
      super(message);
      this.name = "VadgError";
    }
  };
  function fail(message) {
    throw new VadgError(message);
  }
  var CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; ++i) {
      let c = i;
      for (let k = 0; k < 8; ++k) c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
      table[i] = c >>> 0;
    }
    return table;
  })();
  function crc32(bytes, start = 0, end = bytes.length) {
    let c = 4294967295;
    for (let i = start; i < end; ++i) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ c >>> 8;
    return (c ^ 4294967295) >>> 0;
  }
  var ByteReader = class {
    constructor(bytes) {
      this.bytes = bytes;
      this.pos = 0;
    }
    get length() {
      return this.bytes.length;
    }
    left(n) {
      return this.pos <= this.bytes.length && n <= this.bytes.length - this.pos;
    }
    u8() {
      if (!this.left(1)) fail("unexpected end of data");
      return this.bytes[this.pos++];
    }
    u16() {
      if (!this.left(2)) fail("unexpected end of data");
      const v = this.bytes[this.pos] << 8 | this.bytes[this.pos + 1];
      this.pos += 2;
      return v;
    }
    u32() {
      if (!this.left(4)) fail("unexpected end of data");
      const b = this.bytes;
      const p = this.pos;
      const v = b[p] * 16777216 + (b[p + 1] << 16) + (b[p + 2] << 8) + b[p + 3] >>> 0;
      this.pos += 4;
      return v;
    }
    u64() {
      const hi = this.u32();
      const lo = this.u32();
      const v = hi * 4294967296 + lo;
      if (!Number.isSafeInteger(v)) fail("64-bit value exceeds JavaScript safe integer range");
      return v;
    }
    bytesOf(n) {
      if (!this.left(n)) fail("unexpected end of data");
      const out = this.bytes.subarray(this.pos, this.pos + n);
      this.pos += n;
      return out;
    }
    skip(n) {
      if (!this.left(n)) fail("unexpected end of data");
      this.pos += n;
    }
  };
  function ceilDiv(a, b) {
    return Math.floor((a + b - 1) / b);
  }
  function unpackRow(input, count, depth, out = new Uint16Array(count)) {
    if (depth < 1 || depth > 16) fail("invalid sample depth");
    const inSize = ceilDiv(count * depth, 8);
    if (input.length !== inSize) fail("packed row length mismatch");
    let acc = 0;
    let have = 0;
    let pos = 0;
    const mask = (1 << depth) - 1;
    for (let i = 0; i < count; ++i) {
      while (have < depth) {
        if (pos >= inSize) fail("truncated packed row");
        acc = acc << 8 | input[pos++];
        have += 8;
      }
      have -= depth;
      out[i] = acc >>> have & mask;
      acc &= (1 << have) - 1;
    }
    return out;
  }
  function packRow(values, depth, outSize) {
    if (depth < 1 || depth > 16) fail("invalid sample depth");
    const out = new Uint8Array(outSize);
    const limit = 1 << depth;
    let acc = 0;
    let used = 0;
    let p = 0;
    for (let i = 0; i < values.length; ++i) {
      const v = values[i];
      if (v >= limit) fail("sample value out of range");
      acc = acc << depth | v;
      used += depth;
      while (used >= 8) {
        used -= 8;
        out[p++] = acc >>> used & 255;
        acc &= (1 << used) - 1;
      }
    }
    if (used) out[p] = acc << 8 - used & 255;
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
  function reverseFilters(filtered, rowBytes, height, method) {
    if (method > 4) fail("invalid filter method");
    if (rowBytes === 0 || height === 0) fail("empty image");
    if (rowBytes * height !== filtered.length) fail("filtered data length mismatch");
    const out = new Uint8Array(filtered.length);
    for (let y = 0; y < height; ++y) {
      const base = y * rowBytes;
      const prev = y ? (y - 1) * rowBytes : -1;
      for (let x = 0; x < rowBytes; ++x) {
        const a = x ? out[base + x - 1] : 0;
        const b = prev >= 0 ? out[prev + x] : 0;
        const c = prev >= 0 && x ? out[prev + x - 1] : 0;
        let pred = 0;
        if (method === 1) pred = a;
        else if (method === 2) pred = b;
        else if (method === 3) pred = a + b >> 1;
        else if (method === 4) pred = paeth(a, b, c);
        out[base + x] = filtered[base + x] + pred & 255;
      }
    }
    return out;
  }
  function scaleUp(value, depth) {
    const max = (1 << depth) - 1;
    if (max === 0) return 0;
    return Math.floor((value * 255 + Math.floor(max / 2)) / max);
  }
  function halfToAlpha(bits) {
    const sign = (bits & 32768) >>> 15;
    const exp = bits >>> 10 & 31;
    const mant = bits & 1023;
    let value;
    if (exp === 0) value = mant / 1024 * Math.pow(2, -14);
    else if (exp === 31) value = mant ? NaN : Infinity;
    else value = (1 + mant / 1024) * Math.pow(2, exp - 15);
    if (sign) value = -value;
    return floatToAlpha(value);
  }
  function floatBitsToAlpha(bits) {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint32(0, bits >>> 0, false);
    return floatToAlpha(view.getFloat32(0, false));
  }
  function floatToAlpha(value) {
    if (!(value > 0)) return 0;
    if (value >= 1) return 255;
    return Math.round(value * 255);
  }

  // ../codec-lib/src/algorithms.js
  var ALGORITHM_NAMES = {
    5: "CTX_ARITH",
    8: "ALPHA_PLANE_CTX"
  };
  var BinaryModel = class {
    constructor() {
      this.n0 = 1;
      this.n1 = 1;
    }
    prob0() {
      const total = this.n0 + this.n1;
      let p = Math.floor(this.n0 * 65536 / total);
      if (p < 1) p = 1;
      if (p > 65535) p = 65535;
      return p;
    }
    update(bit) {
      if (bit) ++this.n1;
      else ++this.n0;
      if (this.n0 + this.n1 > 65536) {
        this.n0 = (this.n0 >>> 1 | 1) >>> 0;
        this.n1 = (this.n1 >>> 1 | 1) >>> 0;
      }
    }
  };
  var RangeDecoder = class {
    constructor(data) {
      this.data = data;
      this.code = 0;
      for (let i = 0; i < 4; ++i) {
        const b = i < data.length ? data[i] : 0;
        this.code = (this.code << 8 | b) >>> 0;
      }
      this.bitPos = 32;
      this.low = 0;
      this.high = 4294967295;
    }
    nextBit() {
      const byteIndex = this.bitPos / 8 | 0;
      const byte = byteIndex < this.data.length ? this.data[byteIndex] : 0;
      const bit = byte >>> 7 - (this.bitPos & 7) & 1;
      ++this.bitPos;
      return bit;
    }
    decodeBit(model) {
      const range = this.high - this.low + 1;
      const p0 = model.prob0();
      const split = Math.floor(range * p0 / 65536);
      const boundary = this.low + split;
      let bit;
      if (this.code < boundary) {
        bit = 0;
        this.high = boundary - 1 >>> 0;
      } else {
        bit = 1;
        this.low = boundary >>> 0;
      }
      for (; ; ) {
        if (this.high < 2147483648) {
        } else if (this.low >= 2147483648) {
          this.code = this.code - 2147483648 >>> 0;
          this.low = this.low - 2147483648 >>> 0;
          this.high = this.high - 2147483648 >>> 0;
        } else if (this.low >= 1073741824 && this.high < 3221225472) {
          this.code = this.code - 1073741824 >>> 0;
          this.low = this.low - 1073741824 >>> 0;
          this.high = this.high - 1073741824 >>> 0;
        } else {
          break;
        }
        this.low = this.low << 1 >>> 0;
        this.high = (this.high << 1 | 1) >>> 0;
        this.code = (this.code << 1 | this.nextBit()) >>> 0;
      }
      model.update(bit);
      return bit;
    }
  };
  function makeModels(n) {
    return Array.from({ length: n }, () => new BinaryModel());
  }
  function decodeCtxArith(input, ctx, expectedSize) {
    const rowBytes = ctx.rowBytes;
    if (input.length < 4 || rowBytes === 0 || rowBytes * ctx.height !== expectedSize)
      fail("CTX_ARITH: invalid input or expected size");
    const out = new Uint8Array(expectedSize);
    const directColor = ctx.colorModel === 1 && ctx.layer === 0;
    if (ctx.depth >= 1 && ctx.depth <= 16) {
      const samples = ctx.width * (directColor ? 3 : 1);
      const padModel = 16 * 4;
      const models2 = makeModels(padModel + 1);
      const dec2 = new RangeDecoder(input);
      const cur = new Uint16Array(samples);
      const prev = new Uint16Array(samples);
      const padBits = rowBytes * 8 - samples * ctx.depth;
      for (let y = 0; y < ctx.height; ++y) {
        for (let i = 0; i < samples; ++i) {
          const a = directColor ? i >= 3 ? cur[i - 3] : 0 : i ? cur[i - 1] : 0;
          const b = prev[i];
          let v = 0;
          for (let bit = ctx.depth - 1; bit >= 0; --bit) {
            const m = bit * 4 + (a >>> bit & 1) * 2 + (b >>> bit & 1);
            v |= dec2.decodeBit(models2[m]) << bit;
          }
          cur[i] = v;
        }
        out.set(packRow(cur, ctx.depth, rowBytes), y * rowBytes);
        const tail = y * rowBytes + rowBytes - 1;
        for (let i = 0; i < padBits; ++i) out[tail] |= dec2.decodeBit(models2[padModel]) << i;
        prev.set(cur);
      }
      return out;
    }
    const models = makeModels(8 * 4 * 2);
    const dec = new RangeDecoder(input);
    for (let y = 0; y < ctx.height; ++y) {
      const base = y * rowBytes;
      const prev = y ? (y - 1) * rowBytes : -1;
      for (let x = 0; x < rowBytes; ++x) {
        const a = x ? out[base + x - 1] : 0;
        const b = prev >= 0 ? out[prev + x] : 0;
        for (let bit = 7; bit >= 0; --bit) {
          const m = bit * 4 + (a >>> bit & 1) * 2 + (b >>> bit & 1);
          out[base + x] |= dec.decodeBit(models[m]) << bit;
        }
      }
    }
    return out;
  }
  function contextId(radius, plane, higher2, leftBit, topBit, diagLeft, diagRight) {
    if (radius === 0)
      return plane * 32 + higher2 * 4 + (leftBit | topBit << 1);
    return plane * 32 + higher2 * 4 + (leftBit | topBit << 1 | diagLeft << 2 | diagRight << 3);
  }
  function decodeAlphaPlane(input, params, ctx, expectedSize) {
    const jointColor = ctx.layer === 0 && !!ctx.jointPalette;
    if (ctx.layer !== 1 && !jointColor || ctx.colorModel !== 0 || ctx.depth < 1 || ctx.depth > 16)
      fail("ALPHA_PLANE_CTX: valid only for INDEXED alpha or joint color layers");
    const radius = params.length >= 1 ? params[0] : 1;
    if (radius > 1) fail("ALPHA_PLANE_CTX: invalid context_radius");
    const rowBytes = ceilDiv(ctx.width * ctx.depth, 8);
    if (input.length < 4 || rowBytes * ctx.height !== expectedSize)
      fail("ALPHA_PLANE_CTX: invalid input or expected size");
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
          const higher2 = plane === 0 ? 0 : v >>> depth - plane & 3;
          const leftBit = x ? rows[idx - 1] >>> shift & 1 : 0;
          const topBit = y ? rows[idx - width] >>> shift & 1 : 0;
          const dl = y && x ? rows[idx - width - 1] >>> shift & 1 : 0;
          const dr = y && x + 1 < width ? rows[idx - width + 1] >>> shift & 1 : 0;
          const m = contextId(radius, plane, higher2, leftBit, topBit, dl, dr);
          if (m >= models.length) fail("ALPHA_PLANE_CTX: context overflow");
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
  function decodeStage(algorithmId, input, params, ctx, expectedSize) {
    switch (algorithmId) {
      case 5:
        return decodeCtxArith(input, ctx, expectedSize);
      case 8:
        return decodeAlphaPlane(input, params, ctx, expectedSize);
      default:
        fail(`unknown algorithm id 0x${algorithmId.toString(16)}`);
    }
  }
  function isKnownAlgorithm(algorithmId) {
    return Object.prototype.hasOwnProperty.call(ALGORITHM_NAMES, algorithmId);
  }

  // ../codec-lib/src/decoder.js
  var SIGNATURE = [165, 86, 65, 68, 71, 13, 10, 26, 10];
  var ID_RGB_PLT = 0;
  var ID_RGB_LYR = 1;
  var ID_ALF_PLT = 2;
  var ID_ALF_LYR = 3;
  var ID_IEND = 4;
  var MAX_CHUNK = 2147483647;
  var MAX_RAW_SIZE = 1 << 30;
  var MAX_PIXELS = 1 << 30;
  var COLOR_ENTRY_BYTES = { 0: 3, 1: 4, 2: 3, 3: 4, 4: 1, 5: 2, 6: 6, 7: 8 };
  var ALPHA_ENTRY_BYTES = { 0: 2, 1: 1, 2: 2, 3: 4 };
  function toBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (input && typeof input.byteLength === "number" && ArrayBuffer.isView(input))
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    fail("input must be an ArrayBuffer or Uint8Array");
  }
  function readColorEntry(r, format) {
    switch (format) {
      case 0:
        return [r.u8(), r.u8(), r.u8(), 255];
      case 1:
        return [r.u8(), r.u8(), r.u8(), r.u8()];
      case 2: {
        const b = r.u8(), g = r.u8(), red = r.u8();
        return [red, g, b, 255];
      }
      case 3: {
        const b = r.u8(), g = r.u8(), red = r.u8(), a = r.u8();
        return [red, g, b, a];
      }
      case 4: {
        const l = r.u8();
        return [l, l, l, 255];
      }
      case 5: {
        const l = r.u16() >>> 8;
        return [l, l, l, 255];
      }
      case 6:
        return [r.u16() >>> 8, r.u16() >>> 8, r.u16() >>> 8, 255];
      case 7:
        return [r.u16() >>> 8, r.u16() >>> 8, r.u16() >>> 8, r.u16() >>> 8];
      default:
        fail("unsupported color_format");
    }
  }
  function readAlphaEntry(r, format) {
    switch (format) {
      case 0:
        return r.u16() >>> 8;
      case 1:
        return r.u8();
      case 2:
        return halfToAlpha(r.u16());
      case 3:
        return floatBitsToAlpha(r.u32());
      default:
        fail("unsupported alpha_format");
    }
  }
  function depthForPaletteCount(n, layerExists) {
    if (n <= 1) return layerExists ? 1 : 0;
    let d = 0;
    while (d < 16 && 1 << d < n) ++d;
    return d;
  }
  function parseHeader(file) {
    if (file.length < 12) fail("file shorter than header");
    for (let i = 0; i < 9; ++i) if (file[i] !== SIGNATURE[i]) fail("bad signature");
    const headerSize = file[11] << 8 | file[12];
    const h = {
      headerSize,
      versionMinor: file[10],
      compact: false,
      legacyHeader: false,
      colorDepth: file[13],
      alphaDepth: file[14],
      colorFormat: file[15],
      alphaFormat: file[16],
      flags: file[18] << 8 | file[19],
      width: file[20] * 16777216 + (file[21] << 16) + (file[22] << 8) + file[23],
      height: file[24] * 16777216 + (file[25] << 16) + (file[26] << 8) + file[27]
    };
    if (headerSize === 36) {
      if (file.length < 36) fail("file shorter than 36-byte header");
      if (h.versionMinor > 1) fail("unsupported version_minor");
      h.compact = h.versionMinor >= 1;
      const storedCrc = file[32] << 24 | file[33] << 16 | file[34] << 8 | file[35];
      if (crc32(file, 0, 32) !== storedCrc >>> 0) fail("header CRC mismatch");
      h.colorScheme = file[28];
      h.alphaScheme = file[29];
      h.colorModel = file[30];
      if (file[31] !== 0) fail("reserved header byte must be 0");
    } else if (headerSize >= 52) {
      h.legacyHeader = true;
      if (file.length < 52) fail("file shorter than 52-byte header");
      const storedCrc = file[48] << 24 | file[49] << 16 | file[50] << 8 | file[51];
      if (crc32(file, 0, 48) !== storedCrc >>> 0) fail("header CRC mismatch");
      h.colorScheme = file[44];
      h.alphaScheme = file[45];
      h.colorModel = file[46];
      if (file[47] !== 0) fail("reserved header byte must be 0");
    } else {
      fail("unsupported header_size");
    }
    if (file.length < headerSize) fail("file shorter than header_size");
    if (file[9] !== 1) fail("unsupported version_major");
    if (file[17] !== 0) fail("interlace_method must be 0");
    if (h.width === 0 || h.height === 0 || h.width * h.height > MAX_PIXELS) fail("invalid image dimensions");
    if (h.flags & 65480) fail("reserved flag bits must be 0");
    if (h.colorModel > 1) fail("invalid color_model");
    h.jointPalette = (h.flags & 32) !== 0;
    if (h.jointPalette) {
      if (h.colorModel !== 0) fail("JOINT_PALETTE requires INDEXED");
      if (h.alphaDepth !== 0) fail("JOINT_PALETTE requires alpha_depth=0");
      if (![1, 3, 7].includes(h.colorFormat)) fail("JOINT_PALETTE requires an alpha-bearing color_format");
      if (h.alphaScheme !== 0) fail("JOINT_PALETTE requires alpha scheme S0");
      if (!(h.flags & 2)) fail("JOINT_PALETTE requires HAS_ALPHA");
    }
    if (h.colorModel === 0) {
      if (h.colorDepth > 16 || h.alphaDepth > 16) fail("INDEXED depth must be <= 16");
      if (!(h.colorFormat in COLOR_ENTRY_BYTES)) fail("unsupported color_format");
      if (h.alphaDepth && !(h.alphaFormat in ALPHA_ENTRY_BYTES)) fail("unsupported alpha_format");
    } else {
      if (h.colorDepth === 0 || h.colorDepth > 16 || h.alphaDepth > 16) fail("invalid NON_INDEXED depth");
      if (h.colorFormat || h.alphaFormat || h.flags & 4)
        fail("NON_INDEXED header constraint violated");
    }
    const supported = (s) => s === 0 || s === 4 || s === 8 || s === 255;
    if (!supported(h.colorScheme) || !supported(h.alphaScheme)) fail("unsupported scheme id");
    if (h.alphaDepth === 0 && h.alphaScheme !== 0) fail("alpha_depth=0 requires alpha scheme S0");
    if (h.colorModel === 0 && h.colorDepth === 0 && h.colorScheme !== 0)
      fail("color_depth=0 requires color scheme S0");
    return h;
  }
  function expectedCriticalChunks(h) {
    const indexed = h.colorModel === 0;
    const expected = [];
    if (h.flags & 1) {
      if (h.alphaDepth) expected.push(indexed ? ID_ALF_PLT : ID_ALF_LYR);
      if (indexed && h.alphaDepth) expected.push(ID_ALF_LYR);
      if (indexed) expected.push(ID_RGB_PLT);
      if (indexed ? h.colorDepth > 0 : true) expected.push(ID_RGB_LYR);
    } else {
      if (indexed) expected.push(ID_RGB_PLT);
      if (indexed ? h.colorDepth > 0 : true) expected.push(ID_RGB_LYR);
      if (h.alphaDepth) {
        if (indexed) expected.push(ID_ALF_PLT);
        expected.push(ID_ALF_LYR);
      }
    }
    return expected;
  }
  function readChunks(file, offset, warnings) {
    let pos = offset;
    let ended = false;
    const critical = [];
    const auxiliary = [];
    while (pos < file.length) {
      const r = new ByteReader(file);
      r.pos = pos;
      const length = r.u32();
      const id = r.u8();
      if (length > MAX_CHUNK || !r.left(length)) fail("invalid or truncated chunk length");
      const data = r.bytesOf(length);
      const storedCrc = r.u32();
      pos = r.pos;
      const digest = new Uint8Array(length + 1);
      digest[0] = id;
      digest.set(data, 1);
      const crcOk = crc32(digest) === storedCrc;
      if (id <= 127) {
        if (!crcOk) fail("critical chunk CRC mismatch");
        if (id > ID_IEND) fail("unknown critical chunk");
        if (ended) fail("data after IEND");
        if (id === ID_IEND) {
          if (length !== 0) fail("IEND must be empty");
          ended = true;
        } else {
          critical.push({ id, data });
        }
      } else {
        if (!crcOk) warnings.push("auxiliary chunk CRC mismatch");
        auxiliary.push({ id, data, crcOk });
      }
    }
    if (!ended) fail("missing IEND");
    return { critical, auxiliary };
  }
  function parseLayer(data, compact, customStages) {
    const r = new ByteReader(data);
    let rawSize;
    let filter;
    const stages = [];
    if (compact) {
      rawSize = r.u32();
      filter = r.u8();
      if (customStages) {
        const stageCount = r.u8();
        for (let i = 0; i < stageCount; ++i) {
          const algorithmId = r.u8();
          const paramsLen = r.u16();
          const params = r.bytesOf(paramsLen);
          const compressedSize = r.u32();
          if (!isKnownAlgorithm(algorithmId)) fail("LayerData: unknown algorithm id");
          stages.push({ algorithmId, params, compressedSize });
        }
      }
    } else {
      rawSize = r.u64();
      r.u16();
      filter = r.u8();
      const stageCount = r.u8();
      for (let i = 0; i < stageCount; ++i) {
        const algorithmId = r.u8();
        const paramsLen = r.u16();
        const params = r.bytesOf(paramsLen);
        const compressedSize = r.u64();
        if (!isKnownAlgorithm(algorithmId)) fail("LayerData: unknown algorithm id");
        stages.push({ algorithmId, params, compressedSize });
      }
    }
    if (filter > 4) fail("LayerData: invalid filter_method");
    const finalBlob = data.subarray(r.pos);
    const expectedFinal = stages.length ? stages[stages.length - 1].compressedSize : rawSize;
    if (stages.length || !compact) {
      if (finalBlob.length !== expectedFinal) fail("LayerData: final_blob length mismatch");
    }
    if (rawSize > MAX_RAW_SIZE) fail("LayerData: raw_size exceeds implementation limit");
    return { rawSize, filter, stages, finalBlob };
  }
  function defaultStageParams(algorithmId) {
    if (algorithmId === 5) return new Uint8Array([8, 32, 0, 0]);
    if (algorithmId === 8) return new Uint8Array([1, 0, 0, 0]);
    return new Uint8Array(0);
  }
  function deriveStages(schemeId, colorModel, layerIndex, depth, jointPalette, finalSize) {
    const ids = expandScheme(schemeId, colorModel, layerIndex, depth, jointPalette);
    if (!ids) return null;
    return ids.map((id) => ({ algorithmId: id, params: defaultStageParams(id), compressedSize: finalSize }));
  }
  function expandScheme(schemeId, colorModel, layerIndex, depth, jointPalette) {
    const indexed = colorModel === 0;
    const color = layerIndex === 0;
    switch (schemeId) {
      case 0:
        return [];
      case 4:
        return [5];
      case 8:
        if (!indexed || color && !jointPalette) fail("S8 is INDEXED alpha or joint color only");
        if (depth === 0) fail("S8 requires depth > 0");
        return [8];
      case 255:
        return null;
      // CUSTOM: follow the file's stage descriptors
      default:
        fail("unsupported scheme id");
    }
  }
  function decodeLayerPipeline(layer, scheme, compact, ctx, warnings) {
    if (compact && scheme !== 255) {
      layer.stages = deriveStages(
        scheme,
        ctx.colorModel,
        ctx.layer,
        ctx.depth,
        ctx.jointPalette,
        layer.finalBlob.length
      ) || [];
    } else if (!compact && scheme !== 255) {
      const expected = expandScheme(scheme, ctx.colorModel, ctx.layer, ctx.depth, ctx.jointPalette);
      const actual = layer.stages.map((s) => s.algorithmId);
      if (expected && (expected.length !== actual.length || expected.some((v, i) => v !== actual[i])))
        warnings.push("official scheme stage list differs from file stages");
    }
    if (scheme === 8 && layer.filter !== 0) fail("S8 requires filter_method=0");
    if (layer.rawSize === 0 && layer.stages.length === 0) return new Uint8Array(0);
    let current = layer.finalBlob;
    for (let i = layer.stages.length; i-- > 0; ) {
      const stage = layer.stages[i];
      const expectedLen = i === 0 ? layer.rawSize : layer.stages[i - 1].compressedSize;
      try {
        current = decodeStage(stage.algorithmId, current, stage.params, ctx, expectedLen);
      } catch (error) {
        if (error instanceof VadgError) fail(`stage ${ALGORITHM_NAMES[stage.algorithmId] || "UNKNOWN"}: ${error.message}`);
        throw error;
      }
    }
    if (current.length !== layer.rawSize) fail("layer output size mismatch");
    return reverseFilters(current, ctx.rowBytes, ctx.height, layer.filter);
  }
  function concatenateLayers(critical) {
    let lastId = 255;
    let seenLayers = 0;
    let colorBytes = new Uint8Array(0);
    let alphaBytes = new Uint8Array(0);
    const append = (target, data) => {
      const out = new Uint8Array(target.length + data.length);
      out.set(target, 0);
      out.set(data, target.length);
      return out;
    };
    for (const chunk of critical) {
      let target = null;
      if (chunk.id === ID_RGB_LYR || chunk.id === ID_ALF_LYR) {
        const bit = chunk.id === ID_RGB_LYR ? 1 : 2;
        if (seenLayers & bit && lastId !== chunk.id) fail("layer segments are not consecutive");
        seenLayers |= bit;
        target = chunk.id === ID_RGB_LYR ? "color" : "alpha";
      }
      if (target === "color") colorBytes = append(colorBytes, chunk.data);
      if (target === "alpha") alphaBytes = append(alphaBytes, chunk.data);
      lastId = chunk.id;
    }
    return { colorBytes, alphaBytes };
  }
  function readPalettes(critical, h) {
    let colorPalette = null;
    let alphaPalette = null;
    let colorCount = 0;
    let alphaCount = 0;
    for (const chunk of critical) {
      if (chunk.id === ID_RGB_PLT) {
        const b = COLOR_ENTRY_BYTES[h.colorFormat];
        if (!b || chunk.data.length % b !== 0) fail("RGB_PLT length not a multiple of entry size");
        colorCount = chunk.data.length / b;
        if (colorCount < 1 || colorCount > 1 << h.colorDepth || depthForPaletteCount(colorCount, false) !== h.colorDepth)
          fail("RGB_PLT count/depth mismatch");
        const r = new ByteReader(chunk.data);
        colorPalette = [];
        for (let i = 0; i < colorCount; ++i) colorPalette.push(readColorEntry(r, h.colorFormat));
      } else if (chunk.id === ID_ALF_PLT) {
        const b = ALPHA_ENTRY_BYTES[h.alphaFormat];
        if (!b || chunk.data.length % b !== 0) fail("ALF_PLT length not a multiple of entry size");
        alphaCount = chunk.data.length / b;
        if (alphaCount < 1 || alphaCount > 1 << h.alphaDepth || depthForPaletteCount(alphaCount, true) !== h.alphaDepth)
          fail("ALF_PLT count/depth mismatch");
        const r = new ByteReader(chunk.data);
        alphaPalette = [];
        for (let i = 0; i < alphaCount; ++i) alphaPalette.push(readAlphaEntry(r, h.alphaFormat));
      }
    }
    return { colorPalette, alphaPalette, colorCount, alphaCount };
  }
  function sameIds(actual, expected) {
    return actual.length === expected.length && actual.every((v, i) => v === expected[i]);
  }
  function decodeVadgCore(input) {
    const file = toBytes(input);
    const h = parseHeader(file);
    const warnings = [];
    const { critical } = readChunks(file, h.headerSize, warnings);
    if (!sameIds(critical.map((c) => c.id), expectedCriticalChunks(h)))
      fail("critical chunk set/order mismatch");
    const { colorBytes, alphaBytes } = concatenateLayers(critical);
    const { colorPalette, alphaPalette } = readPalettes(critical, h);
    let colorLayer = null;
    let alphaLayer = null;
    if (colorBytes.length) colorLayer = parseLayer(colorBytes, h.compact, h.colorScheme === 255);
    if (h.alphaDepth && alphaBytes.length) alphaLayer = parseLayer(alphaBytes, h.compact, h.alphaScheme === 255);
    const indexed = h.colorModel === 0;
    const colorRowBytes = indexed ? ceilDiv(h.width * h.colorDepth, 8) : ceilDiv(h.width * 3 * h.colorDepth, 8);
    const alphaRowBytes = ceilDiv(h.width * h.alphaDepth, 8);
    if (!(indexed && h.colorDepth === 0) && !colorLayer) fail("missing RGB_LYR data");
    if (h.alphaDepth && !alphaLayer) fail("missing ALF_LYR data");
    const baseCtx = {
      width: h.width,
      height: h.height,
      colorModel: h.colorModel,
      colorFormat: h.colorFormat,
      alphaFormat: h.alphaFormat,
      jointPalette: h.jointPalette
    };
    let colorData = new Uint8Array(0);
    let alphaData = new Uint8Array(0);
    if (!(indexed && h.colorDepth === 0)) {
      colorData = decodeLayerPipeline(
        colorLayer,
        h.colorScheme,
        h.compact,
        { ...baseCtx, layer: 0, depth: h.colorDepth, rowBytes: colorRowBytes },
        warnings
      );
    }
    if (h.alphaDepth) {
      alphaData = decodeLayerPipeline(
        alphaLayer,
        h.alphaScheme,
        h.compact,
        { ...baseCtx, layer: 1, depth: h.alphaDepth, rowBytes: alphaRowBytes },
        warnings
      );
    }
    const pixels = h.width * h.height;
    const rgba = new Uint8ClampedArray(pixels * 4);
    const colorVals = new Uint16Array(h.width * (indexed ? 1 : 3));
    const alphaVals = new Uint16Array(h.width);
    const colorIndices = indexed ? new Uint16Array(pixels) : null;
    const alphaIndices = h.alphaDepth ? new Uint16Array(pixels) : null;
    const colorMax = h.colorDepth ? (1 << h.colorDepth) - 1 : 0;
    const alphaMax = h.alphaDepth ? (1 << h.alphaDepth) - 1 : 0;
    const premultiplied = indexed && (h.flags & 4) !== 0;
    for (let y = 0; y < h.height; ++y) {
      if (!(indexed && h.colorDepth === 0)) {
        const row = colorData.subarray(y * colorRowBytes, (y + 1) * colorRowBytes);
        unpackRow(row, indexed ? h.width : h.width * 3, h.colorDepth, colorVals);
      }
      if (h.alphaDepth) {
        const row = alphaData.subarray(y * alphaRowBytes, (y + 1) * alphaRowBytes);
        unpackRow(row, h.width, h.alphaDepth, alphaVals);
      }
      for (let x = 0; x < h.width; ++x) {
        const dst = (y * h.width + x) * 4;
        const pixel = y * h.width + x;
        let alpha = 255;
        if (indexed) {
          let c = 0;
          if (h.colorDepth > 0) {
            c = colorVals[x];
            if (c > colorMax) fail("color index bit range");
          }
          colorIndices[pixel] = c;
          if (!colorPalette || c >= colorPalette.length) fail("color index out of range");
          let [red, green, blue, paletteAlpha] = colorPalette[c];
          if (premultiplied && paletteAlpha) {
            red = Math.min(255, Math.floor((red * 255 + Math.floor(paletteAlpha / 2)) / paletteAlpha));
            green = Math.min(255, Math.floor((green * 255 + Math.floor(paletteAlpha / 2)) / paletteAlpha));
            blue = Math.min(255, Math.floor((blue * 255 + Math.floor(paletteAlpha / 2)) / paletteAlpha));
          }
          rgba[dst] = red;
          rgba[dst + 1] = green;
          rgba[dst + 2] = blue;
          if (h.alphaDepth === 0) alpha = paletteAlpha;
        } else {
          const red = colorVals[x * 3];
          const green = colorVals[x * 3 + 1];
          const blue = colorVals[x * 3 + 2];
          if (red > colorMax || green > colorMax || blue > colorMax) fail("DIRECT sample out of range");
          rgba[dst] = scaleUp(red, h.colorDepth);
          rgba[dst + 1] = scaleUp(green, h.colorDepth);
          rgba[dst + 2] = scaleUp(blue, h.colorDepth);
        }
        if (h.alphaDepth) {
          const a = alphaVals[x];
          if (a > alphaMax) fail("alpha index/sample bit range");
          alphaIndices[pixel] = a;
          if (indexed) {
            if (!alphaPalette || a >= alphaPalette.length) fail("alpha index out of range");
            alpha = alphaPalette[a];
          } else {
            alpha = scaleUp(a, h.alphaDepth);
          }
        }
        rgba[dst + 3] = alpha;
      }
    }
    return {
      width: h.width,
      height: h.height,
      rgba,
      colorModel: h.colorModel,
      colorDepth: h.colorDepth,
      alphaDepth: h.alphaDepth,
      colorFormat: h.colorFormat,
      alphaFormat: h.alphaFormat,
      colorScheme: h.colorScheme,
      alphaScheme: h.alphaScheme,
      jointPalette: h.jointPalette,
      colorLossy: (h.flags & 16) !== 0,
      colorIndices,
      alphaIndices,
      colorPalette,
      alphaPalette,
      warnings
    };
  }

  // ../codec-lib/index.js
  function decodeVadg(input) {
    return decodeVadgCore(input);
  }
  function resolveCanvas(target) {
    let canvas2 = target;
    if (typeof canvas2 === "string") {
      if (typeof document === "undefined" || typeof document.querySelector !== "function") {
        throw new VadgError("a DOM document is required to resolve a canvas selector");
      }
      canvas2 = document.querySelector(canvas2);
      if (!canvas2) throw new VadgError(`canvas not found: ${target}`);
    }
    if (!canvas2 || typeof canvas2.getContext !== "function") {
      throw new VadgError("expected a <canvas> element or a CSS selector");
    }
    return canvas2;
  }
  function paint(canvas2, image) {
    if (typeof ImageData === "undefined") {
      throw new VadgError("ImageData is not available in this environment");
    }
    canvas2.width = image.width;
    canvas2.height = image.height;
    const context = canvas2.getContext("2d");
    if (!context) throw new VadgError("2D canvas context is not available");
    context.clearRect(0, 0, image.width, image.height);
    context.putImageData(new ImageData(image.rgba, image.width, image.height), 0, 0);
  }
  async function readSource(source, options) {
    if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return source;
    if (source && typeof source.arrayBuffer === "function") return source.arrayBuffer();
    if (typeof source === "string" || typeof URL !== "undefined" && source instanceof URL) {
      const fetchImpl = options.fetch || (typeof fetch === "function" ? fetch : null);
      if (!fetchImpl) throw new VadgError("fetch is not available; pass bytes instead of a URL");
      const response = await fetchImpl(source, options.fetchOptions);
      if (!response.ok) {
        throw new VadgError(`fetch failed: HTTP ${response.status} for ${source}`);
      }
      return response.arrayBuffer();
    }
    throw new VadgError("expected a URL string, Blob/File, ArrayBuffer or Uint8Array");
  }
  async function render(canvas2, url, options = {}) {
    const target = resolveCanvas(canvas2);
    const bytes = await readSource(url, options);
    const image = decodeVadg(bytes);
    paint(target, image);
    return image;
  }
  function drawVadgToCanvas(input, canvas2) {
    let target = canvas2;
    if (target == null) {
      if (typeof document === "undefined" || typeof document.createElement !== "function") {
        throw new VadgError("no canvas provided and document is not available");
      }
      target = document.createElement("canvas");
    } else {
      target = resolveCanvas(target);
    }
    const image = decodeVadg(input);
    paint(target, image);
    return target;
  }
  async function vadgToPngBlob(input) {
    const canvas2 = document.createElement("canvas");
    drawVadgToCanvas(input, canvas2);
    if (typeof canvas2.convertToBlob === "function") return canvas2.convertToBlob({ type: "image/png" });
    return new Promise((resolve, reject) => {
      canvas2.toBlob((blob) => blob ? resolve(blob) : reject(new Error("PNG encoding failed")), "image/png");
    });
  }

  // ../codec-lib/src/encoder.js
  var SIGNATURE2 = [165, 86, 65, 68, 71, 13, 10, 26, 10];
  var ID_RGB_PLT2 = 0;
  var ID_RGB_LYR2 = 1;
  var ID_ALF_PLT2 = 2;
  var ID_ALF_LYR2 = 3;
  var ID_IEND2 = 4;
  var FLAG_JOINT_PALETTE = 32;
  var CF_RGBA8 = 1;
  var SCHEMES = Object.freeze({
    NONE: 0,
    CTX_ARITH: 4,
    ALPHA_PLANE_CTX: 8
  });
  var PALETTE_METHODS = Object.freeze({
    ADAPTIVE: 0,
    // median cut
    SELECTIVE: 1,
    // frequency first (most used colors)
    PERCEPTUAL: 2,
    // perceptual-weighted median cut (0.30/0.59/0.11)
    DITHER: 3
    // adaptive palette + Floyd-Steinberg dithering
  });
  var JOINT_PALETTE_METHODS = Object.freeze({
    CUSTOM: 4,
    ADAPTIVE: PALETTE_METHODS.ADAPTIVE,
    SELECTIVE: PALETTE_METHODS.SELECTIVE,
    PERCEPTUAL: PALETTE_METHODS.PERCEPTUAL,
    DITHER: PALETTE_METHODS.DITHER
  });
  function scaleDown(value, depth) {
    const max = (1 << depth) - 1;
    return Math.floor((value * max + 127) / 255);
  }
  function scaleUp2(value, depth) {
    const max = (1 << depth) - 1;
    return Math.floor((value * 255 + Math.floor(max / 2)) / max);
  }
  var ByteWriter = class {
    constructor() {
      this.bytes = [];
    }
    u8(v) {
      this.bytes.push(v & 255);
    }
    u16(v) {
      this.u8(v >>> 8);
      this.u8(v);
    }
    u32(v) {
      this.u8(v >>> 24);
      this.u8(v >>> 16);
      this.u8(v >>> 8);
      this.u8(v);
    }
    u64(v) {
      if (!Number.isSafeInteger(v) || v < 0) fail("u64 out of range");
      this.u32(Math.floor(v / 4294967296));
      this.u32(v % 4294967296);
    }
    raw(bytes) {
      for (let i = 0; i < bytes.length; ++i) this.bytes.push(bytes[i]);
    }
    result() {
      return Uint8Array.from(this.bytes);
    }
  };
  var BinaryModel2 = class {
    constructor() {
      this.n0 = 1;
      this.n1 = 1;
    }
    prob0() {
      const p = Math.floor(this.n0 * 65536 / (this.n0 + this.n1));
      return Math.max(1, Math.min(65535, p));
    }
    update(bit) {
      if (bit) ++this.n1;
      else ++this.n0;
      if (this.n0 + this.n1 > 65536) {
        this.n0 = (this.n0 >>> 1 | 1) >>> 0;
        this.n1 = (this.n1 >>> 1 | 1) >>> 0;
      }
    }
  };
  var RangeEncoder = class {
    constructor() {
      this.out = [];
      this.low = 0;
      this.high = 4294967295;
      this.pending = 0;
      this.bitCount = 0;
    }
    putRawBit(bit) {
      if ((this.bitCount & 7) === 0) this.out.push(0);
      this.out[this.out.length - 1] |= (bit & 1) << 7 - (this.bitCount & 7);
      ++this.bitCount;
    }
    emitBit(bit) {
      this.putRawBit(bit);
      while (this.pending) {
        this.putRawBit(bit ^ 1);
        --this.pending;
      }
    }
    encode(model, bit) {
      const range = this.high - this.low + 1;
      const split = Math.floor(range * model.prob0() / 65536);
      if (bit === 0) this.high = this.low + split - 1 >>> 0;
      else this.low = this.low + split >>> 0;
      for (; ; ) {
        if (this.high < 2147483648) this.emitBit(0);
        else if (this.low >= 2147483648) {
          this.emitBit(1);
          this.low = this.low - 2147483648 >>> 0;
          this.high = this.high - 2147483648 >>> 0;
        } else if (this.low >= 1073741824 && this.high < 3221225472) {
          ++this.pending;
          this.low = this.low - 1073741824 >>> 0;
          this.high = this.high - 1073741824 >>> 0;
        } else break;
        this.low = this.low << 1 >>> 0;
        this.high = (this.high << 1 | 1) >>> 0;
      }
      model.update(bit);
    }
    finish() {
      this.emitBit(this.low < 1073741824 ? 0 : 1);
      this.emitBit(1);
      for (let i = 0; i < 64; ++i) this.putRawBit(0);
      while (this.out.length < 4) this.out.push(0);
      return Uint8Array.from(this.out);
    }
  };
  function makeModels2(n) {
    return Array.from({ length: n }, () => new BinaryModel2());
  }
  function encodeCtxArith(input, ctx) {
    const enc = new RangeEncoder();
    const padModel = 16 * 4;
    const models = makeModels2(padModel + 1);
    const directColor = ctx.colorModel === 1 && ctx.layer === 0;
    const samples = ctx.width * (directColor ? 3 : 1);
    const padBits = ctx.rowBytes * 8 - samples * ctx.depth;
    const cur = new Uint16Array(samples);
    const prev = new Uint16Array(samples);
    for (let y = 0; y < ctx.height; ++y) {
      const row = input.subarray(y * ctx.rowBytes, (y + 1) * ctx.rowBytes);
      unpackRow(row, samples, ctx.depth, cur);
      for (let i = 0; i < samples; ++i) {
        const a = directColor ? i >= 3 ? cur[i - 3] : 0 : i ? cur[i - 1] : 0;
        const b = prev[i];
        for (let bit = ctx.depth - 1; bit >= 0; --bit) {
          const m = bit * 4 + (a >>> bit & 1) * 2 + (b >>> bit & 1);
          enc.encode(models[m], cur[i] >>> bit & 1);
        }
      }
      const tail = row[row.length - 1];
      for (let i = 0; i < padBits; ++i) enc.encode(models[padModel], tail >>> i & 1);
      prev.set(cur);
    }
    return enc.finish();
  }
  function contextId2(radius, plane, higher2, leftBit, topBit, dl, dr) {
    if (radius === 0) return plane * 32 + higher2 * 4 + (leftBit | topBit << 1);
    return plane * 32 + higher2 * 4 + (leftBit | topBit << 1 | dl << 2 | dr << 3);
  }
  function encodeAlphaPlane(input, ctx, radius = 1) {
    const { width, height, depth } = ctx;
    const rows = new Uint16Array(width * height);
    const rowBytes = ceilDiv(width * depth, 8);
    for (let y = 0; y < height; ++y)
      unpackRow(input.subarray(y * rowBytes, (y + 1) * rowBytes), width, depth, rows.subarray(y * width, (y + 1) * width));
    const enc = new RangeEncoder();
    const models = makeModels2(depth * 32);
    for (let plane = 0; plane < depth; ++plane) {
      const shift = depth - 1 - plane;
      for (let y = 0; y < height; ++y) {
        for (let x = 0; x < width; ++x) {
          const idx = y * width + x;
          const v = rows[idx];
          const higher2 = plane === 0 ? 0 : v >>> depth - plane & 3;
          const leftBit = x ? rows[idx - 1] >>> shift & 1 : 0;
          const topBit = y ? rows[idx - width] >>> shift & 1 : 0;
          const dl = y && x ? rows[idx - width - 1] >>> shift & 1 : 0;
          const dr = y && x + 1 < width ? rows[idx - width + 1] >>> shift & 1 : 0;
          enc.encode(models[contextId2(radius, plane, higher2, leftBit, topBit, dl, dr)], v >>> shift & 1);
        }
      }
    }
    return enc.finish();
  }
  function applyFilters(raw, rowBytes, height, method) {
    if (method === 0) return raw;
    const out = new Uint8Array(raw.length);
    for (let y = 0; y < height; ++y) {
      const base = y * rowBytes;
      const prev = y ? (y - 1) * rowBytes : -1;
      for (let x = 0; x < rowBytes; ++x) {
        const left = x ? raw[base + x - 1] : 0;
        const above = prev >= 0 ? raw[prev + x] : 0;
        const upperLeft = prev >= 0 && x ? raw[prev + x - 1] : 0;
        let pred = 0;
        if (method === 1) pred = left;
        else if (method === 2) pred = above;
        else if (method === 3) pred = left + above >> 1;
        else if (method === 4) {
          const p = left + above - upperLeft;
          const pa = Math.abs(p - left), pb = Math.abs(p - above), pc = Math.abs(p - upperLeft);
          pred = pa <= pb && pa <= pc ? left : pb <= pc ? above : upperLeft;
        }
        out[base + x] = raw[base + x] - pred & 255;
      }
    }
    return out;
  }
  function buildLayerOnce(rawPacked, ctx, scheme, filter) {
    const filtered = applyFilters(rawPacked, ctx.rowBytes, ctx.height, filter);
    const stages = [];
    let blob = filtered;
    const pushStage = (id, params, encoded) => {
      stages.push({ id, params, compressedSize: encoded.length });
      blob = encoded;
    };
    if (scheme === SCHEMES.CTX_ARITH) {
      pushStage(5, [8, 32, 0, 0], encodeCtxArith(blob, ctx));
    } else if (scheme === SCHEMES.ALPHA_PLANE_CTX) {
      pushStage(8, [1, 0, 0, 0], encodeAlphaPlane(blob, ctx));
    } else if (scheme !== SCHEMES.NONE) {
      fail(`unsupported scheme 0x${scheme.toString(16)}`);
    }
    const w = new ByteWriter();
    w.u32(filtered.length);
    w.u8(filter);
    w.raw(blob);
    return w.result();
  }
  function buildLayer(rawPacked, ctx, scheme, filter) {
    return buildLayerOnce(rawPacked, ctx, scheme, filter);
  }
  function writeChunk(w, id, data) {
    w.u32(data.length);
    w.u8(id);
    w.raw(data);
    const digest = new Uint8Array(data.length + 1);
    digest[0] = id;
    digest.set(data, 1);
    w.u32(crc32(digest));
  }
  function collectSamples(rgba, width, height) {
    const pixels = width * height;
    const step = Math.max(1, Math.floor(pixels / 2e5));
    const counts = /* @__PURE__ */ new Map();
    const entries = [];
    for (let i = 0; i < pixels; i += step) {
      const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
      const key = r << 16 | g << 8 | b;
      let e = counts.get(key);
      if (!e) {
        e = { key, r: 0, g: 0, b: 0, count: 0 };
        counts.set(key, e);
        entries.push(e);
      }
      e.r += r;
      e.g += g;
      e.b += b;
      ++e.count;
    }
    return entries;
  }
  function fillRemainder(out, n) {
    if (!out.length) return out;
    const base = out.slice();
    while (out.length < n) out.push(base[out.length % base.length]);
    return out;
  }
  function spreadBits(v) {
    v = (v | v << 16) & 50331903;
    v = (v | v << 8) & 50393103;
    v = (v | v << 4) & 51130563;
    v = (v | v << 2) & 153391689;
    return v;
  }
  function paletteLocalityKey(key) {
    return spreadBits(key >>> 16 & 255) << 0 | spreadBits(key >>> 8 & 255) << 1 | spreadBits(key & 255) << 2;
  }
  function sortPaletteByLocality(keys) {
    return keys.map((key) => ({ key, order: paletteLocalityKey(key) })).sort((a, b) => a.order - b.order).map((entry) => entry.key);
  }
  function sortJointPaletteByLocality(entries) {
    return entries.map((e) => ({
      e,
      order: paletteLocalityKey(e[0] << 16 | e[1] << 8 | e[2]),
      alpha: e[3]
    })).sort((a, b) => a.order - b.order || a.alpha - b.alpha).map((x) => x.e);
  }
  function medianCutKeys(entries, maxColors, perceptual) {
    if (!entries.length) return [0];
    const target = Math.min(maxColors, 4096);
    const wr = perceptual ? 0.3 : 1, wg = perceptual ? 0.59 : 1, wb = perceptual ? 0.11 : 1;
    const makeBox = (ids) => {
      const box = { ids, weight: 0, rmin: 255, rmax: 0, gmin: 255, gmax: 0, bmin: 255, bmax: 0 };
      for (const id of ids) {
        const e = entries[id];
        box.weight += e.count;
        const r = e.r / e.count, g = e.g / e.count, b = e.b / e.count;
        if (r < box.rmin) box.rmin = r;
        if (r > box.rmax) box.rmax = r;
        if (g < box.gmin) box.gmin = g;
        if (g > box.gmax) box.gmax = g;
        if (b < box.bmin) box.bmin = b;
        if (b > box.bmax) box.bmax = b;
      }
      return box;
    };
    let boxes = [makeBox(entries.map((_, i) => i))];
    while (boxes.length < target) {
      let best = -1, bestScore = -1;
      for (let i = 0; i < boxes.length; ++i) {
        const box2 = boxes[i];
        if (box2.ids.length < 2) continue;
        const score = Math.max((box2.rmax - box2.rmin) * wr, (box2.gmax - box2.gmin) * wg, (box2.bmax - box2.bmin) * wb) * box2.weight;
        if (score > bestScore) {
          bestScore = score;
          best = i;
        }
      }
      if (best < 0) break;
      const box = boxes[best];
      const rr = (box.rmax - box.rmin) * wr, gg = (box.gmax - box.gmin) * wg, bb = (box.bmax - box.bmin) * wb;
      const channel = rr >= gg && rr >= bb ? "r" : gg >= bb ? "g" : "b";
      box.ids.sort((a, b) => entries[a][channel] / entries[a].count - entries[b][channel] / entries[b].count);
      const half = box.weight / 2;
      let acc = 0, cut = 1;
      for (; cut < box.ids.length; ++cut) {
        acc += entries[box.ids[cut - 1]].count;
        if (acc >= half) break;
      }
      if (cut >= box.ids.length) cut = Math.max(1, box.ids.length >> 1);
      const second = makeBox(box.ids.slice(cut));
      box.ids.length = cut;
      Object.assign(box, makeBox(box.ids));
      boxes.push(second);
    }
    const keys = boxes.map((box) => {
      if (!box.weight) return 0;
      let r = 0, g = 0, b = 0;
      for (const id of box.ids) {
        r += entries[id].r;
        g += entries[id].g;
        b += entries[id].b;
      }
      return (Math.round(r / box.weight) << 16 | Math.round(g / box.weight) << 8 | Math.round(b / box.weight)) & 16777215;
    });
    return keys;
  }
  function medianCutJointCombos(entries, maxColors, perceptual) {
    if (!entries.length) return [];
    const target = Math.min(maxColors, entries.length);
    const wr = perceptual ? 0.3 : 1, wg = perceptual ? 0.59 : 1, wb = perceptual ? 0.11 : 1;
    const wa = 3;
    const rOf = (e) => e.key >>> 16 & 255;
    const gOf = (e) => e.key >>> 8 & 255;
    const bOf = (e) => e.key & 255;
    const makeBox = (ids) => {
      const box = { ids, weight: 0, rmin: 255, rmax: 0, gmin: 255, gmax: 0, bmin: 255, bmax: 0, amin: 255, amax: 0 };
      for (const id of ids) {
        const e = entries[id];
        box.weight += e.count;
        const r = rOf(e), g = gOf(e), b = bOf(e), a = e.a;
        if (r < box.rmin) box.rmin = r;
        if (r > box.rmax) box.rmax = r;
        if (g < box.gmin) box.gmin = g;
        if (g > box.gmax) box.gmax = g;
        if (b < box.bmin) box.bmin = b;
        if (b > box.bmax) box.bmax = b;
        if (a < box.amin) box.amin = a;
        if (a > box.amax) box.amax = a;
      }
      return box;
    };
    let boxes = [makeBox(entries.map((_, i) => i))];
    while (boxes.length < target) {
      let best = -1, bestScore = -1;
      for (let i = 0; i < boxes.length; ++i) {
        const box2 = boxes[i];
        if (box2.ids.length < 2) continue;
        const score = Math.max(
          (box2.rmax - box2.rmin) * wr,
          (box2.gmax - box2.gmin) * wg,
          (box2.bmax - box2.bmin) * wb,
          (box2.amax - box2.amin) * wa
        ) * box2.weight;
        if (score > bestScore) {
          bestScore = score;
          best = i;
        }
      }
      if (best < 0) break;
      const box = boxes[best];
      const ranges = [
        (box.rmax - box.rmin) * wr,
        (box.gmax - box.gmin) * wg,
        (box.bmax - box.bmin) * wb,
        (box.amax - box.amin) * wa
      ];
      let channel = 0;
      for (let i = 1; i < ranges.length; ++i) if (ranges[i] > ranges[channel]) channel = i;
      const valueOf = (e) => channel === 0 ? rOf(e) : channel === 1 ? gOf(e) : channel === 2 ? bOf(e) : e.a;
      box.ids.sort((a, b) => valueOf(entries[a]) - valueOf(entries[b]));
      const half = box.weight / 2;
      let acc = 0, cut = 1;
      for (; cut < box.ids.length; ++cut) {
        acc += entries[box.ids[cut - 1]].count;
        if (acc >= half) break;
      }
      if (cut >= box.ids.length) cut = Math.max(1, box.ids.length >> 1);
      const second = makeBox(box.ids.slice(cut));
      box.ids.length = cut;
      Object.assign(box, makeBox(box.ids));
      boxes.push(second);
    }
    return boxes.map((box) => {
      if (!box.ids.length) return entries[0];
      if (box.ids.length === 1) return entries[box.ids[0]];
      let r = 0, g = 0, b = 0, a = 0;
      for (const id of box.ids) {
        const e = entries[id];
        r += rOf(e) * e.count;
        g += gOf(e) * e.count;
        b += bOf(e) * e.count;
        a += e.a * e.count;
      }
      const w = box.weight || 1;
      const centerKey = (Math.round(r / w) << 16 | Math.round(g / w) << 8 | Math.round(b / w)) & 16777215;
      const centerA = Math.round(a / w);
      let best = entries[box.ids[0]], bestDist = Infinity;
      for (const id of box.ids) {
        const e = entries[id];
        const d = perceptualRgbDist2(e.key, centerKey) + wa * (e.a - centerA) * (e.a - centerA);
        if (d < bestDist) {
          bestDist = d;
          best = e;
        }
      }
      return best;
    });
  }
  function paletteKeys(rgba, width, height, depth, method) {
    const maxColors = 1 << depth;
    const entries = collectSamples(rgba, width, height);
    let keys;
    if (!entries.length) {
      keys = [0];
    } else if (entries.length <= maxColors) {
      keys = entries.map((e) => e.key);
    } else if (method === PALETTE_METHODS.SELECTIVE) {
      const sorted = entries.slice().sort((a, b) => b.count - a.count);
      keys = sorted.slice(0, maxColors).map((e) => e.key);
    } else {
      keys = medianCutKeys(entries, maxColors, method === PALETTE_METHODS.PERCEPTUAL);
    }
    return sortPaletteByLocality(keys);
  }
  function clampByte(value) {
    return Math.max(0, Math.min(255, Math.round(Number(value) || 0)));
  }
  function combineToJointPalette(colorPalette, colorIndices, alphaPalette, alphaIndices) {
    const pixels = colorIndices.length;
    const combos = /* @__PURE__ */ new Map();
    for (let i = 0; i < pixels; ++i) {
      const key = colorIndices[i] << 8 | alphaIndices[i];
      combos.set(key, (combos.get(key) || 0) + 1);
    }
    const rgbKeyOf = (c) => {
      const entry = colorPalette[c];
      return entry[0] << 16 | entry[1] << 8 | entry[2];
    };
    const ordered = Array.from(combos.keys()).map((key) => ({ key, c: key >>> 8, a: key & 255 })).sort((x, y) => paletteLocalityKey(rgbKeyOf(x.c)) - paletteLocalityKey(rgbKeyOf(y.c)) || x.a - y.a);
    const palette = ordered.map((e) => [rgbKeyOf(e.c) >>> 16 & 255, rgbKeyOf(e.c) >>> 8 & 255, rgbKeyOf(e.c) & 255, alphaPalette[e.a]]);
    const indexMap = new Map(ordered.map((e, i) => [e.key, i]));
    const indices = new Uint16Array(pixels);
    for (let i = 0; i < pixels; ++i) indices[i] = indexMap.get(colorIndices[i] << 8 | alphaIndices[i]);
    return { palette, indices };
  }
  function buildJointPalette(rgba, width, height, options = {}) {
    const colorDepth = options.colorDepth === void 0 ? 8 : options.colorDepth;
    const alphaDepth = options.alphaDepth === void 0 ? 8 : options.alphaDepth;
    const colorMethod = options.colorPaletteMethod === void 0 ? PALETTE_METHODS.ADAPTIVE : options.colorPaletteMethod;
    const alphaMethod = options.alphaPaletteMethod === void 0 ? PALETTE_METHODS.ADAPTIVE : options.alphaPaletteMethod;
    const cpal = extractColorPalette(rgba, width, height, colorDepth, colorMethod);
    const cidx = quantizeToPalette(rgba, width, height, cpal, colorMethod);
    const apal = extractAlphaPalette(rgba, width, height, alphaDepth, alphaMethod);
    const aidx = quantizeAlphaToPalette(rgba, width, height, apal);
    const colorCompact = compactPaletteByUsage(cpal, cidx).map((key) => [key >>> 16 & 255, key >>> 8 & 255, key & 255]);
    const alphaCompact = compactPaletteByUsage(apal, aidx);
    const combined = combineToJointPalette(colorCompact, cidx, alphaCompact, aidx);
    return { entries: combined.palette, indices: combined.indices };
  }
  function pickAlphaCenters(entries, k, transparentMax) {
    if (!entries.length || k <= 0) return [];
    if (entries.length <= k) return entries.map(([a]) => a);
    const total = entries.reduce((s, [, c]) => s + c, 0) || 1;
    let acc = 0, first = entries[0][0];
    for (const [a, c] of entries) {
      acc += c;
      if (acc >= total / 2) {
        first = a;
        break;
      }
    }
    const centers = [first];
    while (centers.length < k) {
      let best = -1, bestScore = 0;
      for (const [a, c] of entries) {
        let minDist = Infinity;
        for (const center of centers) {
          const d = Math.abs(a - center);
          if (d < minDist) minDist = d;
        }
        const score = c * minDist * minDist;
        if (score > bestScore) {
          bestScore = score;
          best = a;
        }
      }
      if (best < 0) break;
      centers.push(best);
    }
    for (let iter = 0; iter < 4; ++iter) {
      const sums = centers.map(() => ({ s: 0, w: 0 }));
      for (const [a, c] of entries) {
        let bi = 0, bd = Infinity;
        for (let j = 0; j < centers.length; ++j) {
          const d = Math.abs(a - centers[j]);
          if (d < bd) {
            bd = d;
            bi = j;
          }
        }
        sums[bi].s += a * c;
        sums[bi].w += c;
      }
      for (let j = 0; j < centers.length; ++j) {
        if (sums[j].w) centers[j] = Math.max(transparentMax + 1, Math.min(254, Math.round(sums[j].s / sums[j].w)));
      }
    }
    const out = Array.from(new Set(centers));
    while (out.length < k) {
      let best = -1, bestScore = 0;
      for (const [a, c] of entries) {
        if (out.includes(a)) continue;
        let minDist = Infinity;
        for (const center of out) {
          const d = Math.abs(a - center);
          if (d < minDist) minDist = d;
        }
        const score = c * minDist;
        if (score > bestScore) {
          bestScore = score;
          best = a;
        }
      }
      if (best < 0) break;
      out.push(best);
    }
    return out.slice(0, k).sort((a, b) => a - b);
  }
  function perceptualRgbDist2(a, b) {
    const dr = (a >>> 16 & 255) - (b >>> 16 & 255);
    const dg = (a >>> 8 & 255) - (b >>> 8 & 255);
    const db = (a & 255) - (b & 255);
    return 0.3 * dr * dr + 0.59 * dg * dg + 0.11 * db * db;
  }
  function mergeSimilarColors(colorCounts, epsSq, assign) {
    const entries = Array.from(colorCounts, ([key, count]) => ({ key, count })).sort((a, b) => b.count - a.count || a.key - b.key);
    const reps = [];
    for (const e of entries) {
      let hit = -1, best = epsSq;
      for (let i = 0; i < reps.length; ++i) {
        const d = perceptualRgbDist2(e.key, reps[i].key);
        if (d < best) {
          best = d;
          hit = i;
        }
      }
      if (hit >= 0) {
        reps[hit].count += e.count;
        if (assign) assign.set(e.key, reps[hit].key);
      } else {
        reps.push({ key: e.key, count: e.count });
        if (assign) assign.set(e.key, e.key);
      }
    }
    return reps;
  }
  function jointSpaceDist2(c, center, alphaWeight, rgbOnly) {
    return perceptualRgbDist2(c.key, center.key) + (rgbOnly ? 0 : alphaWeight * (c.a - center.a) * (c.a - center.a));
  }
  function pickJointMedoids(combos, k, alphaWeight, frequencyPower, groupOf) {
    if (!combos.length) return [];
    if (combos.length <= k) return combos.slice();
    const centers = [combos[0]];
    const totalKeys = new Set(combos.map((c) => c.key)).size;
    const totalGroups = groupOf ? new Set(combos.map(groupOf)).size : 0;
    const usedKeys = /* @__PURE__ */ new Set([combos[0].key]);
    const usedGroups = groupOf ? /* @__PURE__ */ new Set([groupOf(combos[0])]) : null;
    let phase = groupOf ? totalGroups > 1 ? 1 : totalKeys > 1 ? 2 : 3 : 3;
    const rgbOnly = () => phase === 2;
    const minDist = combos.map((c) => jointSpaceDist2(c, centers[0], alphaWeight, rgbOnly()));
    minDist[0] = 0;
    const refresh = () => {
      for (let i = 0; i < combos.length; ++i) {
        let m = Infinity;
        for (const c of centers) {
          const d = jointSpaceDist2(combos[i], c, alphaWeight, rgbOnly());
          if (d < m) m = d;
        }
        minDist[i] = m;
      }
    };
    while (centers.length < k) {
      let best = -1, bestScore = 0;
      for (let i = 0; i < combos.length; ++i) {
        if (minDist[i] <= 0 || !Number.isFinite(minDist[i])) continue;
        const score = Math.pow(combos[i].count, frequencyPower) * minDist[i];
        if (score > bestScore) {
          bestScore = score;
          best = i;
        }
      }
      if (best < 0) break;
      const chosen = combos[best];
      centers.push(chosen);
      minDist[best] = 0;
      if (phase <= 2) usedKeys.add(chosen.key);
      if (phase === 1) usedGroups.add(groupOf(chosen));
      let advanced = false;
      while (phase <= 2) {
        if (phase === 1 && usedGroups.size < totalGroups) break;
        if (phase === 2 && usedKeys.size < totalKeys) break;
        ++phase;
        advanced = true;
      }
      if (advanced) refresh();
      if (phase <= 2) {
        for (let i = 0; i < combos.length; ++i) {
          if (usedKeys.has(combos[i].key)) minDist[i] = 0;
        }
      }
      if (phase === 1) {
        for (let i = 0; i < combos.length; ++i) {
          if (usedGroups.has(groupOf(combos[i]))) minDist[i] = 0;
        }
      }
      for (let i = 0; i < combos.length; ++i) {
        if (minDist[i] <= 0) continue;
        const d = jointSpaceDist2(combos[i], chosen, alphaWeight, rgbOnly());
        if (d < minDist[i]) minDist[i] = d;
      }
    }
    return centers;
  }
  function jointComboError(e, entries) {
    let best = Infinity;
    for (const en of entries) {
      if (en[3] === 0) continue;
      const dr = e.r - en[0], dg = e.g - en[1], db = e.b - en[2], da = e.a - en[3];
      const d = dr * dr + dg * dg + db * db + 3 * da * da;
      if (d < best) best = d;
    }
    return best;
  }
  function mapJointPixels(rgba, width, height, entries, transparentMax, alphaWeight, dither) {
    const pixels = width * height;
    const indices = new Uint16Array(pixels);
    const nearest = (r, g, b, a) => {
      let best = 0, bestDist = Infinity;
      for (let j = 0; j < entries.length; ++j) {
        const e = entries[j];
        if (e[3] === 0 && a > transparentMax) continue;
        const dr = r - e[0], dg = g - e[1], db = b - e[2], da = a - e[3];
        const dist = dr * dr + dg * dg + db * db + alphaWeight * da * da;
        if (dist < bestDist) {
          bestDist = dist;
          best = j;
        }
      }
      return best;
    };
    const clampChannel = (v) => v < 0 ? 0 : v > 255 ? 255 : v;
    let maxError = 0;
    if (!dither) {
      const cache = /* @__PURE__ */ new Map();
      for (let i = 0; i < pixels; ++i) {
        const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
        const ckey = r << 24 | g << 16 | b << 8 | a;
        let best = cache.get(ckey);
        if (best === void 0) {
          best = nearest(r, g, b, a);
          cache.set(ckey, best);
        }
        indices[i] = best;
        const e = entries[best];
        const err = Math.max(
          Math.abs(r - e[0]),
          Math.abs(g - e[1]),
          Math.abs(b - e[2]),
          Math.abs(a - e[3])
        );
        if (err > maxError) maxError = err;
      }
      return { indices, maxError };
    }
    const error = new Float32Array(pixels * 4);
    for (let y = 0; y < height; ++y) {
      for (let x = 0; x < width; ++x) {
        const p = y * width + x, base = p * 4;
        const r0 = rgba[base], g0 = rgba[base + 1], b0 = rgba[base + 2], a0 = rgba[base + 3];
        const r = clampChannel(r0 + error[base]);
        const g = clampChannel(g0 + error[base + 1]);
        const b = clampChannel(b0 + error[base + 2]);
        const a = clampChannel(a0 + error[base + 3]);
        const best = nearest(r, g, b, a);
        indices[p] = best;
        const e = entries[best];
        const err = Math.max(
          Math.abs(r0 - e[0]),
          Math.abs(g0 - e[1]),
          Math.abs(b0 - e[2]),
          Math.abs(a0 - e[3])
        );
        if (err > maxError) maxError = err;
        const dr = r - e[0], dg = g - e[1], db = b - e[2], da = a - e[3];
        if (x + 1 < width) {
          const right = base + 4;
          error[right] += dr * 7 / 16;
          error[right + 1] += dg * 7 / 16;
          error[right + 2] += db * 7 / 16;
          error[right + 3] += da * 7 / 16;
        }
        if (y + 1 < height) {
          const below = base + width * 4;
          if (x > 0) {
            const left = below - 4;
            error[left] += dr * 3 / 16;
            error[left + 1] += dg * 3 / 16;
            error[left + 2] += db * 3 / 16;
            error[left + 3] += da * 3 / 16;
          }
          error[below] += dr * 5 / 16;
          error[below + 1] += dg * 5 / 16;
          error[below + 2] += db * 5 / 16;
          error[below + 3] += da * 5 / 16;
          if (x + 1 < width) {
            const right = below + 4;
            error[right] += dr / 16;
            error[right + 1] += dg / 16;
            error[right + 2] += db / 16;
            error[right + 3] += da / 16;
          }
        }
      }
    }
    return { indices, maxError };
  }
  function buildJointPaletteLimited(rgba, width, height, options = {}) {
    const pixels = width * height;
    if (!rgba || rgba.length < pixels * 4) fail("rgba buffer too short");
    let maxColors = options.maxColors === void 0 ? 16 : Number(options.maxColors);
    if (!Number.isInteger(maxColors) || maxColors < 2 || maxColors > 65536) fail("invalid joint palette maxColors (2..65536)");
    const semiColorCount = options.semiColorCount === void 0 ? null : Math.max(0, Math.floor(Number(options.semiColorCount) || 0));
    const transparentMax = options.transparentMax === void 0 ? 8 : Math.max(0, Math.min(255, Number(options.transparentMax) || 0));
    const rawMethod = options.jointPaletteMethod === void 0 ? JOINT_PALETTE_METHODS.CUSTOM : Number(options.jointPaletteMethod);
    const allowedMethods = Object.values(JOINT_PALETTE_METHODS);
    if (!allowedMethods.includes(rawMethod)) fail("invalid joint palette method (0..4)");
    const method = rawMethod;
    const isCustom = method === JOINT_PALETTE_METHODS.CUSTOM;
    const dither = method === JOINT_PALETTE_METHODS.DITHER;
    const colorMethod = options.colorPaletteMethod === void 0 ? PALETTE_METHODS.ADAPTIVE : options.colorPaletteMethod;
    const mergeEpsExplicit = options.colorMergeEpsilon !== void 0;
    let mergeEps = mergeEpsExplicit ? Math.max(0, Math.min(255, Number(options.colorMergeEpsilon) || 0)) : 16;
    let outlineCoverage = Number(options.outlineCoverageThreshold);
    if (!Number.isFinite(outlineCoverage)) outlineCoverage = 0.8;
    outlineCoverage = Math.max(0, Math.min(1, outlineCoverage));
    const step = Math.max(1, Math.floor(pixels / 2e5));
    const combos = /* @__PURE__ */ new Map();
    const alphaCounts = /* @__PURE__ */ new Map();
    const colorCounts = /* @__PURE__ */ new Map();
    let transparentCount = 0;
    for (let i = 0; i < pixels; i += step) {
      const a = rgba[i * 4 + 3];
      if (a <= transparentMax) {
        transparentCount += step;
        continue;
      }
      const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
      const ck = r << 16 | g << 8 | b;
      const key = (r << 24 | g << 16 | b << 8 | a) >>> 0;
      const e = combos.get(key);
      if (e) e.count += step;
      else combos.set(key, { ck, r, g, b, a, count: step });
      alphaCounts.set(a, (alphaCounts.get(a) || 0) + step);
      colorCounts.set(ck, (colorCounts.get(ck) || 0) + step);
    }
    const hasTransparent = transparentCount > 0;
    const budget = Math.max(1, maxColors - (hasTransparent ? 1 : 0));
    if (!mergeEpsExplicit && colorCounts.size > 256) mergeEps = 0;
    const mergeEpsSq = mergeEps * mergeEps;
    const mergeable = colorCounts.size <= 4096;
    let mergedColors = null;
    if (mergeEpsSq && !mergeable) {
      const entries2 = Array.from(colorCounts, ([key, count]) => ({
        key,
        r: (key >>> 16 & 255) * count,
        g: (key >>> 8 & 255) * count,
        b: (key & 255) * count,
        count
      }));
      mergedColors = medianCutKeys(entries2, Math.min(512, budget * 4), false).map((key) => ({ key, count: 0 }));
    } else if (mergeEpsSq) {
      mergedColors = mergeSimilarColors(colorCounts, mergeEpsSq);
    }
    const colorsRedundant = !!mergeEpsSq && mergeable && mergedColors.length < colorCounts.size;
    const hasOpaque = alphaCounts.has(255);
    const hasSemi = Array.from(alphaCounts.keys()).some((a) => a > transparentMax && a < 255);
    let semiSlots, opaqueSlots;
    if (!hasSemi) {
      semiSlots = 0;
      opaqueSlots = budget;
    } else if (!hasOpaque) {
      semiSlots = budget;
      opaqueSlots = 0;
    } else if (mergedColors && mergedColors.length <= 1 || colorCounts.size <= 1) {
      semiSlots = Math.max(0, budget - 1);
      opaqueSlots = 1;
    } else {
      semiSlots = Math.min(
        semiColorCount === null ? Math.round(maxColors * 0.2) : semiColorCount,
        Math.max(0, budget - 1)
      );
      opaqueSlots = budget - semiSlots;
    }
    let semiAdded = 0, opaqueAdded = 0;
    const repCache = /* @__PURE__ */ new Map();
    const repKeyOf = (ck) => {
      if (!mergedColors) return ck;
      let repKey = repCache.get(ck);
      if (repKey === void 0) {
        repKey = ck;
        let bestD = Infinity;
        for (const m of mergedColors) {
          const d = perceptualRgbDist2(ck, m.key);
          if (d < bestD) {
            bestD = d;
            repKey = m.key;
          }
        }
        repCache.set(ck, repKey);
      }
      return repKey;
    };
    const exactSemi = Array.from(combos.values()).filter((e) => e.a < 255).length;
    const exactOpaque = combos.size - exactSemi;
    if (step === 1 && combos.size <= budget && !colorsRedundant && exactSemi <= semiSlots && exactOpaque <= opaqueSlots) {
      const ordered = Array.from(combos.values()).sort((x, y) => paletteLocalityKey(x.ck) - paletteLocalityKey(y.ck) || x.a - y.a);
      const entries2 = hasTransparent ? [[0, 0, 0, 0]] : [];
      for (const e of ordered) entries2.push([e.r, e.g, e.b, e.a]);
      const indexMap = new Map(ordered.map((e, i) => [
        (e.r << 24 | e.g << 16 | e.b << 8 | e.a) >>> 0,
        hasTransparent ? i + 1 : i
      ]));
      const indices2 = new Uint16Array(pixels);
      for (let i = 0; i < pixels; ++i) {
        const a = rgba[i * 4 + 3];
        if (a <= transparentMax) {
          indices2[i] = 0;
          continue;
        }
        const key = (rgba[i * 4] << 24 | rgba[i * 4 + 1] << 16 | rgba[i * 4 + 2] << 8 | a) >>> 0;
        indices2[i] = indexMap.get(key) || 0;
      }
      return {
        entries: entries2,
        indices: indices2,
        alphaLevels: Array.from(new Set(entries2.map((e) => e[3]))).sort((a, b) => a - b),
        transparentCount,
        maxError: 0
      };
    }
    const alphaWeight = 3;
    const entries = [];
    if (hasTransparent) entries.push([0, 0, 0, 0]);
    const seen = /* @__PURE__ */ new Set();
    const add = (r, g, b, a) => {
      const dedupe = `${r << 16 | g << 8 | b}:${a}`;
      if (seen.has(dedupe)) return false;
      seen.add(dedupe);
      entries.push([r, g, b, a]);
      return true;
    };
    let semiSelected = [], opaqueSelected = [];
    if (isCustom) {
      const semiEntries = Array.from(alphaCounts.entries()).filter(([a]) => a > transparentMax && a < 255).sort((x, y) => x[0] - y[0]);
      const semiReps = hasSemi ? pickAlphaCenters(semiEntries, semiSlots, transparentMax) : [];
      const opaqueReps = hasOpaque ? [255] : [];
      const buildJointCombos = (reps, accept) => {
        const map = /* @__PURE__ */ new Map();
        const alphaCache = /* @__PURE__ */ new Map();
        if (!reps.length) return map;
        for (const e of combos.values()) {
          if (!accept(e.a)) continue;
          const ai = nearestAlpha(e.a, reps, alphaCache);
          const key = repKeyOf(e.ck);
          const k = key * 256 + reps[ai];
          const prev = map.get(k);
          if (prev) prev.count += e.count;
          else map.set(k, { key, a: reps[ai], count: e.count });
        }
        return map;
      };
      const semiCombos = buildJointCombos(semiReps, (a) => a > transparentMax && a < 255);
      const opaqueCombos = buildJointCombos(opaqueReps, (a) => a === 255);
      let groupOf = null;
      if (colorCounts.size > 1) {
        if (!mergedColors || mergeable) {
          groupOf = (c) => c.key;
        } else {
          const repCounts = /* @__PURE__ */ new Map();
          for (const e of combos.values()) {
            const key = repKeyOf(e.ck);
            repCounts.set(key, (repCounts.get(key) || 0) + e.count);
          }
          if (repCounts.size > 1) {
            const assign = /* @__PURE__ */ new Map();
            mergeSimilarColors(repCounts, mergeEpsSq, assign);
            groupOf = (c) => assign.get(c.key) ?? c.key;
          }
        }
      }
      const frequencyPower = colorMethod === PALETTE_METHODS.SELECTIVE ? 1 : 0.5;
      const selectPool = (pool, slots) => {
        const rankedAll = Array.from(pool.values()).sort((a, b) => b.count - a.count || a.key - b.key || a.a - b.a);
        if (!rankedAll.length || slots <= 0) return [];
        const total = rankedAll.reduce((sum, c) => sum + c.count, 0);
        const top = rankedAll.slice(0, slots);
        const coverage = total ? top.reduce((sum, c) => sum + c.count, 0) / total : 0;
        if (pool.size > slots && coverage > outlineCoverage && maxColors <= 32) return top;
        return pickJointMedoids(rankedAll.slice(0, 4096), slots, alphaWeight, frequencyPower, groupOf);
      };
      semiSelected = selectPool(semiCombos, semiSlots);
      opaqueSelected = selectPool(opaqueCombos, opaqueSlots);
    } else {
      const buildStandardPool = (accept) => {
        const map = /* @__PURE__ */ new Map();
        for (const e of combos.values()) {
          if (!accept(e.a)) continue;
          const key = repKeyOf(e.ck);
          const k = key * 256 + e.a;
          const prev = map.get(k);
          if (prev) prev.count += e.count;
          else map.set(k, { key, a: e.a, count: e.count });
        }
        return map;
      };
      const selectStandardPool = (pool, slots) => {
        const ranked = Array.from(pool.values()).sort((a, b) => b.count - a.count || a.key - b.key || a.a - b.a);
        if (!ranked.length || slots <= 0) return [];
        if (ranked.length <= slots || method === JOINT_PALETTE_METHODS.SELECTIVE) return ranked.slice(0, slots);
        return medianCutJointCombos(
          ranked.slice(0, 4096),
          slots,
          method === JOINT_PALETTE_METHODS.PERCEPTUAL
        );
      };
      semiSelected = selectStandardPool(buildStandardPool((a) => a > transparentMax && a < 255), semiSlots);
      opaqueSelected = selectStandardPool(buildStandardPool((a) => a === 255), opaqueSlots);
    }
    for (const [candidates, cap] of [[semiSelected, semiSlots], [opaqueSelected, opaqueSlots]]) {
      let used = 0;
      for (const c of candidates) {
        if (used >= cap || entries.length >= maxColors) break;
        if (add(c.key >>> 16 & 255, c.key >>> 8 & 255, c.key & 255, c.a)) ++used;
      }
      if (candidates === semiSelected) semiAdded = used;
      else opaqueAdded = used;
    }
    const fillPool = (exactList, cap, used) => {
      if (used >= cap || !exactList.length || entries.length <= 1) return;
      const extras = exactList.map((e) => ({ e, error: jointComboError(e, entries) })).filter((x) => !mergeEpsSq || x.error >= mergeEpsSq).sort((x, y) => y.error - x.error);
      for (const { e } of extras) {
        if (used >= cap || entries.length >= maxColors) break;
        if (add(e.r, e.g, e.b, e.a)) ++used;
      }
    };
    const allExact = Array.from(combos.values());
    fillPool(allExact.filter((e) => e.a > transparentMax && e.a < 255), semiSlots, semiAdded);
    fillPool(allExact.filter((e) => e.a === 255), opaqueSlots, opaqueAdded);
    const localitySorted = sortJointPaletteByLocality(entries);
    for (let i = 0; i < entries.length; ++i) entries[i] = localitySorted[i];
    const mapped = mapJointPixels(rgba, width, height, entries, transparentMax, alphaWeight, dither);
    const indices = mapped.indices;
    const maxError = mapped.maxError;
    return {
      entries,
      indices,
      alphaLevels: Array.from(new Set(entries.map((e) => e[3]))).sort((a, b) => a - b),
      transparentCount,
      maxError
    };
  }
  function compactPaletteByUsage(palette, indices) {
    const used = new Uint8Array(palette.length);
    for (let i = 0; i < indices.length; ++i) {
      const idx = indices[i];
      if (idx < palette.length) used[idx] = 1;
    }
    const map = new Uint16Array(palette.length);
    const compact = [];
    for (let i = 0; i < palette.length; ++i) {
      map[i] = compact.length;
      if (used[i]) compact.push(palette[i]);
    }
    for (let i = 0; i < indices.length; ++i) {
      const idx = indices[i];
      indices[i] = idx < map.length ? map[idx] : 0;
    }
    return compact;
  }
  function extractColorPalette(rgba, width, height, depth, method = PALETTE_METHODS.ADAPTIVE) {
    const maxColors = 1 << depth;
    if (!Number.isInteger(depth) || depth < 0 || depth > 16) fail("invalid palette depth");
    return fillRemainder(paletteKeys(rgba, width, height, depth, method), maxColors);
  }
  function quantizeToPalette(rgba, width, height, palette, method = PALETTE_METHODS.ADAPTIVE) {
    const pixels = width * height;
    const out = new Uint16Array(pixels);
    const cache = /* @__PURE__ */ new Map();
    const perceptual = method === PALETTE_METHODS.PERCEPTUAL;
    for (let i = 0; i < pixels; ++i) {
      const key = rgba[i * 4] << 16 | rgba[i * 4 + 1] << 8 | rgba[i * 4 + 2];
      out[i] = nearestColor(key, palette, cache, perceptual);
    }
    return out;
  }
  function quantizeAlphaToPalette(rgba, width, height, palette) {
    const pixels = width * height;
    const out = new Uint16Array(pixels);
    const cache = /* @__PURE__ */ new Map();
    for (let i = 0; i < pixels; ++i) out[i] = nearestAlpha(rgba[i * 4 + 3], palette, cache);
    return out;
  }
  function alphaLevels(rgba, width, height, depth, method) {
    const n = 1 << depth;
    if (!depth) return [];
    if (method === PALETTE_METHODS.ADAPTIVE) {
      const ladder = [];
      for (let i = 0; i < n; ++i) ladder.push(scaleUp2(i, depth));
      return ladder;
    }
    if (n >= 256) {
      const ramp = [];
      for (let v = 0; v < n; ++v) ramp.push(Math.round(v * 255 / (n - 1)));
      return ramp;
    }
    const pixels = width * height;
    const step = Math.max(1, Math.floor(pixels / 2e5));
    const hist = new Uint32Array(256);
    let total = 0;
    for (let i = 0; i < pixels; i += step) {
      ++hist[rgba[i * 4 + 3]];
      ++total;
    }
    if (!total) total = 1;
    let values;
    if (method === PALETTE_METHODS.SELECTIVE) {
      const ranked = [];
      for (let v = 0; v < 256; ++v) if (hist[v]) ranked.push({ v, count: hist[v] });
      ranked.sort((a, b) => b.count - a.count);
      values = ranked.slice(0, n).map((e) => e.v);
    } else {
      values = [];
      let acc = 0, v = 0;
      for (let k = 1; k <= n; ++k) {
        const target = Math.floor(total * k / n);
        while (v < 255 && acc < target) {
          acc += hist[v];
          ++v;
        }
        values.push(v);
      }
    }
    return values.sort((a, b) => a - b);
  }
  function extractAlphaPalette(rgba, width, height, depth, method = PALETTE_METHODS.ADAPTIVE) {
    return fillRemainder(alphaLevels(rgba, width, height, depth, method), 1 << depth);
  }
  function nearestColor(key, palette, cache, perceptual = false) {
    const cached = cache.get(key);
    if (cached !== void 0) return cached;
    const r = key >>> 16 & 255, g = key >>> 8 & 255, b = key & 255;
    let best = 0, bestDist = Infinity;
    for (let i = 0; i < palette.length; ++i) {
      const p = palette[i];
      const dr = r - (p >>> 16 & 255), dg = g - (p >>> 8 & 255), db = b - (p & 255);
      const dist = perceptual ? dr * dr * 30 + dg * dg * 59 + db * db * 11 : dr * dr + dg * dg + db * db;
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
        if (!dist) break;
      }
    }
    cache.set(key, best);
    return best;
  }
  function nearestAlpha(value, palette, cache) {
    const cached = cache.get(value);
    if (cached !== void 0) return cached;
    let best = 0, bestDist = Infinity;
    for (let i = 0; i < palette.length; ++i) {
      const dist = Math.abs(value - palette[i]);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
        if (!dist) break;
      }
    }
    cache.set(value, best);
    return best;
  }
  function diffuse(errR, errG, errB, i, width, pixels, dr, dg, db) {
    const spread = (buf, at, weight, delta) => {
      if (at < pixels) buf[at] += delta * weight >> 4;
    };
    spread(errR, i + 1, 7, dr);
    spread(errG, i + 1, 7, dg);
    spread(errB, i + 1, 7, db);
    const x = i % width;
    if (x > 0) {
      spread(errR, i + width - 1, 3, dr);
      spread(errG, i + width - 1, 3, dg);
      spread(errB, i + width - 1, 3, db);
    }
    spread(errR, i + width, 5, dr);
    spread(errG, i + width, 5, dg);
    spread(errB, i + width, 5, db);
    if (x + 1 < width) {
      spread(errR, i + width + 1, 1, dr);
      spread(errG, i + width + 1, 1, dg);
      spread(errB, i + width + 1, 1, db);
    }
  }
  function diffuseAlpha(errA, i, width, pixels, delta) {
    const spread = (at, weight) => {
      if (at < pixels) errA[at] += delta * weight >> 4;
    };
    spread(i + 1, 7);
    if (i % width > 0) spread(i + width - 1, 3);
    spread(i + width, 5);
    if (i % width + 1 < width) spread(i + width + 1, 1);
  }
  function normalizeOptions(options) {
    const width = options.width, height = options.height;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) fail("invalid image dimensions");
    if (width * height > 1 << 30) fail("image too large");
    const rgba = options.rgba;
    if (!rgba || rgba.length < width * height * 4) fail("rgba buffer too short");
    let colorModel = options.colorModel === void 0 ? 1 : options.colorModel;
    if (colorModel === "indexed") colorModel = 0;
    if (colorModel === "direct") colorModel = 1;
    if (colorModel !== 0 && colorModel !== 1) fail("colorModel must be 0/indexed or 1/direct");
    const colorDepth = options.colorDepth === void 0 ? 8 : options.colorDepth;
    const alphaDepth = options.alphaDepth === void 0 ? 8 : options.alphaDepth;
    if (!Number.isInteger(colorDepth) || colorDepth < (colorModel === 1 ? 1 : 0) || colorDepth > 16) fail("invalid colorDepth");
    if (!Number.isInteger(alphaDepth) || alphaDepth < 0 || alphaDepth > 16) fail("invalid alphaDepth");
    let colorScheme = options.colorScheme === void 0 ? SCHEMES.CTX_ARITH : options.colorScheme;
    const alphaScheme = options.alphaScheme === void 0 ? colorModel === 0 ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.CTX_ARITH : options.alphaScheme;
    for (const s of [colorScheme, alphaScheme]) {
      if (![0, 4, 8].includes(s)) fail(`unsupported scheme 0x${Number(s).toString(16)}`);
    }
    if (colorModel === 0 && colorDepth === 0 && colorScheme !== SCHEMES.NONE)
      fail("color_depth=0 requires color scheme S0");
    if (colorModel === 1 && alphaScheme === SCHEMES.ALPHA_PLANE_CTX) fail("S8 is INDEXED alpha only");
    const autoFilter = () => 0;
    return {
      width,
      height,
      rgba,
      colorModel,
      colorDepth,
      alphaDepth,
      colorScheme,
      alphaScheme,
      colorFilter: autoFilter(colorScheme),
      alphaFilter: autoFilter(alphaScheme),
      // Align with the C++ reference: RGB8 / U8 palette entries regardless of
      // index depth (the viewer does not expose a format selector).
      colorFormat: options.colorFormat === void 0 ? 0 : options.colorFormat,
      alphaFormat: options.alphaFormat === void 0 ? 1 : options.alphaFormat,
      colorPaletteMethod: options.colorPaletteMethod === void 0 ? PALETTE_METHODS.ADAPTIVE : options.colorPaletteMethod,
      alphaPaletteMethod: options.alphaPaletteMethod === void 0 ? PALETTE_METHODS.ADAPTIVE : options.alphaPaletteMethod,
      colorPalette: options.colorPalette,
      alphaPalette: options.alphaPalette,
      colorIndices: options.colorIndices,
      alphaIndices: options.alphaIndices,
      preservePaletteOrder: !!options.preservePaletteOrder,
      layerOrder: options.layerOrder ? 1 : 0,
      lossy: !!options.lossy,
      /* 0 = dual palettes (default for explicit calls), 1 = try both and keep
       * the smaller file, 2 = force the joint RGBA palette. */
      jointPalette: (() => {
        const value = options.jointPalette === void 0 ? options.jointMaxColors ? 2 : 0 : options.jointPalette;
        if (value === "auto") return 1;
        if (value === true) return 2;
        if (value === false) return 0;
        if (value !== 0 && value !== 1 && value !== 2) fail("invalid jointPalette mode");
        return value;
      })(),
      /* Caller-supplied RGBA joint table (viewer editing): [r,g,b,a] entries and
       * per-pixel indices into it. Takes precedence over derived combos. */
      jointColorPalette: options.jointColorPalette,
      jointIndices: options.jointIndices,
      /* Optional user-driven palette cap: buildJointPaletteLimited uses this
       * instead of the automatic sparse-combo table. */
      jointMaxColors: options.jointMaxColors,
      jointAlphaLevels: options.jointAlphaLevels,
      jointSemiColorCount: options.jointSemiColorCount,
      jointPaletteMethod: options.jointPaletteMethod === void 0 ? JOINT_PALETTE_METHODS.CUSTOM : options.jointPaletteMethod,
      jointColorMergeEpsilon: options.jointColorMergeEpsilon,
      jointOutlineCoverage: options.jointOutlineCoverage
    };
  }
  function encodeVadgFile(options, jointPlan) {
    const o = normalizeOptions(options);
    const { width, height, rgba, colorModel } = o;
    let { colorDepth, alphaDepth } = o;
    const indexed = colorModel === 0;
    const w = new ByteWriter();
    const pixels = width * height;
    let dualColorScheme = o.colorScheme;
    let colorPacked;
    let alphaPacked;
    let colorPalette = [];
    let alphaPalette = [];
    let colorIndices = null;
    let alphaIndices = null;
    let colorQuantized = false;
    if (indexed) {
      const pixels2 = width * height;
      const maxColors = 1 << colorDepth;
      const colorMethod = o.colorPaletteMethod;
      const perceptual = colorMethod === PALETTE_METHODS.PERCEPTUAL;
      const ditherColor = colorMethod === PALETTE_METHODS.DITHER;
      colorQuantized = collectSamples(rgba, width, height).length > maxColors;
      if (o.colorPalette && o.colorPalette.length > maxColors) fail("custom color palette exceeds colorDepth");
      if (o.alphaPalette && o.alphaPalette.length > 1 << alphaDepth) fail("custom alpha palette exceeds alphaDepth");
      const requestedPalette = o.colorPalette ? o.colorPalette.map((c) => Array.isArray(c) ? c[0] << 16 | c[1] << 8 | c[2] : c & 16777215) : null;
      const palette = requestedPalette ? o.preservePaletteOrder ? requestedPalette : sortPaletteByLocality(requestedPalette) : paletteKeys(rgba, width, height, colorDepth, colorMethod);
      const cache = /* @__PURE__ */ new Map();
      colorIndices = new Uint16Array(pixels2);
      const errR = ditherColor ? new Int32Array(pixels2 + width + 2) : null;
      const errG = ditherColor ? new Int32Array(pixels2 + width + 2) : null;
      const errB = ditherColor ? new Int32Array(pixels2 + width + 2) : null;
      if (o.colorIndices) {
        if (o.colorIndices.length < pixels2) fail("colorIndices buffer too short");
        for (let i = 0; i < pixels2; ++i) {
          const idx = o.colorIndices[i];
          if (!Number.isInteger(idx) || idx < 0 || idx >= palette.length) fail("color index out of range");
          colorIndices[i] = idx;
        }
      } else {
        for (let i = 0; i < pixels2; ++i) {
          let r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
          if (ditherColor) {
            r = Math.max(0, Math.min(255, r + errR[i]));
            g = Math.max(0, Math.min(255, g + errG[i]));
            b = Math.max(0, Math.min(255, b + errB[i]));
          }
          const key = r << 16 | g << 8 | b;
          const idx = nearestColor(key, palette, cache, perceptual);
          colorIndices[i] = idx;
          if (ditherColor) {
            const p = palette[idx];
            diffuse(errR, errG, errB, i, width, pixels2, r - (p >>> 16 & 255), g - (p >>> 8 & 255), b - (p & 255));
          }
        }
      }
      const compactPalette = o.colorPalette ? palette : compactPaletteByUsage(palette, colorIndices);
      let d = 0;
      while (1 << d < compactPalette.length && d < 16) ++d;
      colorDepth = compactPalette.length <= 1 ? 0 : d;
      if (colorDepth === 0) dualColorScheme = SCHEMES.NONE;
      colorQuantized = collectSamples(rgba, width, height).length > compactPalette.length;
      colorPalette = compactPalette.map((key) => [key >>> 16 & 255, key >>> 8 & 255, key & 255]);
      const rowBytes = ceilDiv(width * colorDepth, 8);
      colorPacked = new Uint8Array(rowBytes * height);
      if (colorDepth > 0) {
        for (let y = 0; y < height; ++y)
          colorPacked.set(packRow(colorIndices.subarray(y * width, (y + 1) * width), colorDepth, rowBytes), y * rowBytes);
      }
      alphaIndices = new Uint16Array(pixels2);
      if (alphaDepth) {
        const alphaMethod = o.alphaPaletteMethod;
        const ditherAlpha = alphaMethod === PALETTE_METHODS.DITHER;
        let aPalette = o.alphaPalette ? o.alphaPalette.map((v) => Math.max(0, Math.min(255, Math.round(v)))) : alphaLevels(rgba, width, height, alphaDepth, alphaMethod);
        const aCache = /* @__PURE__ */ new Map();
        const errA = ditherAlpha ? new Int32Array(pixels2 + width + 2) : null;
        if (o.alphaIndices) {
          if (o.alphaIndices.length < pixels2) fail("alphaIndices buffer too short");
          for (let i = 0; i < pixels2; ++i) {
            const idx = o.alphaIndices[i];
            if (!Number.isInteger(idx) || idx < 0 || idx >= aPalette.length) fail("alpha index out of range");
            alphaIndices[i] = idx;
          }
        } else {
          for (let i = 0; i < pixels2; ++i) {
            let a = rgba[i * 4 + 3];
            if (ditherAlpha) a = Math.max(0, Math.min(255, a + errA[i]));
            const idx = nearestAlpha(a, aPalette, aCache);
            alphaIndices[i] = idx;
            if (ditherAlpha) diffuseAlpha(errA, i, width, pixels2, a - aPalette[idx]);
          }
        }
        if (!o.alphaPalette) aPalette = compactPaletteByUsage(aPalette, alphaIndices);
        let ad = 0;
        while (1 << ad < aPalette.length && ad < 16) ++ad;
        alphaDepth = aPalette.length <= 1 ? 1 : ad;
        for (const a of aPalette) alphaPalette.push(scaleUp2(a, 8));
        const rowBytesA = ceilDiv(width * alphaDepth, 8);
        alphaPacked = new Uint8Array(rowBytesA * height);
        for (let y = 0; y < height; ++y)
          alphaPacked.set(packRow(alphaIndices.subarray(y * width, (y + 1) * width), alphaDepth, rowBytesA), y * rowBytesA);
      }
    } else {
      const rowBytes = ceilDiv(width * 3 * colorDepth, 8);
      colorPacked = new Uint8Array(rowBytes * height);
      const values = new Uint16Array(width * 3);
      for (let y = 0; y < height; ++y) {
        for (let x = 0; x < width; ++x) {
          values[x * 3] = scaleDown(rgba[(y * width + x) * 4], colorDepth);
          values[x * 3 + 1] = scaleDown(rgba[(y * width + x) * 4 + 1], colorDepth);
          values[x * 3 + 2] = scaleDown(rgba[(y * width + x) * 4 + 2], colorDepth);
        }
        colorPacked.set(packRow(values, colorDepth, rowBytes), y * rowBytes);
      }
      if (alphaDepth) {
        const rowBytesA = ceilDiv(width * alphaDepth, 8);
        alphaPacked = new Uint8Array(rowBytesA * height);
        const aValues = new Uint16Array(width);
        for (let y = 0; y < height; ++y) {
          for (let x = 0; x < width; ++x) aValues[x] = scaleDown(rgba[(y * width + x) * 4 + 3], alphaDepth);
          alphaPacked.set(packRow(aValues, alphaDepth, rowBytesA), y * rowBytesA);
        }
      }
    }
    let joint = null;
    const customJoint = !!(o.jointColorPalette && o.jointIndices);
    const canJoint = jointPlan && indexed && alphaDepth > 0 && (customJoint || !o.colorPalette && !o.alphaPalette && !o.colorIndices && !o.alphaIndices) && o.colorScheme !== 255 && o.alphaScheme !== 255;
    if (canJoint) {
      let palette;
      let indices;
      if (customJoint) {
        if (!Array.isArray(o.jointColorPalette) || o.jointColorPalette.length < 1 || o.jointColorPalette.length > 65536) fail("invalid jointColorPalette");
        if (o.jointIndices.length < pixels) fail("jointIndices buffer too short");
        palette = o.jointColorPalette.map((entry) => {
          if (!Array.isArray(entry) || entry.length < 4) fail("jointColorPalette entries need [r,g,b,a]");
          return [clampByte(entry[0]), clampByte(entry[1]), clampByte(entry[2]), clampByte(entry[3])];
        });
        indices = new Uint16Array(pixels);
        for (let i = 0; i < pixels; ++i) {
          const idx = o.jointIndices[i];
          if (!Number.isInteger(idx) || idx < 0 || idx >= palette.length) fail("joint index out of range");
          indices[i] = idx;
        }
      } else if (o.jointMaxColors) {
        const limited = buildJointPaletteLimited(rgba, width, height, {
          maxColors: o.jointMaxColors,
          semiColorCount: o.jointSemiColorCount,
          jointPaletteMethod: o.jointPaletteMethod,
          colorPaletteMethod: o.colorPaletteMethod,
          colorMergeEpsilon: o.jointColorMergeEpsilon,
          outlineCoverageThreshold: o.jointOutlineCoverage
        });
        palette = limited.entries;
        indices = limited.indices;
      } else {
        const combined = combineToJointPalette(colorPalette, colorIndices, alphaPalette, alphaIndices);
        palette = combined.palette;
        indices = combined.indices;
      }
      if (palette.length <= 65536) {
        let d = 0;
        while (1 << d < palette.length && d < 16) ++d;
        const depth = palette.length <= 1 ? 0 : d;
        const scheme = depth === 0 ? SCHEMES.NONE : o.colorScheme;
        const rowBytes = depth ? ceilDiv(width * depth, 8) : 0;
        const packed = depth ? new Uint8Array(rowBytes * height) : new Uint8Array(0);
        if (depth) {
          for (let y = 0; y < height; ++y)
            packed.set(packRow(indices.subarray(y * width, (y + 1) * width), depth, rowBytes), y * rowBytes);
        }
        const layer = depth ? buildLayer(packed, {
          width,
          height,
          colorModel,
          layer: 0,
          depth,
          rowBytes,
          jointPalette: true
        }, scheme, 0) : null;
        joint = { palette, indices, depth, scheme, packed, layer };
      }
    }
    const colorFormat = o.colorFormat;
    const alphaFormat = o.alphaFormat;
    if (indexed && ![0, 1, 2, 3, 4, 5, 6, 7].includes(colorFormat)) fail("invalid colorFormat");
    if (indexed && alphaDepth && ![0, 1, 2, 3].includes(alphaFormat)) fail("invalid alphaFormat");
    const colorLayer = indexed && colorDepth === 0 ? null : buildLayer(colorPacked, {
      width,
      height,
      colorModel,
      layer: 0,
      depth: colorDepth,
      rowBytes: indexed ? ceilDiv(width * colorDepth, 8) : ceilDiv(width * 3 * colorDepth, 8)
    }, dualColorScheme, o.colorFilter);
    const alphaLayer = alphaDepth ? buildLayer(alphaPacked, {
      width,
      height,
      colorModel,
      layer: 1,
      depth: alphaDepth,
      rowBytes: ceilDiv(width * alphaDepth, 8)
    }, o.alphaScheme, o.alphaFilter) : null;
    const writeFile = (useJoint) => {
      const out = new ByteWriter();
      const outDepth = useJoint ? joint.depth : colorDepth;
      const outAlphaDepth = useJoint ? 0 : alphaDepth;
      const outColorFormat = useJoint ? CF_RGBA8 : colorFormat;
      const outAlphaFormat = useJoint ? 0 : alphaFormat;
      const outColorScheme = useJoint ? joint.scheme : dualColorScheme;
      const outAlphaScheme = useJoint ? 0 : alphaDepth ? o.alphaScheme : 0;
      const flags = (outAlphaDepth || useJoint ? 2 : 0) | o.layerOrder | (o.lossy || colorQuantized ? 16 : 0) | (useJoint ? FLAG_JOINT_PALETTE : 0);
      out.raw(SIGNATURE2);
      out.u8(1);
      out.u8(1);
      out.u16(36);
      out.u8(outDepth);
      out.u8(outAlphaDepth);
      out.u8(indexed ? outColorFormat : 0);
      out.u8(indexed && outAlphaDepth ? outAlphaFormat : 0);
      out.u8(0);
      out.u16(flags);
      out.u32(width);
      out.u32(height);
      out.u8(outColorScheme);
      out.u8(outAlphaScheme);
      out.u8(colorModel);
      out.u8(0);
      out.u32(crc32(Uint8Array.from(out.bytes), 0, 32));
      const layerColor = useJoint ? joint.layer : colorLayer;
      const layerAlpha = useJoint ? null : alphaLayer;
      const writeColor = () => {
        if (indexed) {
          const p = new ByteWriter();
          if (useJoint) {
            for (const [red, green, blue, a] of joint.palette) {
              p.u8(red);
              p.u8(green);
              p.u8(blue);
              p.u8(a);
            }
          } else {
            for (const [red, green, blue] of colorPalette) {
              if (colorFormat === 6 || colorFormat === 7) {
                p.u16(red * 257);
                p.u16(green * 257);
                p.u16(blue * 257);
                if (colorFormat === 7) p.u16(65535);
              } else {
                p.u8(red);
                p.u8(green);
                p.u8(blue);
                if (colorFormat === 1 || colorFormat === 3) p.u8(255);
              }
            }
          }
          writeChunk(out, ID_RGB_PLT2, p.result());
        }
        if (layerColor) writeChunk(out, ID_RGB_LYR2, layerColor);
      };
      const writeAlpha = () => {
        if (!layerAlpha) return;
        if (indexed) {
          const p = new ByteWriter();
          for (const a of alphaPalette) {
            if (alphaFormat === 0 || alphaFormat === 2) p.u16(a * 257);
            else p.u8(a);
          }
          writeChunk(out, ID_ALF_PLT2, p.result());
        }
        writeChunk(out, ID_ALF_LYR2, layerAlpha);
      };
      if (o.layerOrder === 0) {
        writeColor();
        writeAlpha();
      } else {
        writeAlpha();
        writeColor();
      }
      writeChunk(out, ID_IEND2, new Uint8Array(0));
      return out.result();
    };
    const dualFile = writeFile(false);
    if (!joint) return dualFile;
    if (jointPlan === 2) return writeFile(true);
    const jointFile = writeFile(true);
    return jointFile.length < dualFile.length ? jointFile : dualFile;
  }
  function encodeVadg(options) {
    return encodeVadgFile(options, normalizeOptions(options).jointPalette);
  }
  function encodeImageData(imageData, options = {}) {
    const rgba = imageData.data || imageData.rgba;
    const width = imageData.width, height = imageData.height;
    if (!rgba || !width || !height) fail("expected an ImageData-like object");
    const counts = /* @__PURE__ */ new Map();
    const limit = 256;
    for (let i = 0; i < width * height && counts.size <= limit; ++i) {
      counts.set(rgba[i * 4] << 16 | rgba[i * 4 + 1] << 8 | rgba[i * 4 + 2], 1);
    }
    const autoIndexed = counts.size <= limit;
    return encodeVadg({
      width,
      height,
      rgba,
      colorModel: autoIndexed ? "indexed" : "direct",
      colorDepth: 8,
      alphaDepth: options.alphaDepth === void 0 ? 8 : options.alphaDepth,
      colorScheme: options.colorScheme === void 0 ? SCHEMES.CTX_ARITH : options.colorScheme,
      alphaScheme: options.alphaScheme === void 0 ? autoIndexed ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.CTX_ARITH : options.alphaScheme,
      layerOrder: options.layerOrder,
      lossy: options.lossy
    });
  }

  // ../codec-lib/src/auto.js
  var COLOR_DEPTH_LIMIT = 16;
  var ALPHA_DEPTH_LIMIT = 16;
  var CLUSTER_EPS_RGB = 2;
  var CLUSTER_EPS_ALPHA = 2;
  function depthForCount(count, limit) {
    if (count <= 1) return 0;
    let d = 0;
    while (d < limit && 1 << d < count) ++d;
    return d;
  }
  function countRgbColors(rgba, width, height, transparencyCutoff = 0) {
    const seen = /* @__PURE__ */ new Set();
    const pixels = width * height;
    for (let i = 0; i < pixels; ++i) {
      const a = rgba[i * 4 + 3];
      if (a <= transparencyCutoff) continue;
      seen.add(rgba[i * 4] << 16 | rgba[i * 4 + 1] << 8 | rgba[i * 4 + 2]);
    }
    return seen.size;
  }
  function countAlphaLevels(rgba, width, height) {
    const seen = /* @__PURE__ */ new Set();
    const pixels = width * height;
    for (let i = 0; i < pixels; ++i) seen.add(rgba[i * 4 + 3]);
    return seen.size;
  }
  function clusterDistinctRgb(rgba, width, height, shift, transparencyCutoff) {
    const seen = /* @__PURE__ */ new Set();
    const pixels = width * height;
    for (let i = 0; i < pixels; ++i) {
      const a = rgba[i * 4 + 3];
      if (a <= transparencyCutoff) continue;
      seen.add(rgba[i * 4] >> shift << 16 | rgba[i * 4 + 1] >> shift << 8 | rgba[i * 4 + 2] >> shift);
    }
    return seen.size;
  }
  function clusterDistinctAlpha(rgba, width, height, shift) {
    const seen = /* @__PURE__ */ new Set();
    const pixels = width * height;
    for (let i = 0; i < pixels; ++i) seen.add(rgba[i * 4 + 3] >> shift);
    return seen.size;
  }
  function bitsForEpsilon(eps) {
    let shift = 0;
    while (1 << shift + 1 <= eps) ++shift;
    return shift;
  }
  function analyzeAutoOptions(options) {
    const width = options.width, height = options.height;
    const rgba = options.rgba;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
      throw new TypeError("invalid image dimensions");
    if (!rgba || rgba.length < width * height * 4) throw new TypeError("rgba buffer too short");
    const cutoff = options.transparencyCutoff === void 0 ? 0 : options.transparencyCutoff;
    const rgbShift = bitsForEpsilon(
      options.colorClusterEpsilon === void 0 ? CLUSTER_EPS_RGB : options.colorClusterEpsilon
    );
    const alphaShift = bitsForEpsilon(
      options.alphaClusterEpsilon === void 0 ? CLUSTER_EPS_ALPHA : options.alphaClusterEpsilon
    );
    const rawColors = countRgbColors(rgba, width, height, cutoff);
    const clusteredColors = clusterDistinctRgb(rgba, width, height, rgbShift, cutoff);
    const rawAlpha = countAlphaLevels(rgba, width, height);
    const clusteredAlpha = clusterDistinctAlpha(rgba, width, height, alphaShift);
    let opaque = true;
    const pixels = width * height;
    for (let i = 0; i < pixels; ++i) {
      if (rgba[i * 4 + 3] !== 255) {
        opaque = false;
        break;
      }
    }
    let colorDepth;
    if (clusteredColors === 0) colorDepth = 0;
    else colorDepth = depthForCount(clusteredColors, COLOR_DEPTH_LIMIT);
    if (rawColors > 1 && colorDepth === 0) colorDepth = 1;
    const alphaDepth = opaque || clusteredAlpha <= 1 ? 0 : depthForCount(clusteredAlpha, ALPHA_DEPTH_LIMIT);
    const colorSchemes = [SCHEMES.NONE];
    if (colorDepth > 0) {
      colorSchemes.push(SCHEMES.CTX_ARITH);
    }
    const alphaSchemes = alphaDepth ? [SCHEMES.NONE, SCHEMES.CTX_ARITH, SCHEMES.ALPHA_PLANE_CTX] : [SCHEMES.NONE];
    return {
      width,
      height,
      rgba,
      colorModel: 0,
      // INDEXED
      colorDepth,
      alphaDepth,
      colorScheme: colorSchemes[0],
      alphaScheme: alphaSchemes[0],
      colorPaletteMethod: PALETTE_METHODS.ADAPTIVE,
      alphaPaletteMethod: PALETTE_METHODS.ADAPTIVE,
      analysis: {
        rawColors,
        clusteredColors,
        rawAlpha,
        clusteredAlpha,
        opaque,
        colorClusterShift: rgbShift,
        alphaClusterShift: alphaShift,
        colorSchemes,
        alphaSchemes
      }
    };
  }
  function encodeVadgAutoDetailed(options) {
    const auto = analyzeAutoOptions(options);
    const candidates = [];
    let bestBytes = null;
    let bestOptions = null;
    for (const colorScheme of auto.analysis.colorSchemes) {
      for (const alphaScheme of auto.analysis.alphaSchemes) {
        const trial = {
          width: auto.width,
          height: auto.height,
          rgba: auto.rgba,
          colorModel: auto.colorModel,
          colorDepth: auto.colorDepth,
          alphaDepth: auto.alphaDepth,
          colorScheme,
          alphaScheme,
          colorPaletteMethod: auto.colorPaletteMethod,
          alphaPaletteMethod: auto.alphaPaletteMethod,
          colorFormat: options.colorFormat === void 0 ? 0 : options.colorFormat,
          alphaFormat: options.alphaFormat === void 0 ? 1 : options.alphaFormat,
          layerOrder: options.layerOrder ? 1 : 0,
          /* Advanced path: the dual-palette file is built first, then a joint
           * RGBA candidate is derived from the same indices; the smaller wins. */
          jointPalette: 1
        };
        const bytes = encodeVadg(trial);
        candidates.push({ colorScheme, alphaScheme, size: bytes.length });
        if (bytes[19] & 32) candidates.push({ colorScheme: bytes[28], alphaScheme: 0, joint: true, size: bytes.length });
        if (!bestBytes || bytes.length < bestBytes.length) {
          bestBytes = bytes;
          bestOptions = trial;
        }
        if (auto.alphaDepth > 0) {
          const jointS8Trial = { ...trial, colorScheme: SCHEMES.ALPHA_PLANE_CTX, jointPalette: 2 };
          const jointS8 = encodeVadg(jointS8Trial);
          candidates.push({ colorScheme: SCHEMES.ALPHA_PLANE_CTX, alphaScheme: 0, joint: true, size: jointS8.length });
          if (jointS8.length < bestBytes.length) {
            bestBytes = jointS8;
            bestOptions = jointS8Trial;
          }
        }
      }
    }
    return {
      bytes: bestBytes,
      options: bestOptions,
      analysis: {
        ...auto.analysis,
        colorDepth: auto.colorDepth,
        alphaDepth: auto.alphaDepth,
        chosenColorScheme: bestBytes[28],
        chosenAlphaScheme: bestBytes[29],
        jointPalette: (bestBytes[19] & 32) !== 0,
        finalSize: bestBytes.length
      },
      candidates
    };
  }

  // ../codec-lib/encode.js
  function countUniqueColors(rgba, limit = 257) {
    const seen = /* @__PURE__ */ new Set();
    for (let i = 0; i + 2 < rgba.length && seen.size < limit; i += 4) {
      seen.add(rgba[i] << 16 | rgba[i + 1] << 8 | rgba[i + 2]);
    }
    return seen.size;
  }
  async function loadImageSource(source) {
    if (typeof ImageBitmap !== "undefined" && source instanceof ImageBitmap) return source;
    if (typeof HTMLCanvasElement !== "undefined" && source instanceof HTMLCanvasElement) return source;
    if (typeof HTMLImageElement !== "undefined" && source instanceof HTMLImageElement) return source;
    if (source && source.data && source.width && source.height) return source;
    let blob = null;
    if (typeof source === "string" || typeof URL !== "undefined" && source instanceof URL) {
      if (typeof fetch !== "function") throw new VadgError("fetch is not available");
      const response = await fetch(source);
      if (!response.ok) throw new VadgError(`fetch failed: HTTP ${response.status}`);
      blob = await response.blob();
    } else if (typeof Blob !== "undefined" && source instanceof Blob) {
      blob = source;
    } else {
      throw new VadgError("expected an image File/Blob, URL, <img>, <canvas> or ImageData");
    }
    if (typeof createImageBitmap === "function") return createImageBitmap(blob);
    if (typeof document === "undefined" || typeof Image === "undefined") {
      throw new VadgError("this environment cannot decode image files");
    }
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.onload = () => {
        URL.revokeObjectURL(url);
        resolve(image);
      };
      image.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new VadgError("image decode failed"));
      };
      image.src = url;
    });
  }
  async function imageToRgba(source, options = {}) {
    if (source && source.data && source.width && source.height) {
      return { width: source.width, height: source.height, rgba: source.data };
    }
    const image = await loadImageSource(source);
    const naturalWidth = image.width || image.naturalWidth;
    const naturalHeight = image.height || image.naturalHeight;
    if (!naturalWidth || !naturalHeight) throw new VadgError("image has no dimensions");
    const maxSize = options.maxSize || 4096;
    const scale = Math.min(1, maxSize / Math.max(naturalWidth, naturalHeight));
    const width = Math.max(1, Math.floor(naturalWidth * scale));
    const height = Math.max(1, Math.floor(naturalHeight * scale));
    let canvas2;
    if (typeof OffscreenCanvas !== "undefined") canvas2 = new OffscreenCanvas(width, height);
    else if (typeof document !== "undefined" && document.createElement) canvas2 = document.createElement("canvas");
    else throw new VadgError("no canvas available for image conversion");
    canvas2.width = width;
    canvas2.height = height;
    const context = canvas2.getContext("2d", { willReadFrequently: true });
    if (!context) throw new VadgError("2D canvas context is not available");
    context.drawImage(image, 0, 0, width, height);
    if (typeof image.close === "function") image.close();
    return { width, height, rgba: context.getImageData(0, 0, width, height).data };
  }
  async function imageToVadg(source, options = {}) {
    const image = await imageToRgba(source, options);
    const bytes = encodeImageData(image, options);
    if (options.returnImage) return { bytes, image };
    return bytes;
  }
  function vadgBlob(bytes) {
    return new Blob([bytes], { type: "image/x-vadg" });
  }
  function downloadVadg(bytes, filename = "image.vadg") {
    if (typeof document === "undefined" || typeof URL.createObjectURL !== "function") {
      throw new VadgError("downloadVadg requires a browser");
    }
    const url = URL.createObjectURL(vadgBlob(bytes));
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1e3);
  }

  // viewer/viewer-entry.js
  var canvas = document.getElementById("preview");
  var info = document.getElementById("info");
  var statusElement = document.getElementById("status");
  var fileInput = document.getElementById("file");
  var dropzone = document.getElementById("dropzone");
  var sourceInfo = document.getElementById("source-info");
  var encodeButton = document.getElementById("encode");
  var autoButton = document.getElementById("encode-auto");
  var saveButton = document.getElementById("save-vadg");
  var pngButton = document.getElementById("download");
  var sizeBadge = document.getElementById("vadg-size");
  var modelSelect = document.getElementById("color-model");
  var depthSelect = document.getElementById("color-depth");
  var hasAlphaCheckbox = document.getElementById("has-alpha");
  var jointCheckbox = document.getElementById("joint-palette");
  var rgbGroup = document.getElementById("rgb-group");
  var alphaGroup = document.getElementById("alpha-group");
  var jointGroup = document.getElementById("joint-group");
  var alphaDepthSelect = document.getElementById("alpha-depth");
  var colorSchemeSelect = document.getElementById("color-scheme");
  var jointColorSchemeSelect = document.getElementById("joint-color-scheme");
  var alphaSchemeSelect = document.getElementById("alpha-scheme");
  var colorPaletteMethodSelect = document.getElementById("color-palette-method");
  var alphaPaletteMethodSelect = document.getElementById("alpha-palette-method");
  var jointPaletteMethodSelect = document.getElementById("joint-palette-method");
  var jointMaxColorsInput = document.getElementById("joint-max-colors");
  var jointSemiCountInput = document.getElementById("joint-semi-count");
  var rgbPaletteCanvas = document.getElementById("rgb-palette");
  var alphaPaletteCanvas = document.getElementById("alpha-palette");
  var jointPaletteCanvas = document.getElementById("joint-palette-grid");
  var rgbPaletteCount = document.getElementById("rgb-palette-count");
  var alphaPaletteCount = document.getElementById("alpha-palette-count");
  var jointPaletteCount = document.getElementById("joint-palette-count");
  var alphaPaletteTitle = document.getElementById("alpha-palette-title");
  var rgbPaletteTitle = document.getElementById("rgb-palette-title");
  var semiLegend = document.getElementById("semi-legend");
  var paletteDialog = document.getElementById("palette-dialog");
  var dialogTitle = document.getElementById("palette-dialog-title");
  var dialogRgb = document.getElementById("palette-dialog-rgb");
  var dialogRgbText = document.getElementById("palette-dialog-rgb-text");
  var dialogAlphaRow = document.getElementById("palette-dialog-alpha-row");
  var dialogAlpha = document.getElementById("palette-dialog-alpha");
  var dialogAlphaNumber = document.getElementById("palette-dialog-alpha-number");
  var dialogPreview = document.getElementById("palette-dialog-preview");
  var dialogRgbaText = document.getElementById("palette-dialog-rgba-text");
  var dialogOk = document.getElementById("palette-dialog-ok");
  var dialogCancel = document.getElementById("palette-dialog-cancel");
  var state = {
    rgba: null,
    sourceBytes: null,
    sourceLabel: "",
    vadgBytes: null,
    uniqueColors: 0,
    colorPalette: null,
    alphaPalette: null,
    colorIndices: null,
    alphaIndices: null,
    jointEntries: null
    // [r,g,b,a] entries when joint mode is active
  };
  var liveTimer = 0;
  var pendingPaletteEdit = null;
  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1048576).toFixed(2)} MB`;
  }
  function setStatus(message, isError = false) {
    statusElement.textContent = message;
    statusElement.className = isError ? "status error" : "status";
  }
  function currentFlags() {
    const hasAlpha = hasAlphaCheckbox.checked;
    const joint = hasAlpha && jointCheckbox.checked;
    return { hasAlpha, joint };
  }
  function clampAlpha(value) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(0, Math.min(255, Math.round(n))) : 0;
  }
  function updateSizeBadge(bytes) {
    if (bytes == null) {
      sizeBadge.textContent = "VADG\uFF1A\u2014";
      sizeBadge.className = "size-badge empty";
    } else {
      sizeBadge.textContent = `VADG\uFF1A${formatBytes(bytes.length)}`;
      sizeBadge.className = "size-badge";
    }
  }
  function base64ToBytes(base64) {
    const binary = atob(base64.trim());
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; ++i) out[i] = binary.charCodeAt(i);
    return out;
  }
  function drawPixels(image) {
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.clearRect(0, 0, image.width, image.height);
    context.putImageData(new ImageData(image.rgba, image.width, image.height), 0, 0);
  }
  var schemeName = (id) => ({ 0: "S0 \u65E0\u538B\u7F29", 4: "S4 \u7B97\u672F", 8: "S8 \u4F4D\u5E73\u9762", 255: "CUSTOM" })[id] || `0x${id.toString(16)}`;
  var colorFormatName = (id) => ({ 0: "RGB8", 1: "RGBA8", 2: "BGR8", 3: "BGRA8", 4: "GRAY8", 5: "GRAY16", 6: "RGB16", 7: "RGBA16" })[id] || `0x${id.toString(16)}`;
  var alphaFormatName = (id) => ({ 0: "U16", 1: "U8", 2: "F16", 3: "F32" })[id] || `0x${id.toString(16)}`;
  function selectValue(select, value) {
    const v = String(value);
    for (const option of select.options) {
      if (option.value === v) {
        select.value = v;
        return true;
      }
    }
    return false;
  }
  function sourceHasSemiPixels() {
    if (!state.rgba) return false;
    const rgba = state.rgba.rgba;
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] > 8 && rgba[i] < 255) return true;
    }
    return false;
  }
  function resetCustomPalettes() {
    state.colorPalette = null;
    state.alphaPalette = null;
    state.colorIndices = null;
    state.alphaIndices = null;
    state.jointEntries = null;
    pendingPaletteEdit = null;
    if (paletteDialog) paletteDialog.hidden = true;
  }
  function parseHexColor(hex) {
    const match = /^#?([0-9a-fA-F]{6})$/.exec(hex || "");
    return match ? parseInt(match[1], 16) : 0;
  }
  function colorKeyToHex(key) {
    return `#${(key & 16777215).toString(16).padStart(6, "0")}`;
  }
  function alphaValueToHex(value) {
    const hex = Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0");
    return `#${hex}${hex}${hex}`;
  }
  function hexToAlphaValue(hex) {
    const key = parseHexColor(hex);
    const red = key >>> 16 & 255;
    const green = key >>> 8 & 255;
    const blue = key & 255;
    return Math.round(0.299 * red + 0.587 * green + 0.114 * blue);
  }
  function ensurePaletteState(params) {
    const pixels = params.width * params.height;
    const { joint } = currentFlags();
    if (joint && params.colorModel === 0) {
      const valid = state.jointEntries && state.jointEntries.length >= 1 && state.colorIndices && state.colorIndices.length === pixels;
      if (!valid) {
        if (params.jointMaxColors) {
          const limited = buildJointPaletteLimited(params.rgba, params.width, params.height, {
            maxColors: params.jointMaxColors,
            semiColorCount: params.jointSemiColorCount,
            jointPaletteMethod: params.jointPaletteMethod,
            colorPaletteMethod: params.colorPaletteMethod
          });
          state.jointEntries = limited.entries;
          state.colorIndices = limited.indices;
        } else {
          const built = buildJointPalette(params.rgba, params.width, params.height, {
            colorDepth: params.colorDepth,
            alphaDepth: params.alphaDepth,
            colorPaletteMethod: params.colorPaletteMethod,
            alphaPaletteMethod: params.alphaPaletteMethod
          });
          state.jointEntries = built.entries;
          state.colorIndices = built.indices;
        }
      }
      state.colorPalette = null;
      state.alphaPalette = null;
      state.alphaIndices = null;
      return;
    }
    const colorMax = 1 << params.colorDepth;
    const colorValid = state.colorPalette && state.colorPalette.length >= 1 && state.colorPalette.length <= colorMax && state.colorIndices && state.colorIndices.length === pixels;
    if (!colorValid) {
      state.colorPalette = extractColorPalette(
        params.rgba,
        params.width,
        params.height,
        params.colorDepth,
        params.colorPaletteMethod
      );
      state.colorIndices = quantizeToPalette(
        params.rgba,
        params.width,
        params.height,
        state.colorPalette,
        params.colorPaletteMethod
      );
    }
    if (params.alphaDepth) {
      const alphaMax = 1 << params.alphaDepth;
      const alphaValid = state.alphaPalette && state.alphaPalette.length >= 1 && state.alphaPalette.length <= alphaMax && state.alphaIndices && state.alphaIndices.length === pixels;
      if (!alphaValid) {
        state.alphaPalette = extractAlphaPalette(
          params.rgba,
          params.width,
          params.height,
          params.alphaDepth,
          params.alphaPaletteMethod
        );
        state.alphaIndices = quantizeAlphaToPalette(
          params.rgba,
          params.width,
          params.height,
          state.alphaPalette
        );
      }
    } else {
      state.alphaPalette = null;
      state.alphaIndices = null;
    }
  }
  function syncControlsFromImage(image) {
    const joint = !!image.jointPalette;
    const hasAlpha = joint || image.alphaDepth > 0;
    modelSelect.value = "0";
    selectValue(depthSelect, image.colorDepth || 1);
    hasAlphaCheckbox.checked = hasAlpha;
    jointCheckbox.checked = joint;
    selectValue(joint ? jointColorSchemeSelect : colorSchemeSelect, image.colorScheme);
    selectValue(alphaSchemeSelect, image.alphaScheme);
    if (joint && image.colorPalette) {
      const levels = new Set(image.colorPalette.map((entry) => entry[3]));
      let d = 0;
      while (1 << d < levels.size && d < 16) ++d;
      selectValue(alphaDepthSelect, Math.max(1, d));
      selectValue(jointMaxColorsInput, Math.max(2, image.colorPalette.length));
      syncSemiDefault();
      state.jointEntries = image.colorPalette.map(([r, g, b, a]) => [r, g, b, a]);
      state.colorIndices = image.colorIndices;
    } else {
      selectValue(alphaDepthSelect, image.alphaDepth || 1);
    }
  }
  function describeVadg(image, label, bytes) {
    const lines = [
      `\u6587\u4EF6\uFF1A${label}`,
      `\u5C3A\u5BF8\uFF1A${image.width} \xD7 ${image.height}`,
      `\u6A21\u578B\uFF1A${image.colorModel === 0 ? "INDEXED" : "\u975E\u7D22\u5F15\u8272"}`,
      `\u8C03\u8272\u76D8\uFF1A${image.jointPalette ? "\u8054\u5408 RGBA\uFF08bit5\uFF09" : "\u53CC\u5C42\u72EC\u7ACB"}`,
      `\u4F4D\u6DF1\uFF1A\u989C\u8272 ${image.colorDepth} bit / alpha ${image.alphaDepth} bit`,
      `\u65B9\u6848\uFF1A${schemeName(image.colorScheme)} / ${schemeName(image.alphaScheme)}`,
      `\u683C\u5F0F\uFF1A${colorFormatName(image.colorFormat)} / ${alphaFormatName(image.alphaFormat)}`,
      `\u5927\u5C0F\uFF1A${formatBytes(bytes.length)}`
    ];
    if (image.colorLossy || image.alphaLossy) {
      lines.push(`\u6709\u635F\uFF1A\u989C\u8272 ${image.colorLossy ? "\u662F" : "\u5426"} / alpha ${image.alphaLossy ? "\u662F" : "\u5426"}`);
    }
    if (state.sourceBytes && state.sourceBytes.length !== bytes.length) {
      const ratio = (bytes.length / state.sourceBytes.length * 100).toFixed(1);
      lines.push(`\u76F8\u5BF9\u6E90\u6587\u4EF6\uFF1A${ratio}%\uFF08\u6E90 ${formatBytes(state.sourceBytes.length)}\uFF09`);
    }
    if (image.warnings.length) lines.push(`\u8B66\u544A\uFF1A${image.warnings.join("\uFF1B")}`);
    info.textContent = lines.join("\n");
  }
  function showVadg(bytes, label) {
    const image = decodeVadg(bytes);
    resetCustomPalettes();
    syncControlsFromImage(image);
    drawVadgToCanvas(bytes, canvas);
    state.vadgBytes = bytes;
    state.rgba = { width: image.width, height: image.height, rgba: image.rgba };
    state.uniqueColors = countUniqueColors(image.rgba, 257);
    if (image.colorModel === 0 && image.colorPalette && !image.jointPalette) {
      state.colorPalette = image.colorPalette.map(([r, g, b]) => r << 16 | g << 8 | b);
      state.colorIndices = image.colorIndices;
    }
    if (!image.jointPalette && image.alphaDepth && image.alphaPalette) {
      state.alphaPalette = image.alphaPalette.slice();
      state.alphaIndices = image.alphaIndices;
    }
    describeVadg(image, label, bytes);
    updateSizeBadge(bytes);
    sourceInfo.textContent = `${label} \xB7 ${formatBytes(bytes.length)}`;
    encodeButton.disabled = false;
    autoButton.disabled = false;
    saveButton.disabled = false;
    pngButton.disabled = false;
    updateControlState();
  }
  async function openSource(file) {
    if (!file) return;
    setStatus(`\u6B63\u5728\u8BFB\u53D6 ${file.name} \u2026`);
    try {
      const rawBytes = new Uint8Array(await file.arrayBuffer());
      const isVadg = /\.vadg$/i.test(file.name) || file.type === "image/x-vadg";
      if (isVadg) {
        state.sourceBytes = rawBytes;
        state.sourceLabel = file.name;
        showVadg(rawBytes, file.name);
        setStatus("\u5DF2\u52A0\u8F7D VADG\uFF1B\u53EF\u91CD\u65B0\u7F16\u7801\u6216\u5BFC\u51FA PNG");
        return;
      }
      const result = await imageToVadg(file, { returnImage: true, maxSize: 2048 });
      state.sourceBytes = new Uint8Array(await file.arrayBuffer());
      state.sourceLabel = file.name;
      state.rgba = result.image;
      state.vadgBytes = null;
      state.uniqueColors = countUniqueColors(result.image.rgba, 257);
      resetCustomPalettes();
      drawPixels(result.image);
      updateSizeBadge(null);
      sourceInfo.textContent = `${file.name} \xB7 ${result.image.width}\xD7${result.image.height} \xB7 ${formatBytes(state.sourceBytes.length)}`;
      const limited = result.image.width > 2048 || result.image.height > 2048 ? "\uFF08\u5DF2\u6309\u6BD4\u4F8B\u7F29\u5C0F\u5230 2048 px \u4EE5\u5185\uFF09" : "";
      info.textContent = [
        `\u5C3A\u5BF8\uFF1A${result.image.width} \xD7 ${result.image.height}${limited}`,
        `\u4E0D\u540C\u989C\u8272\uFF1A${state.uniqueColors > 256 ? "\u8D85\u8FC7 256" : state.uniqueColors}`,
        "\u8C03\u6574\u53F3\u4FA7\u53C2\u6570\u4F1A\u5373\u65F6\u751F\u6210\u9884\u89C8\uFF1B\u4E5F\u53EF\u70B9\u51FB\u300C\u8F6C\u7801\u4E3A VADG\u300D\u3002"
      ].join("\n");
      encodeButton.disabled = false;
      autoButton.disabled = false;
      saveButton.disabled = true;
      pngButton.disabled = true;
      updateControlState();
      setStatus("\u56FE\u7247\u5DF2\u8F7D\u5165\uFF0C\u53EF\u8C03\u6574\u53C2\u6570\u5373\u65F6\u9884\u89C8");
    } catch (error) {
      setStatus(`\u8BFB\u53D6\u5931\u8D25\uFF1A${error.message}`, true);
    }
  }
  function parseScheme(value, fallback) {
    if (value === "auto") return fallback;
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
  }
  function resolveParams() {
    const { hasAlpha, joint } = currentFlags();
    const model = 0;
    const colorDepth = parseInt(depthSelect.value, 10);
    const alphaDepth = hasAlpha ? parseInt(alphaDepthSelect.value, 10) : 0;
    const useJoint = joint;
    const jointMaxColors = useJoint ? Math.max(2, Math.min(65536, parseInt(jointMaxColorsInput.value, 10) || 16)) : 0;
    const jointSemiColorCount = useJoint ? Math.max(0, Math.min(
      jointMaxColors - 1,
      parseInt(jointSemiCountInput.value, 10) || 0
    )) : 0;
    const parsedJointMethod = parseInt(jointPaletteMethodSelect.value, 10);
    const jointPaletteMethod = Number.isInteger(parsedJointMethod) && parsedJointMethod >= 0 && parsedJointMethod <= 4 ? parsedJointMethod : 4;
    const activeSchemeSelect = useJoint ? jointColorSchemeSelect : colorSchemeSelect;
    let colorScheme = parseScheme(activeSchemeSelect.value, useJoint ? 8 : 4);
    if (colorScheme === 8 && !useJoint) colorScheme = 4;
    const alphaScheme = alphaDepth ? parseScheme(alphaSchemeSelect.value, 8) : 0;
    const params = {
      width: state.rgba.width,
      height: state.rgba.height,
      rgba: state.rgba.rgba,
      colorModel: model,
      colorDepth,
      alphaDepth,
      colorScheme,
      alphaScheme,
      colorPaletteMethod: parseInt(colorPaletteMethodSelect.value, 10),
      alphaPaletteMethod: parseInt(alphaPaletteMethodSelect.value, 10),
      jointPalette: useJoint ? 2 : 0,
      jointMaxColors,
      jointSemiColorCount,
      jointPaletteMethod
    };
    if (model === 0) {
      const pixels = params.width * params.height;
      const colorIndicesValid = state.colorIndices && state.colorIndices.length === pixels;
      const alphaIndicesValid = state.alphaIndices && state.alphaIndices.length === pixels;
      if (useJoint) {
        if (state.jointEntries && state.jointEntries.length >= 1 && colorIndicesValid) {
          params.jointColorPalette = state.jointEntries;
          params.jointIndices = state.colorIndices;
        }
      } else {
        if (state.colorPalette && state.colorPalette.length >= 1 && state.colorPalette.length <= 1 << colorDepth && colorIndicesValid) {
          params.colorPalette = state.colorPalette;
          params.preservePaletteOrder = true;
          params.colorIndices = state.colorIndices;
        }
        if (alphaDepth && state.alphaPalette && state.alphaPalette.length >= 1 && state.alphaPalette.length <= 1 << alphaDepth && alphaIndicesValid) {
          params.alphaPalette = state.alphaPalette;
          params.alphaIndices = state.alphaIndices;
        }
      }
    }
    return { params, model };
  }
  function paletteGridLayout(n) {
    if (n <= 0) return { cols: 0, rows: 0, counts: [] };
    const root = Math.sqrt(n);
    let exact = null;
    for (let c = 1; c <= Math.floor(root); ++c) {
      if (n % c !== 0) continue;
      const r = n / c;
      const ratio = Math.max(c / r, r / c);
      if (!exact || ratio < exact.ratio) exact = { cols: Math.max(c, r), rows: Math.min(c, r), ratio };
    }
    if (exact && (exact.ratio <= 2 || exact.cols <= 8)) {
      return { cols: exact.cols, rows: exact.rows, counts: Array(exact.rows).fill(exact.cols) };
    }
    const rows = n < 5 ? 1 : Math.max(1, Math.round(root));
    const cols = Math.ceil(n / rows);
    const base = Math.floor(n / rows);
    const extra = n % rows;
    const counts = [];
    for (let r = 0; r < rows; ++r) counts.push(base + (r < extra ? 1 : 0));
    return { cols, rows, counts };
  }
  function drawPaletteGrid(canvasEl, values, toCss, countLabel, compact = false, highlight = null, checkerboard = false) {
    const n = values.length;
    const { cols, rows, counts } = paletteGridLayout(n);
    const cell = compact ? n <= 16 ? 14 : n <= 256 ? 7 : n <= 4096 ? 3 : 2 : n <= 16 ? 22 : n <= 256 ? 13 : n <= 4096 ? 5 : 3;
    canvasEl.width = cols * cell;
    canvasEl.height = rows * cell;
    const starts = [];
    let offset = 0;
    for (const c of counts) { starts.push(offset); offset += c; }
    canvasEl.dataset.paletteCols = String(cols);
    canvasEl.dataset.paletteRows = String(rows);
    canvasEl.dataset.paletteRowCounts = counts.join(",");
    canvasEl.dataset.paletteCell = String(cell);
    canvasEl.dataset.paletteCount = String(n);
    const ctx = canvasEl.getContext("2d");
    for (let i = 0; i < n; ++i) {
      let row = 0;
      while (row + 1 < starts.length && i >= starts[row + 1]) ++row;
      const inRow = counts[row];
      const cellWidth = canvasEl.width / inRow;
      const x = (i - starts[row]) * cellWidth;
      const y = row * cell;
      if (checkerboard) {
        const sub = Math.max(2, Math.floor(cell / 2));
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(x, y, cellWidth, cell);
        ctx.fillStyle = "#d6d4ce";
        ctx.fillRect(x, y, sub, sub);
        ctx.fillRect(x + sub, y + sub, cellWidth - sub, cell - sub);
      }
      ctx.fillStyle = toCss(values[i]);
      ctx.fillRect(x, y, cellWidth, cell);
      if (highlight && highlight(values[i])) {
        ctx.strokeStyle = "#d61f4e";
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, cellWidth - 1), Math.max(1, cell - 1));
      }
    }
    countLabel.textContent = String(n);
  }
  function clearPalette(canvasEl, countLabel) {
    canvasEl.width = 1;
    canvasEl.height = 1;
    delete canvasEl.dataset.paletteCols;
    delete canvasEl.dataset.paletteRows;
    delete canvasEl.dataset.paletteRowCounts;
    delete canvasEl.dataset.paletteCell;
    delete canvasEl.dataset.paletteCount;
    countLabel.textContent = "\u2014";
    const ctx = canvasEl.getContext("2d");
    ctx.clearRect(0, 0, 1, 1);
  }
  function paletteIndexFromEvent(canvasEl, event) {
    const count = Number(canvasEl.dataset.paletteCount || 0);
    const cols = Number(canvasEl.dataset.paletteCols || 0);
    const cell = Number(canvasEl.dataset.paletteCell || 0);
    const rowCounts = (canvasEl.dataset.paletteRowCounts || "").split(",").map(Number);
    if (!count || !cols || !cell || !rowCounts.length || rowCounts.some((c) => !Number.isInteger(c) || c < 1)) return null;
    const rect = canvasEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const x = (event.clientX - rect.left) * canvasEl.width / rect.width;
    const y = (event.clientY - rect.top) * canvasEl.height / rect.height;
    const row = Math.floor(y / cell);
    if (row < 0 || row >= rowCounts.length) return null;
    const inRow = rowCounts[row];
    const col = Math.floor(x / (canvasEl.width / inRow));
    if (col < 0 || col >= inRow) return null;
    let index = col;
    for (let r = 0; r < row; ++r) index += rowCounts[r];
    return index < count ? index : null;
  }
  function dialogRGBA() {
    const key = parseHexColor(dialogRgb.value);
    return {
      r: key >>> 16 & 255,
      g: key >>> 8 & 255,
      b: key & 255,
      a: clampAlpha(dialogAlphaNumber.value)
    };
  }
  function updateDialogPreview() {
    if (!pendingPaletteEdit) return;
    if (pendingPaletteEdit.kind === "alpha") {
      const v = hexToAlphaValue(dialogRgb.value);
      dialogPreview.style.background = `rgb(${v},${v},${v})`;
      dialogRgbText.textContent = `gray(${v})`;
      dialogRgbaText.textContent = `alpha = ${v}`;
      return;
    }
    const { r, g, b, a } = dialogRGBA();
    dialogPreview.style.background = `rgba(${r},${g},${b},${a / 255})`;
    dialogRgbText.textContent = `#${(r << 16 | g << 8 | b).toString(16).padStart(6, "0")}`;
    dialogRgbaText.textContent = dialogAlphaRow.hidden ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a})`;
  }
  function openPaletteEditor(canvasEl, kind, event) {
    if (!state.rgba) return;
    const { params } = resolveParams();
    const index = paletteIndexFromEvent(canvasEl, event);
    if (index === null) return;
    ensurePaletteState(params);
    const editKind = kind === "joint" && params.jointPalette === 2 ? "joint" : kind;
    let snapshot;
    if (editKind === "joint") {
      if (!state.jointEntries || index >= state.jointEntries.length) return;
      snapshot = state.jointEntries[index].slice();
      dialogTitle.textContent = `\u7F16\u8F91\u8054\u5408 RGBA \u7B2C ${index + 1} \u9879\uFF08bit5\uFF09`;
      dialogRgb.value = colorKeyToHex(snapshot[0] << 16 | snapshot[1] << 8 | snapshot[2]);
      dialogAlpha.value = String(snapshot[3]);
      dialogAlphaNumber.value = String(snapshot[3]);
      dialogAlphaRow.hidden = false;
    } else if (editKind === "color") {
      if (!state.colorPalette || index >= state.colorPalette.length) return;
      snapshot = state.colorPalette[index];
      dialogTitle.textContent = `\u7F16\u8F91 RGB \u7B2C ${index + 1} \u9879`;
      dialogRgb.value = colorKeyToHex(snapshot);
      dialogAlphaRow.hidden = true;
    } else {
      if (!state.alphaPalette || index >= state.alphaPalette.length) return;
      snapshot = state.alphaPalette[index];
      dialogTitle.textContent = `\u7F16\u8F91 Alpha \u7070\u5EA6\u7B2C ${index + 1} \u9879`;
      dialogRgb.value = alphaValueToHex(snapshot);
      dialogAlphaRow.hidden = true;
    }
    pendingPaletteEdit = {
      kind: editKind,
      index,
      snapshot: Array.isArray(snapshot) ? snapshot.slice() : snapshot
    };
    updateDialogPreview();
    paletteDialog.hidden = false;
    try {
      dialogRgb.focus({ preventScroll: true });
    } catch {
      dialogRgb.focus();
    }
    setStatus(editKind === "joint" ? `\u6B63\u5728\u7F16\u8F91\u8054\u5408 RGBA \u7B2C ${index + 1} \u9879\uFF1A\u53EF\u5206\u522B\u8BBE\u5B9A RGB \u4E0E\u8BE5\u9879 Alpha\u2026` : `\u6B63\u5728\u7F16\u8F91\u8C03\u8272\u76D8\u7B2C ${index + 1} \u9879\u2026`);
  }
  function closePaletteDialog(restore) {
    if (!paletteDialog || paletteDialog.hidden) return;
    if (restore && pendingPaletteEdit) {
      const snapshot = pendingPaletteEdit.snapshot;
      if (pendingPaletteEdit.kind === "joint" && Array.isArray(snapshot)) {
        dialogRgb.value = colorKeyToHex(snapshot[0] << 16 | snapshot[1] << 8 | snapshot[2]);
        dialogAlpha.value = String(snapshot[3]);
        dialogAlphaNumber.value = String(snapshot[3]);
      } else if (pendingPaletteEdit.kind === "color") {
        dialogRgb.value = colorKeyToHex(snapshot);
      } else {
        dialogRgb.value = alphaValueToHex(snapshot);
      }
      applyPaletteEdit();
      setStatus("\u5DF2\u53D6\u6D88\u4FEE\u6539\uFF0C\u8C03\u8272\u76D8\u5DF2\u6062\u590D");
    }
    pendingPaletteEdit = null;
    paletteDialog.hidden = true;
  }
  function applyPaletteEdit() {
    if (!pendingPaletteEdit || !state.rgba) return;
    const { kind, index } = pendingPaletteEdit;
    if (kind === "joint") {
      if (!state.jointEntries || index >= state.jointEntries.length) return;
      const { r, g, b, a } = dialogRGBA();
      const entry = state.jointEntries[index];
      entry[0] = r;
      entry[1] = g;
      entry[2] = b;
      entry[3] = a;
      setStatus(`\u5DF2\u4FEE\u6539\u8054\u5408 RGBA \u7B2C ${index + 1} \u9879\uFF08Alpha=${a}\uFF09\uFF0C\u6B63\u5728\u91CD\u65B0\u7F16\u7801\u2026`);
    } else if (kind === "color") {
      if (!state.colorPalette || index >= state.colorPalette.length) return;
      state.colorPalette[index] = parseHexColor(dialogRgb.value);
      setStatus(`\u5DF2\u4FEE\u6539\u8C03\u8272\u76D8\u7B2C ${index + 1} \u9879\uFF0C\u6B63\u5728\u91CD\u65B0\u7F16\u7801\u2026`);
    } else {
      if (!state.alphaPalette || index >= state.alphaPalette.length) return;
      state.alphaPalette[index] = hexToAlphaValue(dialogRgb.value);
      setStatus(`\u5DF2\u4FEE\u6539 Alpha \u8C03\u8272\u76D8\u7B2C ${index + 1} \u9879\uFF0C\u6B63\u5728\u91CD\u65B0\u7F16\u7801\u2026`);
    }
    scheduleLivePreview();
  }
  for (const control of [dialogRgb, dialogAlpha, dialogAlphaNumber]) {
    control.addEventListener("input", () => {
      if (control === dialogAlpha) dialogAlphaNumber.value = dialogAlpha.value;
      if (control === dialogAlphaNumber) dialogAlpha.value = clampAlpha(dialogAlphaNumber.value);
      updateDialogPreview();
      applyPaletteEdit();
    });
  }
  dialogOk.addEventListener("click", () => {
    closePaletteDialog(false);
    setStatus("\u53D6\u8272\u6846\u4FEE\u6539\u5DF2\u5E94\u7528");
  });
  dialogCancel.addEventListener("click", () => closePaletteDialog(true));
  paletteDialog.addEventListener("click", (event) => {
    if (event.target === paletteDialog) closePaletteDialog(true);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !paletteDialog.hidden) closePaletteDialog(true);
  });
  function updateControlState() {
    const hasImage = !!state.rgba;
    if (hasImage) syncSemiDefault();
    const { params } = hasImage ? resolveParams() : { params: null };
    const indexed = true;
    const { hasAlpha, joint } = currentFlags();
    const useJoint = joint && indexed;
    rgbGroup.disabled = useJoint;
    alphaGroup.disabled = !hasAlpha || useJoint || !hasImage;
    jointGroup.disabled = !useJoint || !hasImage;
    depthSelect.disabled = rgbGroup.disabled || !hasImage;
    colorPaletteMethodSelect.disabled = rgbGroup.disabled || !indexed;
    colorSchemeSelect.disabled = rgbGroup.disabled;
    const semiAvailable = sourceHasSemiPixels();
    jointMaxColorsInput.disabled = jointGroup.disabled;
    jointSemiCountInput.disabled = jointGroup.disabled || !semiAvailable;
    if (!semiAvailable) jointSemiCountInput.value = "0";
    jointPaletteMethodSelect.disabled = jointGroup.disabled;
    jointColorSchemeSelect.disabled = jointGroup.disabled;
    alphaDepthSelect.disabled = alphaGroup.disabled;
    alphaSchemeSelect.disabled = alphaGroup.disabled;
    alphaPaletteMethodSelect.disabled = alphaGroup.disabled || !indexed;
    const depthLabel = document.getElementById("color-depth-label");
    if (depthLabel) depthLabel.textContent = indexed ? "\u989C\u8272\u4F4D\u6DF1\uFF08\u7D22\u5F15\uFF09" : "\u989C\u8272\u4F4D\u6DF1\uFF08\u6BCF\u901A\u9053\uFF09";
    for (const option of depthSelect.options) {
      const d = parseInt(option.value, 10);
      option.textContent = indexed ? `${d} bit\uFF08${1 << d} \u8272\uFF09` : `${d} bit\uFF08${1 << d} \u7EA7/\u901A\u9053\uFF09`;
    }
    for (const option of alphaDepthSelect.options) {
      const d = parseInt(option.value, 10);
      option.textContent = indexed ? `${d} bit\uFF08${1 << d} \u7EA7\uFF09` : `${d} bit\uFF08${1 << d} \u7EA7/\u50CF\u7D20\uFF09`;
    }
    jointCheckbox.disabled = !hasAlpha || !indexed;
    semiLegend.hidden = !useJoint;
    if (!hasImage || !indexed) {
      clearPalette(rgbPaletteCanvas, rgbPaletteCount);
      clearPalette(alphaPaletteCanvas, alphaPaletteCount);
      clearPalette(jointPaletteCanvas, jointPaletteCount);
      return;
    }
    ensurePaletteState(params);
    if (useJoint) {
      const actualSemi = state.jointEntries ? state.jointEntries.filter((e) => e[3] > 0 && e[3] < 255).length : 0;
      if ((parseInt(jointSemiCountInput.value, 10) || 0) !== actualSemi) {
        jointSemiCountInput.value = String(actualSemi);
      }
      drawPaletteGrid(
        jointPaletteCanvas,
        state.jointEntries,
        (entry) => `rgba(${entry[0]},${entry[1]},${entry[2]},${(entry[3] / 255).toFixed(3)})`,
        jointPaletteCount,
        false,
        (entry) => entry[3] > 8 && entry[3] < 255,
        true
      );
      clearPalette(rgbPaletteCanvas, rgbPaletteCount);
      clearPalette(alphaPaletteCanvas, alphaPaletteCount);
    } else {
      clearPalette(jointPaletteCanvas, jointPaletteCount);
      drawPaletteGrid(
        rgbPaletteCanvas,
        state.colorPalette,
        (key) => `rgb(${key >>> 16 & 255},${key >>> 8 & 255},${key & 255})`,
        rgbPaletteCount
      );
      if (params.alphaDepth) {
        drawPaletteGrid(alphaPaletteCanvas, state.alphaPalette, (v) => `rgb(${v},${v},${v})`, alphaPaletteCount, true);
      } else {
        clearPalette(alphaPaletteCanvas, alphaPaletteCount);
      }
    }
  }
  function encodeAndPreview(announce) {
    if (!state.rgba) return;
    try {
      updateControlState();
      const { params } = resolveParams();
      const bytes = encodeVadg(params);
      const image = decodeVadg(bytes);
      drawPixels(image);
      state.vadgBytes = bytes;
      describeVadg(image, `${state.sourceLabel.replace(/\.[^.]+$/, "")}.vadg`, bytes);
      updateSizeBadge(bytes);
      saveButton.disabled = false;
      pngButton.disabled = false;
      if (announce) setStatus(`\u8F6C\u7801\u5B8C\u6210\uFF1A${formatBytes(bytes.length)}`);
    } catch (error) {
      setStatus(`\u8F6C\u7801\u5931\u8D25\uFF1A${error.message}`, true);
    }
  }
  function autoEncodeAndPreview() {
    if (!state.rgba) return;
    try {
      clearTimeout(liveTimer);
      const { bytes, analysis } = encodeVadgAutoDetailed({
        width: state.rgba.width,
        height: state.rgba.height,
        rgba: state.rgba.rgba
      });
      const image = decodeVadg(bytes);
      resetCustomPalettes();
      syncControlsFromImage(image);
      drawPixels(image);
      state.vadgBytes = bytes;
      describeVadg(image, `${state.sourceLabel.replace(/\.[^.]+$/, "")}.vadg`, bytes);
      updateSizeBadge(bytes);
      saveButton.disabled = false;
      pngButton.disabled = false;
      const schemeLabel = (id) => ({ 0: "S0", 4: "S4", 8: "S8" })[id] || `0x${id.toString(16)}`;
      info.textContent += [
        "",
        "[\u81EA\u52A8\u4F18\u5316]",
        `\u8C03\u8272\u76D8\uFF1A${analysis.jointPalette ? "\u8054\u5408 RGBA\uFF08\u5DF2\u4E0E\u53CC\u5C42\u76D8\u6BD4\u8F83\u4F53\u79EF\uFF09" : "\u53CC\u5C42\u72EC\u7ACB"}`,
        `\u989C\u8272\uFF1A${analysis.rawColors} \u79CD \u2192 \u805A\u7C7B\u540E ${analysis.clusteredColors} \u79CD \u2192 ${analysis.colorDepth} \u4F4D`,
        `Alpha\uFF1A${analysis.rawAlpha} \u7EA7 \u2192 \u805A\u7C7B\u540E ${analysis.clusteredAlpha} \u7EA7 \u2192 ${analysis.alphaDepth} \u4F4D`,
        `\u65B9\u6848\uFF1A\u989C\u8272\u5C42 ${schemeLabel(analysis.chosenColorScheme)} / Alpha \u5C42 ${schemeLabel(analysis.chosenAlphaScheme)}\uFF08\u4ECE ${analysis.candidates.length} \u79CD\u7EC4\u5408\u4E2D\u9009\u6700\u5C0F\uFF09`,
        `\u7ED3\u679C\uFF1A${formatBytes(bytes.length)}`
      ].join("\n");
      setStatus(`\u81EA\u52A8\u4F18\u5316\u5B8C\u6210\uFF1A${formatBytes(bytes.length)}\uFF0C\u4F4D\u6DF1 ${analysis.colorDepth}/${analysis.alphaDepth}`);
    } catch (error) {
      setStatus(`\u81EA\u52A8\u4F18\u5316\u5931\u8D25\uFF1A${error.message}`, true);
    }
  }
  function scheduleLivePreview() {
    if (!state.rgba) return;
    updateControlState();
    clearTimeout(liveTimer);
    liveTimer = setTimeout(() => encodeAndPreview(false), 90);
  }
  document.getElementById("sample").addEventListener("click", async () => {
    const text = document.getElementById("sample-data").textContent.trim();
    const dataUrl = `data:application/octet-stream;base64,${text}`;
    try {
      await render(canvas, dataUrl);
      const bytes = base64ToBytes(text);
      state.sourceBytes = bytes;
      state.sourceLabel = "builtin_sample.vadg";
      showVadg(bytes, "builtin_sample.vadg\uFF08\u5185\u7F6E\u6837\u4F8B\uFF09");
      setStatus("\u5185\u7F6E\u6837\u4F8B\u5DF2\u52A0\u8F7D");
    } catch (error) {
      setStatus(`\u52A0\u8F7D\u5931\u8D25\uFF1A${error.message}`, true);
    }
  });
  fileInput.addEventListener("change", () => openSource(fileInput.files && fileInput.files[0]));
  encodeButton.addEventListener("click", () => {
    clearTimeout(liveTimer);
    encodeAndPreview(true);
  });
  autoButton.addEventListener("click", () => autoEncodeAndPreview());
  saveButton.addEventListener("click", () => {
    if (!state.vadgBytes) return;
    const name = state.sourceLabel.replace(/\.[^.]+$/, "") + ".vadg";
    downloadVadg(state.vadgBytes, name);
    setStatus(`\u5DF2\u4E0B\u8F7D ${name}`);
  });
  pngButton.addEventListener("click", async () => {
    if (!state.vadgBytes && !state.rgba) return;
    try {
      const blob = state.vadgBytes ? await vadgToPngBlob(state.vadgBytes) : await new Promise((resolve, reject) => {
        canvas.toBlob((result) => result ? resolve(result) : reject(new Error("PNG encoding failed")), "image/png");
      });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "vadg-preview.png";
      link.click();
      URL.revokeObjectURL(url);
      setStatus("\u5DF2\u5BFC\u51FA PNG");
    } catch (error) {
      setStatus(`PNG \u5BFC\u51FA\u5931\u8D25\uFF1A${error.message}`, true);
    }
  });
  for (const type of ["dragover", "dragenter"]) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.add("over");
    });
  }
  for (const type of ["dragleave", "drop"]) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.remove("over");
    });
  }
  dropzone.addEventListener("drop", (event) => openSource(event.dataTransfer.files && event.dataTransfer.files[0]));
  colorPaletteMethodSelect.addEventListener("change", () => {
    resetCustomPalettes();
    scheduleLivePreview();
  });
  for (const select of [alphaDepthSelect, alphaPaletteMethodSelect]) {
    select.addEventListener("change", () => {
      const { hasAlpha, joint } = currentFlags();
      const wasJoint = hasAlpha && joint;
      resetCustomPalettes();
      scheduleLivePreview();
      if (wasJoint && state.jointEntries) {
        const n = state.jointEntries.length;
        const levels = new Set(state.jointEntries.map((entry) => entry[3])).size;
        let d = 0;
        while (1 << d < n && d < 16) ++d;
        const label = select === alphaDepthSelect ? `${select.value} bit\uFF08\u4E0A\u9650 ${1 << Number(select.value)} \u7EA7\uFF09` : select.options[select.selectedIndex].textContent;
        setStatus(`\u5DF2\u6309 Alpha ${label} \u91CD\u65B0\u91CF\u5316\uFF1A\u8054\u5408\u76D8 ${levels} \u4E2A\u900F\u660E\u5EA6\u7EA7 / ${n} \u9879\uFF08\u6587\u4EF6\u5934\u7D22\u5F15\u4F4D\u6DF1 ${n <= 1 ? 0 : d} bit\uFF09`);
      }
    });
  }
  depthSelect.addEventListener("change", () => {
    const { hasAlpha, joint } = currentFlags();
    const wasJoint = hasAlpha && joint;
    resetCustomPalettes();
    scheduleLivePreview();
    if (wasJoint && state.jointEntries) {
      const n = state.jointEntries.length;
      let d = 0;
      while (1 << d < n && d < 16) ++d;
      const fileDepth = n <= 1 ? 0 : d;
      setStatus(`\u5DF2\u6309 ${depthSelect.value} bit \u4ECE\u539F\u59CB\u50CF\u7D20\u91CD\u65B0\u91CF\u5316\u8054\u5408\u8C03\u8272\u76D8\uFF1A${n} \u9879\uFF08\u6587\u4EF6\u5934\u7D22\u5F15\u4F4D\u6DF1 ${fileDepth} bit\uFF09`);
    }
  });
  function syncSemiDefault() {
    const n = Math.max(2, Math.min(65536, parseInt(jointMaxColorsInput.value, 10) || 16));
    jointSemiCountInput.max = String(Math.max(0, n - 1));
    if (!sourceHasSemiPixels()) {
      jointSemiCountInput.value = "0";
      jointSemiCountInput.dataset.auto = "1";
      return;
    }
    if (jointSemiCountInput.dataset.auto === "0") return;
    jointSemiCountInput.value = String(Math.min(n - 1, Math.round(n * 0.2)));
    jointSemiCountInput.dataset.auto = "1";
  }
  syncSemiDefault();
  for (const control of [jointMaxColorsInput, jointSemiCountInput]) {
    if (control === jointMaxColorsInput) {
      control.addEventListener("input", syncSemiDefault);
    } else {
      control.addEventListener("input", () => {
        jointSemiCountInput.dataset.auto = "0";
      });
    }
    control.addEventListener("change", () => {
      const { hasAlpha, joint } = currentFlags();
      const wasJoint = hasAlpha && joint;
      resetCustomPalettes();
      scheduleLivePreview();
      if (wasJoint && state.jointEntries) {
        const n = state.jointEntries.length;
        let d = 0;
        while (1 << d < n && d < 16) ++d;
        const levels = new Set(state.jointEntries.map((entry) => entry[3])).size;
        const label = control === jointMaxColorsInput ? `\u4E0A\u9650 ${control.value} \u9879` : `\u9884\u7559 ${control.value} \u4E2A\u534A\u900F\u660E\u9879`;
        setStatus(`\u5DF2\u6309\u8054\u5408\u76D8 ${label} \u91CD\u65B0\u9009\u8272\uFF1A${n} \u9879 / ${levels} \u4E2A Alpha \u7EA7\uFF08\u6587\u4EF6\u5934\u7D22\u5F15\u4F4D\u6DF1 ${n <= 1 ? 0 : d} bit\uFF09`);
      }
    });
  }
  for (const control of [hasAlphaCheckbox, jointCheckbox]) {
    control.addEventListener("change", () => {
      if (!hasAlphaCheckbox.checked) jointCheckbox.checked = false;
      resetCustomPalettes();
      scheduleLivePreview();
      setStatus(hasAlphaCheckbox.checked && jointCheckbox.checked ? "\u5DF2\u5207\u6362\u5230\u8054\u5408 RGBA \u8C03\u8272\u76D8\uFF1ARGB / Alpha \u7EC4\u7981\u7528\uFF0C\u8054\u5408\u76D8\u7EC4\u542F\u7528" : "\u5DF2\u5207\u6362\u5230\u72EC\u7ACB\u8C03\u8272\u76D8\uFF1ARGB / Alpha \u7EC4\u6062\u590D\uFF0C\u8054\u5408\u76D8\u7EC4\u7981\u7528");
    });
  }
  colorSchemeSelect.addEventListener("change", () => {
    jointColorSchemeSelect.value = colorSchemeSelect.value === "8" ? "4" : colorSchemeSelect.value;
    scheduleLivePreview();
  });
  jointColorSchemeSelect.addEventListener("change", () => {
    colorSchemeSelect.value = jointColorSchemeSelect.value === "8" ? "4" : jointColorSchemeSelect.value;
    scheduleLivePreview();
  });
  jointPaletteMethodSelect.addEventListener("change", () => {
    resetCustomPalettes();
    scheduleLivePreview();
    const { hasAlpha, joint } = currentFlags();
    if (hasAlpha && joint) {
      const label = jointPaletteMethodSelect.options[jointPaletteMethodSelect.selectedIndex].textContent;
      setStatus(`\u5DF2\u6309\u8054\u5408\u76D8\u300C${label}\u300D\u91CD\u65B0\u9009\u8272`);
    }
  });
  alphaSchemeSelect.addEventListener("change", scheduleLivePreview);
  rgbPaletteCanvas.addEventListener("click", (event) => openPaletteEditor(rgbPaletteCanvas, "color", event));
  alphaPaletteCanvas.addEventListener("click", (event) => openPaletteEditor(alphaPaletteCanvas, "alpha", event));
  jointPaletteCanvas.addEventListener("click", (event) => openPaletteEditor(jointPaletteCanvas, "joint", event));
  updateControlState();
  updateSizeBadge(null);
  setStatus("\u6253\u5F00 .vadg \u67E5\u770B\uFF0C\u6216\u6253\u5F00 PNG / JPEG / WebP \u7B49\u56FE\u7247\u8F6C\u7801\u4E3A .vadg");
})();
