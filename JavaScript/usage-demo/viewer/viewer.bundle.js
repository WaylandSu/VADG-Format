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
  function contextId(radius, plane, higher2, leftBit, topBit, diagLeft, diagRight) {
    if (radius === 0)
      return plane * 32 + higher2 * 4 + (leftBit | topBit << 1);
    return plane * 32 + higher2 * 4 + (leftBit | topBit << 1 | diagLeft << 2 | diagRight << 3);
  }
  function decodeAlphaPlane(input, params, ctx, expectedSize) {
    if (ctx.colorModel !== 0 || ctx.layer !== 0 && ctx.layer !== 1 || ctx.depth < 1 || ctx.depth > 16)
      fail("ALPHA_PLANE_CTX: valid only for INDEXED alpha or color layers");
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
    const supported = (s) => s === 0 || s === 8 || s === 255;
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
    if (algorithmId === 8) return new Uint8Array([1, 0, 0, 0]);
    return new Uint8Array(0);
  }
  function deriveStages(schemeId, colorModel, depth, finalSize) {
    const ids = expandScheme(schemeId, colorModel, depth);
    if (!ids) return null;
    return ids.map((id) => ({ algorithmId: id, params: defaultStageParams(id), compressedSize: finalSize }));
  }
  function expandScheme(schemeId, colorModel, depth) {
    const indexed = colorModel === 0;
    switch (schemeId) {
      case 0:
        return [];
      case 8:
        if (!indexed) fail("S8 is INDEXED only");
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
      layer.stages = deriveStages(scheme, ctx.colorModel, ctx.depth, layer.finalBlob.length) || [];
    } else if (!compact && scheme !== 255) {
      const expected = expandScheme(scheme, ctx.colorModel, ctx.depth);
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
  var DEFAULT_SEMI_SLOT_BASE_N = 8;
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
    if (scheme === SCHEMES.ALPHA_PLANE_CTX) {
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
    const weights = [1, 1, 1, alphaWeight];
    const allPoints = entries.length > 32 ? entries.map((e, i) => [e[0], e[1], e[2], e[3], i]) : null;
    const allTree = allPoints && buildKdTree(allPoints, weights);
    const visibleTree = allPoints && buildKdTree(
      allPoints.filter((p) => p[3] !== 0),
      weights
    );
    const nearest = (r, g, b, a) => {
      if (allTree) {
        const tree = a > transparentMax && visibleTree ? visibleTree : allTree;
        const state2 = { index: 0, distance: Infinity };
        nearestByKdTree(tree, [r, g, b, a], weights, state2);
        return state2.index;
      }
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
        semiColorCount === null ? Math.max(0, Math.floor(Math.log2(maxColors / DEFAULT_SEMI_SLOT_BASE_N))) : semiColorCount,
        Math.max(0, budget - 1)
      );
      opaqueSlots = budget - semiSlots;
    }
    if (semiSlots > 0 && hasOpaque && maxColors <= 32) {
      const opaqueCounts = Array.from(combos.values()).filter((e) => e.a === 255).map((e) => e.count).sort((a, b) => b - a);
      const opaqueTotal = opaqueCounts.reduce((sum, c) => sum + c, 0);
      if (opaqueTotal > 0) {
        const opaqueCoverage = (slots) => {
          let covered = 0;
          for (let i = 0; i < Math.min(slots, opaqueCounts.length); ++i) covered += opaqueCounts[i];
          return covered / opaqueTotal;
        };
        while (semiSlots > 0 && opaqueCoverage(budget - semiSlots) <= outlineCoverage) {
          --semiSlots;
        }
        opaqueSlots = budget - semiSlots;
      }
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
    const tree = rgbPaletteTree(palette, perceptual);
    for (let i = 0; i < pixels; ++i) {
      const key = rgba[i * 4] << 16 | rgba[i * 4 + 1] << 8 | rgba[i * 4 + 2];
      out[i] = nearestColor(key, palette, cache, perceptual, tree);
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
  function buildKdTree(points, weights) {
    if (!points.length) return null;
    const dims = weights.length;
    const build = (items) => {
      const lo = new Array(dims).fill(255), hi = new Array(dims).fill(0);
      for (const p of items) {
        for (let d = 0; d < dims; ++d) {
          if (p[d] < lo[d]) lo[d] = p[d];
          if (p[d] > hi[d]) hi[d] = p[d];
        }
      }
      let axis = 0, bestSpan = -1;
      for (let d = 0; d < dims; ++d) {
        const span = (hi[d] - lo[d]) * weights[d];
        if (span > bestSpan) {
          bestSpan = span;
          axis = d;
        }
      }
      items.sort((a, b) => a[axis] - b[axis] || a[dims] - b[dims]);
      const mid = items.length >> 1;
      return {
        lo,
        hi,
        axis,
        point: items[mid],
        left: mid ? build(items.slice(0, mid)) : null,
        right: mid + 1 < items.length ? build(items.slice(mid + 1)) : null
      };
    };
    return build(points.slice());
  }
  function nearestByKdTree(tree, query, weights, state2) {
    if (!tree) return;
    let bound = 0;
    for (let d = 0; d < weights.length; ++d) {
      const v = query[d], lo = tree.lo[d], hi = tree.hi[d];
      const gap = v < lo ? lo - v : v > hi ? v - hi : 0;
      bound += gap * gap * weights[d];
    }
    if (bound > state2.distance) return;
    const p = tree.point;
    let distance = 0;
    for (let d = 0; d < weights.length; ++d) {
      const gap = query[d] - p[d];
      distance += gap * gap * weights[d];
    }
    if (distance < state2.distance || distance === state2.distance && p[weights.length] < state2.index) {
      state2.distance = distance;
      state2.index = p[weights.length];
    }
    const split = query[tree.axis] <= p[tree.axis];
    if (split) {
      nearestByKdTree(tree.left, query, weights, state2);
      nearestByKdTree(tree.right, query, weights, state2);
    } else {
      nearestByKdTree(tree.right, query, weights, state2);
      nearestByKdTree(tree.left, query, weights, state2);
    }
  }
  function rgbPaletteTree(palette, perceptual) {
    if (palette.length <= 32) return null;
    const weights = perceptual ? [30, 59, 11] : [1, 1, 1];
    return buildKdTree(palette.map((p, i) => [
      p >>> 16 & 255,
      p >>> 8 & 255,
      p & 255,
      i
    ]), weights);
  }
  function nearestColor(key, palette, cache, perceptual = false, tree = null) {
    const cached = cache.get(key);
    if (cached !== void 0) return cached;
    const r = key >>> 16 & 255, g = key >>> 8 & 255, b = key & 255;
    let best = 0, bestDist = Infinity;
    if (tree) {
      const state2 = { index: 0, distance: Infinity };
      nearestByKdTree(tree, [r, g, b], perceptual ? [30, 59, 11] : [1, 1, 1], state2);
      best = state2.index;
      bestDist = state2.distance;
    } else {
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
    const colorScheme = options.colorScheme === void 0 ? colorModel === 0 ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.NONE : options.colorScheme;
    const alphaScheme = options.alphaScheme === void 0 ? colorModel === 0 ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.NONE : options.alphaScheme;
    for (const s of [colorScheme, alphaScheme]) {
      if (![0, 8].includes(s)) fail(`unsupported scheme 0x${Number(s).toString(16)}`);
    }
    if (colorModel === 0 && colorDepth === 0 && colorScheme !== SCHEMES.NONE)
      fail("color_depth=0 requires color scheme S0");
    if (colorModel === 1 && (colorScheme === SCHEMES.ALPHA_PLANE_CTX || alphaScheme === SCHEMES.ALPHA_PLANE_CTX))
      fail("S8 is INDEXED only");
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
      const paletteTree = rgbPaletteTree(palette, perceptual);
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
          const idx = nearestColor(key, palette, cache, perceptual, paletteTree);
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
      colorScheme: options.colorScheme === void 0 ? autoIndexed ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.NONE : options.colorScheme,
      alphaScheme: options.alphaScheme === void 0 ? autoIndexed ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.NONE : options.alphaScheme,
      layerOrder: options.layerOrder,
      lossy: options.lossy
    });
  }

  // ../codec-lib/src/quality.js
  var DEFAULT_TRANSPARENT_MAX = 8;
  var DEFAULT_MAX_SAMPLES = 65536;
  var DEFAULT_TOLERANCE = 32;
  var DE_SCALE = 100 / 255;
  function normalizePixels(source, width, height) {
    let w = width, h = height, bytes;
    if (ArrayBuffer.isView(source)) {
      bytes = new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    } else if (source instanceof ArrayBuffer) {
      bytes = new Uint8Array(source);
    } else if (source && (source.rgba || source.data)) {
      bytes = source.rgba || source.data;
      w = source.width;
      h = source.height;
    } else {
      throw new TypeError("expected ImageData-like object, RGBA typed array or ArrayBuffer");
    }
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
      throw new TypeError("invalid image dimensions");
    if (!bytes || bytes.length < w * h * 4) throw new TypeError("RGBA buffer too short");
    return { width: w, height: h, rgba: bytes };
  }
  var XN = 0.95047;
  var YN = 1;
  var ZN = 1.08883;
  var srgbToLinear = (v) => {
    const u = v / 255;
    return u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
  };
  var labPivot = (v) => v > 8856e-6 ? Math.cbrt(v) : 7.787 * v + 16 / 116;
  function rgbToLab(r, g, b, out) {
    const lr = srgbToLinear(r), lg = srgbToLinear(g), lb = srgbToLinear(b);
    const x = labPivot((lr * 0.4124 + lg * 0.3576 + lb * 0.1805) / XN);
    const y = labPivot((lr * 0.2126 + lg * 0.7152 + lb * 0.0722) / YN);
    const z = labPivot((lr * 0.0193 + lg * 0.1192 + lb * 0.9505) / ZN);
    out[0] = 116 * y - 16;
    out[1] = 500 * (x - y);
    out[2] = 200 * (y - z);
  }
  function scoreQualitySampled(original, reconstructedAt, width, height, options = {}) {
    const a = normalizePixels(original, width, height);
    if (typeof reconstructedAt !== "function") throw new TypeError("expected a reconstruction callback");
    const cutoff = options.transparentCutoff === void 0 ? DEFAULT_TRANSPARENT_MAX : options.transparentCutoff;
    const tolerance = options.tolerance === void 0 ? DEFAULT_TOLERANCE : Math.max(1, Number(options.tolerance) || DEFAULT_TOLERANCE);
    const maxSamples = Math.max(1, options.maxSamples === void 0 ? DEFAULT_MAX_SAMPLES : Math.floor(options.maxSamples));
    const pixels = a.width * a.height;
    const step = options.step === void 0 ? Math.max(1, Math.floor(pixels / maxSamples)) : Math.max(1, Math.floor(options.step));
    const scratch = new Uint8Array(4);
    const labA = new Float64Array(3), labB = new Float64Array(3);
    let fidelitySum = 0, errorSum = 0, count = 0, maxError = 0, samples = 0;
    for (let i = 0; i < pixels; i += step) {
      reconstructedAt(i, scratch);
      const srcAlpha = a.rgba[i * 4 + 3];
      let delta;
      if (srcAlpha <= cutoff) {
        delta = Math.abs(srcAlpha - scratch[3]) * DE_SCALE;
        errorSum += Math.abs(srcAlpha - scratch[3]);
        ++count;
      } else {
        rgbToLab(a.rgba[i * 4], a.rgba[i * 4 + 1], a.rgba[i * 4 + 2], labA);
        rgbToLab(scratch[0], scratch[1], scratch[2], labB);
        const colourDelta = Math.hypot(
          labA[0] - labB[0],
          labA[1] - labB[1],
          labA[2] - labB[2]
        ) * (srcAlpha / 255);
        const alphaDelta = Math.abs(srcAlpha - scratch[3]) * DE_SCALE;
        delta = Math.max(colourDelta, alphaDelta);
        for (let c = 0; c < 4; ++c) {
          const error = Math.abs(a.rgba[i * 4 + c] - scratch[c]);
          errorSum += error;
          if (error > maxError) maxError = error;
        }
        count += 4;
      }
      fidelitySum += Math.max(0, 1 - delta / tolerance);
      ++samples;
    }
    const mae = count ? errorSum / count : 0;
    return {
      quality: samples ? fidelitySum / samples : 1,
      mae,
      maxError,
      samples,
      totalPixels: pixels
    };
  }
  function scoreRgbaQuality(original, reconstructed, width, height, options = {}) {
    const a = normalizePixels(original, width, height);
    const b = normalizePixels(reconstructed, width, height);
    if (a.width !== b.width || a.height !== b.height)
      throw new TypeError("original and reconstructed images have different dimensions");
    return scoreQualitySampled(a, (i, out) => {
      out[0] = b.rgba[i * 4];
      out[1] = b.rgba[i * 4 + 1];
      out[2] = b.rgba[i * 4 + 2];
      out[3] = b.rgba[i * 4 + 3];
    }, a.width, a.height, options).quality;
  }

  // ../codec-lib/src/auto.js
  var ONE_CLICK_QUALITY = 0.925;
  var ONE_CLICK_MAX_COLORS = 4096;
  var ONE_CLICK_TRANSPARENT_MAX = 8;
  var ONE_CLICK_DOMINANT_MIN_SHARE = 0.03;
  var ONE_CLICK_TIME_BUDGET_MS = 8e3;
  var ONE_CLICK_SEARCH_SAMPLES = 8192;
  function normalizeOneClickInput(input, width, height) {
    let w = width, h = height, bytes;
    if (ArrayBuffer.isView(input)) {
      bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    } else if (input instanceof ArrayBuffer) {
      bytes = new Uint8Array(input);
    } else if (input && (input.data || input.rgba)) {
      bytes = input.data || input.rgba;
      w = input.width;
      h = input.height;
    } else {
      throw new TypeError("expected ImageData-like object, RGB(A) typed array or ArrayBuffer");
    }
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
      throw new TypeError("invalid image dimensions");
    const pixels = w * h;
    if (!bytes || bytes.length < pixels * 3) throw new TypeError("pixel buffer too short");
    let rgba = bytes;
    if (bytes.length < pixels * 4) {
      rgba = new Uint8Array(pixels * 4);
      for (let i = 0, j = 0; i < pixels; ++i, j += 3) {
        rgba[i * 4] = bytes[j];
        rgba[i * 4 + 1] = bytes[j + 1];
        rgba[i * 4 + 2] = bytes[j + 2];
        rgba[i * 4 + 3] = 255;
      }
    }
    return { width: w, height: h, rgba };
  }
  function oneClickAlphaStats(rgba, width, height) {
    const pixels = width * height;
    let opaque = true, semi = false;
    for (let i = 0; i < pixels; ++i) {
      const a = rgba[i * 4 + 3];
      if (a !== 255) opaque = false;
      if (a > ONE_CLICK_TRANSPARENT_MAX && a < 255) semi = true;
    }
    return { opaque, semi };
  }
  function oneClickRgbQuality(rgba, width, height, palette, indices) {
    return scoreQualitySampled({ width, height, rgba }, (i, out) => {
      const key = palette[indices[i]];
      out[0] = key >>> 16 & 255;
      out[1] = key >>> 8 & 255;
      out[2] = key & 255;
      out[3] = 255;
    }, width, height).quality;
  }
  function oneClickSampledView(rgba, width, height, keepAlpha = false) {
    const pixels = width * height;
    const step = Math.max(1, Math.floor(pixels / ONE_CLICK_SEARCH_SAMPLES));
    if (step === 1) return { rgba, width, height, step };
    const count = Math.ceil(pixels / step);
    const sampled = new Uint8Array(count * 4);
    for (let i = 0, j = 0; i < pixels; i += step, ++j) {
      sampled[j * 4] = rgba[i * 4];
      sampled[j * 4 + 1] = rgba[i * 4 + 1];
      sampled[j * 4 + 2] = rgba[i * 4 + 2];
      sampled[j * 4 + 3] = keepAlpha ? rgba[i * 4 + 3] : 255;
    }
    return { rgba: sampled, width: count, height: 1, step };
  }
  function oneClickFindRgb(rgba, width, height, targetQuality, maxColors) {
    const sampled = oneClickSampledView(rgba, width, height);
    const dominantColorFloor = oneClickDominantColorFloor(rgba, width, height);
    const maxDepth = Math.min(12, Math.floor(Math.log2(maxColors)));
    const candidates = [];
    let best = null;
    for (let depth = 1; depth <= maxDepth; ++depth) {
      const n = 1 << depth;
      if (n < dominantColorFloor) continue;
      const palette = extractColorPalette(
        sampled.rgba,
        sampled.width,
        1,
        depth,
        PALETTE_METHODS.SELECTIVE
      );
      const indices = quantizeToPalette(
        sampled.rgba,
        sampled.width,
        1,
        palette,
        PALETTE_METHODS.SELECTIVE
      );
      const quality = scoreQualitySampled({ width, height, rgba }, (i, out) => {
        const key = palette[indices[i / sampled.step]];
        out[0] = key >>> 16 & 255;
        out[1] = key >>> 8 & 255;
        out[2] = key & 255;
        out[3] = 255;
      }, width, height, { step: sampled.step }).quality;
      candidates.push({ maxColors: n, quality });
      const candidate = { depth, quality };
      if (!best || quality > best.quality) best = candidate;
      if (quality >= targetQuality) break;
    }
    return { candidate: best, candidates, dominantColorFloor };
  }
  function oneClickEncodeRgbAtDepth(rgba, width, height, depth) {
    const palette = extractColorPalette(
      rgba,
      width,
      height,
      depth,
      PALETTE_METHODS.SELECTIVE
    );
    const indices = quantizeToPalette(rgba, width, height, palette, PALETTE_METHODS.SELECTIVE);
    const quality = oneClickRgbQuality(rgba, width, height, palette, indices);
    let best = null;
    for (const scheme of [SCHEMES.NONE, SCHEMES.ALPHA_PLANE_CTX]) {
      const bytes = encodeVadg({
        width,
        height,
        rgba,
        colorModel: 0,
        colorDepth: depth,
        alphaDepth: 0,
        colorScheme: scheme,
        alphaScheme: 0,
        colorPalette: palette,
        colorIndices: indices,
        preservePaletteOrder: true
      });
      if (!best || bytes.length < best.bytes.length) best = { bytes, scheme };
    }
    return { ...best, quality, paletteEntries: palette.length, depth };
  }
  function oneClickEncodeRgb(rgba, width, height, plan, targetQuality, maxColors) {
    const maxDepth = Math.min(12, Math.floor(Math.log2(maxColors)));
    let encoded = oneClickEncodeRgbAtDepth(rgba, width, height, plan.depth);
    for (let depth = plan.depth + 1; depth <= maxDepth && encoded.quality < targetQuality; ++depth) {
      encoded = oneClickEncodeRgbAtDepth(rgba, width, height, depth);
    }
    return encoded;
  }
  function oneClickJointQuality(rgba, width, height, entries, indices) {
    return scoreQualitySampled({ width, height, rgba }, (i, out) => {
      const e = entries[indices[i]];
      out[0] = e[0];
      out[1] = e[1];
      out[2] = e[2];
      out[3] = e[3];
    }, width, height).quality;
  }
  function oneClickDominantColorFloor(rgba, width, height) {
    const shift = 2;
    const counts = /* @__PURE__ */ new Map();
    let transparent = false;
    const pixels = width * height;
    for (let i = 0; i < pixels; ++i) {
      const a = rgba[i * 4 + 3];
      if (a <= ONE_CLICK_TRANSPARENT_MAX) {
        transparent = true;
        continue;
      }
      const key = rgba[i * 4] >> shift << 16 | rgba[i * 4 + 1] >> shift << 8 | rgba[i * 4 + 2] >> shift;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const threshold = Math.max(1, pixels * ONE_CLICK_DOMINANT_MIN_SHARE);
    let floor = transparent ? 1 : 0;
    for (const count of counts.values()) if (count >= threshold) ++floor;
    return Math.max(2, floor);
  }
  function oneClickFindJoint(rgba, width, height, targetQuality, maxColors) {
    const dominantColorFloor = oneClickDominantColorFloor(rgba, width, height);
    const sampled = oneClickSampledView(rgba, width, height, true);
    const started = Date.now();
    const candidates = [];
    let best = null;
    let budgetExceeded = false;
    for (let n = 2; n <= maxColors; n *= 2) {
      if (n < dominantColorFloor) continue;
      const defaultSemi = Math.max(0, Math.floor(Math.log2(n / 8)));
      const probes = [...new Set(
        n >= 1024 ? [defaultSemi, defaultSemi + 1] : [0, defaultSemi, defaultSemi + 1, defaultSemi + 2]
      )].filter((s) => s >= 0 && s < n).sort((a, b) => a - b);
      for (const semi of probes) {
        const built = buildJointPaletteLimited(sampled.rgba, sampled.width, sampled.height, {
          maxColors: Math.min(n, sampled.width * sampled.height),
          semiColorCount: semi,
          jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
          colorPaletteMethod: PALETTE_METHODS.SELECTIVE
        });
        const quality = scoreQualitySampled({ width, height, rgba }, (i, out) => {
          const e = built.entries[built.indices[i / sampled.step]];
          out[0] = e[0];
          out[1] = e[1];
          out[2] = e[2];
          out[3] = e[3];
        }, width, height, { step: sampled.step }).quality;
        candidates.push({ maxColors: n, semiColorCount: semi, quality });
        const candidate = { maxColors: n, semiColorCount: semi, quality };
        if (quality >= targetQuality) {
          return { candidate, candidates, dominantColorFloor, budgetExceeded };
        }
        if (!best || quality > best.quality || quality === best.quality && (n < best.maxColors || n === best.maxColors && semi < best.semiColorCount)) best = candidate;
        if (Date.now() - started > ONE_CLICK_TIME_BUDGET_MS) {
          budgetExceeded = true;
          break;
        }
      }
      if (budgetExceeded) break;
    }
    return { candidate: best, candidates, dominantColorFloor, budgetExceeded };
  }
  function oneClickEncodeJoint(rgba, width, height, plan) {
    let best = null;
    for (const scheme of [SCHEMES.ALPHA_PLANE_CTX, SCHEMES.NONE]) {
      const bytes = encodeVadg({
        width,
        height,
        rgba,
        colorModel: 0,
        colorDepth: 8,
        alphaDepth: 8,
        colorScheme: scheme,
        alphaScheme: 0,
        jointPalette: 2,
        jointColorPalette: plan.built.entries,
        jointIndices: plan.built.indices
      });
      if (!best || bytes.length < best.bytes.length) best = { bytes, scheme };
    }
    return best;
  }
  function encodeVadgOneClickDetailed(input, width, height, options = {}) {
    const image = normalizeOneClickInput(input, width, height);
    const qualityTarget = options.quality === void 0 ? ONE_CLICK_QUALITY : Math.max(0, Math.min(1, Number(options.quality) || 0));
    const maxColors = options.maxColors === void 0 ? ONE_CLICK_MAX_COLORS : Math.max(2, Math.min(65536, Math.floor(Number(options.maxColors) || 2)));
    const stats = oneClickAlphaStats(image.rgba, image.width, image.height);
    if (stats.opaque) {
      const { candidate: candidate2, candidates: candidates2, dominantColorFloor: dominantColorFloor2 } = oneClickFindRgb(
        image.rgba,
        image.width,
        image.height,
        qualityTarget,
        maxColors
      );
      const encoded2 = oneClickEncodeRgb(
        image.rgba,
        image.width,
        image.height,
        candidate2,
        qualityTarget,
        maxColors
      );
      return {
        bytes: encoded2.bytes,
        analysis: {
          paletteType: "RGB",
          joint: false,
          opaque: true,
          hasSemi: false,
          targetQuality: qualityTarget,
          quality: encoded2.quality,
          maxColors: encoded2.paletteEntries,
          actualPaletteEntries: encoded2.paletteEntries,
          dominantColorFloor: dominantColorFloor2,
          semiColorCount: 0,
          scheme: encoded2.scheme,
          size: encoded2.bytes.length
        },
        candidates: candidates2
      };
    }
    const { candidate, candidates, dominantColorFloor, budgetExceeded } = oneClickFindJoint(
      image.rgba,
      image.width,
      image.height,
      qualityTarget,
      maxColors
    );
    let n = candidate.maxColors;
    let semi = candidate.semiColorCount;
    let built, quality, encoded;
    for (let attempt = 0; attempt < 4; ++attempt) {
      built = buildJointPaletteLimited(image.rgba, image.width, image.height, {
        maxColors: n,
        semiColorCount: semi,
        jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
        colorPaletteMethod: PALETTE_METHODS.SELECTIVE
      });
      quality = oneClickJointQuality(image.rgba, image.width, image.height, built.entries, built.indices);
      if (quality >= qualityTarget || n >= maxColors) break;
      n *= 2;
      semi = Math.max(0, Math.floor(Math.log2(n / 8)));
    }
    encoded = oneClickEncodeJoint(image.rgba, image.width, image.height, { built });
    return {
      bytes: encoded.bytes,
      analysis: {
        paletteType: "RGBA",
        joint: true,
        opaque: false,
        hasSemi: stats.semi,
        targetQuality: qualityTarget,
        quality,
        maxColors: n,
        dominantColorFloor,
        budgetExceeded,
        semiColorCount: semi,
        actualPaletteEntries: built.entries.length,
        // A monochrome image routes spare slots to alpha levels even when the
        // probe asks for zero, so report what the palette really contains.
        actualSemiEntries: built.entries.filter((e) => e[3] > ONE_CLICK_TRANSPARENT_MAX && e[3] < 255).length,
        maxError: built.maxError,
        scheme: encoded.scheme,
        size: encoded.bytes.length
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

  // viewer/viewer-i18n.js
  var LANGUAGES = [
    { code: "zh-CN", label: "\u4E2D\u6587", native: "\u4E2D\u6587" },
    { code: "en", label: "English", native: "English" },
    { code: "fr", label: "Fran\xE7ais", native: "Fran\xE7ais" },
    { code: "ru", label: "\u0420\u0443\u0441\u0441\u043A\u0438\u0439", native: "\u0420\u0443\u0441\u0441\u043A\u0438\u0439" },
    { code: "es", label: "Espa\xF1ol", native: "Espa\xF1ol" },
    { code: "ar", label: "\u0627\u0644\u0639\u0631\u0628\u064A\u0629", native: "\u0627\u0644\u0639\u0631\u0628\u064A\u0629" }
  ];
  var DICT = {
    "zh-CN": {
      "title": "VADG \u67E5\u770B\u5668 / \u8F6C\u7801\u5668",
      "subtitle": "\u7EAF JavaScript\uFF0C\u65E0\u9700\u670D\u52A1\u5668\uFF1A\u6253\u5F00 .vadg \u67E5\u770B\uFF0C\u6216\u628A PNG / JPEG / WebP \u7B49\u56FE\u7247\u8F6C\u6210 .vadg \u4E0B\u8F7D\u3002",
      "lang.label": "\u8BED\u8A00 / Language",
      "file.button": "\u9009\u62E9\u6587\u4EF6\uFF08.vadg \u6216\u56FE\u7247\uFF09",
      "sample": "\u52A0\u8F7D\u5185\u7F6E\u6837\u4F8B",
      "encode": "\u8F6C\u7801\u4E3A VADG",
      "encode-auto": "\u81EA\u52A8\u8F6C VADG\uFF08\u753B\u8D28\u4F18\u5148\uFF09",
      "encode-auto.title": "\u65E0\u9700\u6307\u5B9A\u53C2\u6570\uFF1A\u6309\u753B\u8D28\u76EE\u6807\u81EA\u52A8\u9009\u62E9\u8054\u5408\u8C03\u8272\u76D8\uFF0C\u53EA\u751F\u6210\u9884\u89C8\uFF0C\u4E0D\u4F1A\u4E0B\u8F7D",
      "save-vadg": "\u4E0B\u8F7D .vadg",
      "download": "\u5BFC\u51FA PNG",
      "vadg-size": "VADG\uFF1A{s}",
      "dropzone": "\u4E5F\u53EF\u4EE5\u628A .vadg \u6216\u4EFB\u610F\u5E38\u89C1\u56FE\u7247\u62D6\u5230\u8FD9\u91CC",
      "info.legend": "\u56FE\u50CF\u9884\u89C8\u4E0E\u6587\u4EF6\u4FE1\u606F",
      "source.empty": "\u5C1A\u672A\u52A0\u8F7D\u6587\u4EF6\u3002",
      "quality.title": "\u6309 CIE Lab \u8272\u5DEE\u8BA1\u7B97\u7684\u611F\u77E5\u4FDD\u771F\u5EA6\uFF1A\u660E\u663E\u8FD8\u539F\u9519\u8BEF\u7684\u8272\u5757\u4F1A\u5927\u5E45\u62C9\u4F4E\u5206\u6570",
      "quality.score": "\u753B\u8D28\u6253\u5206\uFF1A\u2014",
      "quality.value": "\u753B\u8D28\u6253\u5206\uFF1A{score} / {percent}%{goal}",
      "quality.goal": "\uFF08\u76EE\u6807 {p}%\uFF09",
      "info.empty": "\u5C1A\u672A\u52A0\u8F7D\u56FE\u7247\u3002",
      "enc.params": "\u7F16\u7801\u53C2\u6570",
      "color-model": "\u989C\u8272\u6A21\u578B",
      "model.indexed": "INDEXED \u8C03\u8272\u76D8\uFF08\u5F53\u524D\u4EC5\u652F\u6301\uFF09",
      "model.direct": "\u975E\u7D22\u5F15\u8272\u6A21\u5F0F\uFF08\u672A\u5B9E\u73B0\u8F6C\u7801\uFF0C\u6682\u4E0D\u53EF\u7528\uFF09",
      "model.hint": "\u8F6C\u7801\u56FA\u5B9A\u4F7F\u7528 INDEXED \u8C03\u8272\u76D8\uFF1B\u975E\u7D22\u5F15\u8272\u538B\u7F29\u5C1A\u672A\u5B9E\u73B0\uFF0C\u56E0\u6B64\u8BE5\u4E0B\u62C9\u6846\u5F53\u524D\u7981\u7528\u3002\u4F4D\u6DF1\u8868\u793A\u8C03\u8272\u76D8\u7D22\u5F15\u4F4D\u6DF1\u3002",
      "has-alpha": "\u5305\u542B Alpha\uFF08flags bit1\uFF09",
      "joint-palette": "\u8054\u5408\u8C03\u8272\u76D8 RGBA\uFF08flags bit5\uFF0C\u4EC5 INDEXED\uFF09",
      "joint.flaghint": "\u8054\u5408\u6A21\u5F0F\u628A (RGB, Alpha) \u5408\u5E76\u4E3A\u4E00\u5F20 RGBA \u8C03\u8272\u76D8\uFF1B\u52FE\u9009\u540E RGB / Alpha \u4E24\u7EC4\u7981\u7528\uFF0C\u542F\u7528\u4E0B\u65B9\u8054\u5408\u76D8\u7EC4\u3002",
      "rgb.legend": "RGB \u5C42\u8BBE\u7F6E\uFF08\u4F4D\u6DF1 \xB7 \u538B\u7F29\u65B9\u6848 \xB7 \u8C03\u8272\u76D8\uFF09",
      "color-depth": "\u989C\u8272\u4F4D\u6DF1",
      "color-depth.indexed": "\u989C\u8272\u4F4D\u6DF1\uFF08\u7D22\u5F15\uFF09",
      "color-depth.direct": "\u989C\u8272\u4F4D\u6DF1\uFF08\u6BCF\u901A\u9053\uFF09",
      "alpha-depth-label": "Alpha \u4F4D\u6DF1",
      "scheme": "\u538B\u7F29\u65B9\u6848",
      "scheme.auto": "\u81EA\u52A8\uFF08\u63A8\u8350\uFF09",
      "scheme.auto-joint": "\u81EA\u52A8\uFF08\u63A8\u8350 S8\uFF09",
      "scheme.s0": "S0 \u65E0\u538B\u7F29",
      "scheme.s8": "S8 \u4F4D\u5E73\u9762\u4E0A\u4E0B\u6587",
      "scheme.s8-rec": "S8 \u4F4D\u5E73\u9762\u4E0A\u4E0B\u6587\uFF08\u63A8\u8350\uFF09",
      "palette.method": "\u8C03\u8272\u76D8\u9009\u53D6",
      "method.adaptive": "Adaptive\uFF08\u81EA\u9002\u5E94 \xB7 \u4E2D\u4F4D\u5207\u5206\uFF09",
      "method.adaptive-gray": "Adaptive\uFF08\u81EA\u9002\u5E94 \xB7 \u7070\u5EA6\u9636\u68AF\uFF09",
      "method.selective": "Selective\uFF08\u9891\u7387\u4F18\u5148\uFF09",
      "method.perceptual": "Perceptual\uFF08\u611F\u77E5\u52A0\u6743\uFF09",
      "method.dither": "Dither\uFF08\u81EA\u9002\u5E94 + \u6296\u52A8\uFF09",
      "method.current": "\u5F53\u524D\u7B97\u6CD5\uFF08\u4E09\u7C7B\u5206\u6D41 \xB7 \u7CBE\u7EC6\u9009\u8272\uFF09",
      "palette.preview": "\u8C03\u8272\u76D8\u9884\u89C8",
      "palette.colors-suffix": "\u8272\uFF08\u76F8\u8FD1\u8272\u76F8\u90BB\uFF09",
      "palette.levels-suffix": "\u7EA7\uFF08\u9ED1 \u2192 \u767D\u7070\u5EA6\uFF09",
      "palette.joint-pre": "\xB7 \u5B9E\u9645",
      "palette.joint-suffix": "\u9879\uFF08N \u4E3A\u4E0A\u9650\uFF0C\u68CB\u76D8\u683C = \u900F\u660E\uFF09",
      "palette.colors": "{n} \u8272\uFF08\u76F8\u8FD1\u8272\u76F8\u90BB\uFF09",
      "palette.levels": "{n} \u7EA7\uFF08\u9ED1 \u2192 \u767D\u7070\u5EA6\uFF09",
      "palette.joint-title": "RGBA \u8C03\u8272\u76D8\u9884\u89C8",
      "palette.joint-note": " \xB7 \u5B9E\u9645 {n} \u9879\uFF08N \u4E3A\u4E0A\u9650\uFF0C\u68CB\u76D8\u683C = \u900F\u660E\uFF09",
      "semi.legend": " \xB7 \u7EA2\u6846 = \u534A\u900F\u660E\u9879\uFF088 &lt; Alpha &lt; 255\uFF09",
      "rgb.hint": "INDEXED \u4E0B\u6309\u6240\u9009\u65B9\u5F0F\u63D0\u53D6 RGB \u8C03\u8272\u76D8\uFF08\u9ED8\u8BA4 Adaptive\uFF0C\u4E2D\u4F4D\u5207\u5206\uFF09\uFF0C\u5E76\u6309\u7A7A\u95F4\u90BB\u8FD1\u987A\u5E8F\u6392\u5217\u4EE5\u63D0\u5347\u538B\u7F29\u7387\uFF1B\u70B9\u51FB\u683C\u5B50\u5F39\u51FA\u53D6\u8272\u6846\uFF0C\u4FEE\u6539\u540E\u81EA\u52A8\u91CD\u65B0\u7F16\u7801\u5E76\u5237\u65B0\u9884\u89C8\u3002\u538B\u7F29\u65B9\u6848\u53EF\u9009 S0 \u6216 S8\uFF0CS8 \u7528\u4F4D\u5E73\u9762\u4E0A\u4E0B\u6587\u538B\u7F29\u7D22\u5F15\u77E9\u9635\u3002\u6539\u53D8\u989C\u8272\u4F4D\u6DF1\u4F1A\u4EE5\u539F\u59CB\u50CF\u7D20\u91CD\u65B0\u91CF\u5316\u8C03\u8272\u76D8\uFF1BUI \u56FE\u6807\u8FD9\u7C7B\u989C\u8272\u672C\u5C31\u5F88\u5C11\u7684\u56FE\u7247\uFF0C\u9879\u6570\u53EF\u80FD\u4E0D\u53D8\u3002\u52FE\u9009\u8054\u5408\u8C03\u8272\u76D8\u540E\u672C\u7EC4\u6574\u4F53\u7981\u7528\uFF0CRGBA \u8868\u9879\u6539\u5728\u4E0B\u65B9\u300C\u8054\u5408 RGBA \u8C03\u8272\u76D8\u300D\u7EC4\u4E2D\u8BBE\u7F6E\u3002\u975E\u7D22\u5F15\u8272\u6A21\u5F0F\u4E0B\u4F4D\u6DF1\u8868\u793A\u6BCF\u901A\u9053\u6837\u672C\u4F4D\u6570\uFF081\u201316\uFF09\uFF0C\u65E0\u9700\u8C03\u8272\u76D8\u3002",
      "alpha.legend": "Alpha \u5C42\u8BBE\u7F6E\uFF08\u4F4D\u6DF1 \xB7 \u538B\u7F29\u65B9\u6848 \xB7 \u8C03\u8272\u76D8\uFF09",
      "alpha.hint": "\u53D6\u6D88\u4E0A\u65B9\u300C\u5305\u542B Alpha\u300D\u4F1A\u5B8C\u6574\u79FB\u9664 Alpha \u5C42\uFF08\u65E0\u8C03\u8272\u76D8\u3001\u4E0D\u751F\u6210\u538B\u7F29\u5757\uFF09\uFF0C\u4F53\u79EF\u76F8\u5E94\u51CF\u5C0F\u3002\u52FE\u9009\u8054\u5408\u8C03\u8272\u76D8\u65F6\u672C\u7EC4\u6574\u4F53\u7981\u7528\uFF1AAlpha \u4E0D\u5355\u72EC\u6210\u5C42\uFF0C\u900F\u660E\u5EA6\u6539\u4E3A\u9010\u9879\u5B58\u5728\u4E0B\u65B9\u8054\u5408 RGBA \u8868\u9879\u7684 A \u901A\u9053\u4E2D\uFF0C\u534A\u900F\u660E\u8272\u4FDD\u7559\u6570\u7531\u8054\u5408\u76D8\u7EC4\u5355\u72EC\u6307\u5B9A\u3002\u72EC\u7ACB\u6A21\u5F0F\u4E0B\u4F4D\u6DF1\u7ED9\u51FA\u53EF\u9009\u7EA7\u522B\u4E0A\u9650 <code>2^d</code>\uFF0C\u8C03\u8272\u76D8\u9009\u53D6\u51B3\u5B9A\u6311\u54EA\u4E9B\u7EA7\u522B\uFF1B\u70B9\u51FB Alpha \u8C03\u8272\u76D8\u683C\u5B50\u53EF\u4FEE\u6539\u5BF9\u5E94\u7070\u5EA6\u7EA7\uFF0C\u4FEE\u6539\u540E\u81EA\u52A8\u91CD\u65B0\u7F16\u7801\u5E76\u5237\u65B0\u9884\u89C8\u3002",
      "joint.legend": "\u8054\u5408 RGBA \u8C03\u8272\u76D8\uFF08bit5\uFF09",
      "joint.max": "\u8054\u5408\u76D8\u989C\u8272\u6570\u4E0A\u9650\uFF08N\uFF09",
      "joint.max.title": "\u6307\u5B9A RGBA \u8054\u5408\u76D8\u6700\u591A\u4FDD\u7559\u591A\u5C11\u9879\uFF1B\u5168\u900F\u660E\u5408\u5E76\u4E3A 1 \u9879\uFF0C\u5176\u4F59\u6309\u9891\u7387\u4F18\u5148\u5206\u914D\uFF0C\u4F4D\u6DF1\u7531\u5B9E\u9645\u9879\u6570\u63A8\u5BFC",
      "joint.semi": "\u534A\u900F\u660E\u8272\u4FDD\u7559\u6570",
      "joint.semi.title": "\u9884\u7559\u7ED9 8 &lt; Alpha &lt; 255 \u7684\u8C03\u8272\u76D8\u683C\u6570\uFF1B\u4E0D\u900F\u660E\u8272\u72EC\u5360\u5269\u4F59\u69FD\u4F4D\uFF0C\u9ED8\u8BA4 max(0, floor(log2(N/8)))\uFF1AN&lt;16 \u4E3A 0\uFF0C16\u201331 \u4E3A 1\uFF0C32\u201363 \u4E3A 2\uFF0C64\u2013127 \u4E3A 3\uFF0C256 \u8D77\u4E3A 5\u3002\u7528\u6237\u53EF\u624B\u52A8\u6307\u5B9A\uFF1B\u6CA1\u6709\u534A\u900F\u660E\u50CF\u7D20\u65F6\u7981\u7528\u5E76\u663E\u793A 0\uFF1BN \u2264 32 \u65F6\u4E3A\u4FDD\u4F4F\u8272\u5757\u8F6E\u5ED3\u4F1A\u81EA\u52A8\u7F29\u51CF\uFF1B\u9009\u8272\u540E\u56DE\u5199\u76D8\u4E2D\u5B9E\u9645\u534A\u900F\u660E\u9879\u6570",
      "joint.method.title": "\u6807\u51C6\u65B9\u6CD5\u4E0E\u72EC\u7ACB\u8C03\u8272\u76D8\u540C\u540D\u540C\u4E49\uFF1B\u5F53\u524D\u7B97\u6CD5\u4FDD\u7559\u4E09\u7C7B\u5206\u6D41\u3001\u611F\u77E5\u5408\u5E76\u3001\u8F6E\u5ED3\u4F18\u5148\u4E0E\u771F\u5B9E Alpha \u76F4\u65B9\u56FE",
      "joint.hint": "\u6309 Alpha \u4E09\u7C7B\u5206\u6D41\uFF1A\u5168\u900F\u660E/\u63A5\u8FD1\u5168\u900F\u660E\u5408\u5E76\u4E3A 1 \u9879\uFF0C<code>8 &lt; Alpha &lt; 255</code> \u7684\u534A\u900F\u660E\u8272\u72EC\u5360\u300C\u534A\u900F\u660E\u8272\u4FDD\u7559\u6570\u300D\u4E2A\u69FD\u4F4D\uFF0C\u4E0D\u900F\u660E\u8272\u72EC\u5360\u5176\u4F59\u69FD\u4F4D\uFF0C\u4E24\u7C7B\u4E92\u4E0D\u6324\u5360\u3002\u300C\u8C03\u8272\u76D8\u9009\u53D6\u300D\u9ED8\u8BA4\u4F7F\u7528\u5F53\u524D\u7B97\u6CD5\uFF08\u771F\u5B9E Alpha \u76F4\u65B9\u56FE + \u8F6E\u5ED3\u4F18\u5148 + \u4E09\u7EA7\u53BB\u91CD\uFF09\uFF1BAdaptive / Selective / Perceptual / Dither \u4E3A\u4E0E\u72EC\u7ACB\u8C03\u8272\u76D8\u540C\u4E49\u7684\u6807\u51C6\u65B9\u6CD5\uFF0C\u4ECD\u9075\u5B88\u4E09\u7C7B\u5206\u6D41\u3001\u76F8\u8FD1\u8272\u5408\u5E76\u4E0E Morton \u90BB\u8FD1\u6392\u5E8F\uFF0CDither \u989D\u5916\u505A Floyd\u2013Steinberg \u8BEF\u5DEE\u6269\u6563\u3002\u4FDD\u7559\u6570\u9ED8\u8BA4 <code>max(0, floor(log2(N/8)))</code>\uFF08N&lt;16 \u4E3A 0\uFF0C16\u201331 \u4E3A 1\uFF0C32\u201363 \u4E3A 2\uFF0C64\u2013127 \u4E3A 3\uFF0C256 \u8D77\u4E3A 5\uFF09\uFF0C\u6539\u52A8 N \u65F6\u4F1A\u81EA\u52A8\u66F4\u65B0\uFF08\u624B\u52A8\u6539\u8FC7\u5219\u4FDD\u6301\uFF09\uFF1B\u539F\u56FE\u6CA1\u6709\u534A\u900F\u660E\u50CF\u7D20\uFF08Alpha \u5168\u4E3A 255\uFF09\u65F6\u8BE5\u9879\u81EA\u52A8\u7F6E 0 \u5E76\u7981\u7528\uFF0C\u8054\u5408\u76D8\u9009\u8272\u5B8C\u6210\u540E\u8F93\u5165\u6846\u4F1A\u56DE\u5199\u76D8\u4E2D**\u5B9E\u9645**\u534A\u900F\u660E\u9879\u6570\uFF08\u5C0F N \u6216\u5355\u8272\u56FE\u7B49\u60C5\u51B5\u4E0B\u8BF7\u6C42\u503C\u53EF\u80FD\u8FBE\u4E0D\u5230\uFF09\u3002\u72B6\u6001\u680F\u62A5\u544A\u5B9E\u9645\u9879\u6570\u4E0E\u6309 <code>ceil(log2 \u5B9E\u9645\u9879\u6570)</code> \u63A8\u5BFC\u7684\u6587\u4EF6\u5934\u4F4D\u6DF1\u3002N \u8D8A\u5C0F\u4F53\u79EF\u8D8A\u5C0F\u3001\u8BEF\u5DEE\u8D8A\u5927\u3002\u70B9\u51FB\u683C\u5B50\u5F39\u51FA RGBA \u53D6\u8272\u6846\u53EF\u9010\u9879\u6539 RGB \u4E0E Alpha\u3002\u52FE\u9009\u6846\u53D6\u6D88\u65F6\u672C\u7EC4\u7981\u7528\uFF0CRGB / Alpha \u4E24\u7EC4\u6062\u590D\u53EF\u7528\u3002",
      "bottom.hint": "\u6539\u53D8\u4F4D\u6DF1\u3001\u538B\u7F29\u65B9\u6848\u6216\u8C03\u8272\u76D8\u65B9\u5F0F\u4F1A\u5373\u65F6\u91CD\u65B0\u7F16\u7801\u5E76\u5237\u65B0\u9884\u89C8\uFF0C\u6587\u4EF6\u4FE1\u606F\u533A\u7684\u753B\u8D28\u6253\u5206\u540C\u6B65\u66F4\u65B0\u3002\u300C\u81EA\u52A8\u8F6C VADG\uFF08\u753B\u8D28\u4F18\u5148\uFF09\u300D\u65E0\u9700\u53C2\u6570\uFF0C\u53EA\u751F\u6210\u9884\u89C8\u3001\u4E0D\u4F1A\u4E0B\u8F7D\uFF1B\u786E\u8BA4\u540E\u518D\u70B9\u300C\u4E0B\u8F7D .vadg\u300D\u3002\u8FFD\u6C42\u4F53\u79EF\u9009 S8\uFF08\u4F4D\u5E73\u9762\u4E0A\u4E0B\u6587\uFF09\uFF0C\u9002\u7528\u4E8E INDEXED \u7684 Alpha \u5C42\u3001\u72EC\u7ACB RGB \u7D22\u5F15\u5C42\u4E0E\u8054\u5408 RGBA \u989C\u8272\u5C42\u3002\u5927\u56FE\u4F1A\u6309\u6BD4\u4F8B\u7F29\u5C0F\u5230 2048 px \u4EE5\u5185\u3002",
      "footer": "\u9875\u9762\u4E2D\u663E\u793A VADG \u53EA\u9700 <code>VADG.render('#view', './image.vadg')</code>\uFF1B\u8F6C\u7801\u4F7F\u7528 <code>VADGEncoder.imageToVadg(file)</code>\u3002\u5B8C\u6574\u8BF4\u660E\u89C1 <code>README.md</code>\u3002",
      "dialog.title": "\u7F16\u8F91\u8C03\u8272\u76D8\u9879",
      "dialog.preview": "\u9884\u89C8",
      "dialog.ok": "\u786E\u5B9A",
      "dialog.cancel": "\u53D6\u6D88",
      "dlg.joint": "\u7F16\u8F91\u8054\u5408 RGBA \u7B2C {n} \u9879\uFF08bit5\uFF09",
      "dlg.color": "\u7F16\u8F91 RGB \u7B2C {n} \u9879",
      "dlg.alpha": "\u7F16\u8F91 Alpha \u7070\u5EA6\u7B2C {n} \u9879",
      "dlg.editing-joint": "\u6B63\u5728\u7F16\u8F91\u8054\u5408 RGBA \u7B2C {n} \u9879\uFF1A\u53EF\u5206\u522B\u8BBE\u5B9A RGB \u4E0E\u8BE5\u9879 Alpha\u2026",
      "dlg.editing": "\u6B63\u5728\u7F16\u8F91\u8C03\u8272\u76D8\u7B2C {n} \u9879\u2026",
      "status.reading": "\u6B63\u5728\u8BFB\u53D6 {name} \u2026",
      "status.loaded-vadg": "\u5DF2\u52A0\u8F7D VADG\uFF1B\u53EF\u91CD\u65B0\u7F16\u7801\u6216\u5BFC\u51FA PNG",
      "status.img-loaded": "\u56FE\u7247\u5DF2\u8F7D\u5165\uFF0C\u53EF\u8C03\u6574\u53C2\u6570\u5373\u65F6\u9884\u89C8",
      "status.read-fail": "\u8BFB\u53D6\u5931\u8D25\uFF1A{msg}",
      "status.quality-hint-load": "\u52A0\u8F7D\u7684 .vadg \u6CA1\u6709\u539F\u59CB\u50CF\u7D20\u53EF\u6BD4",
      "status.quality-hint-gen": "\u751F\u6210 VADG \u9884\u89C8\u540E\u663E\u793A\u753B\u8D28\u6253\u5206",
      "status.size-limit": "\uFF08\u5DF2\u6309\u6BD4\u4F8B\u7F29\u5C0F\u5230 2048 px \u4EE5\u5185\uFF09",
      "info.size": "\u5C3A\u5BF8\uFF1A{w} \xD7 {h}",
      "info.colors": "\u4E0D\u540C\u989C\u8272\uFF1A{n}",
      "info.colors-over": "\u8D85\u8FC7 256",
      "info.tip": "\u8C03\u6574\u53F3\u4FA7\u53C2\u6570\u4F1A\u5373\u65F6\u751F\u6210\u9884\u89C8\uFF1B\u4E5F\u53EF\u70B9\u51FB\u300C\u8F6C\u7801\u4E3A VADG\u300D\u3002",
      "status.encoding": "\u8F6C\u7801\u5B8C\u6210\uFF1A{size}\uFF0C\u753B\u8D28 {q}",
      "status.encode-fail": "\u8F6C\u7801\u5931\u8D25\uFF1A{msg}",
      "status.auto-running": "\u6B63\u5728\u81EA\u52A8\u8F6C VADG\uFF08\u753B\u8D28\u4F18\u5148\uFF09\u2026",
      "info.auto-title": "[\u81EA\u52A8\u8F6C VADG \xB7 \u753B\u8D28\u4F18\u5148]",
      "info.auto-palette": "\u8C03\u8272\u76D8\uFF1A{type}{joint}",
      "info.auto-joint": " \u8054\u5408 RGBA\uFF08bit5\uFF09",
      "info.auto-dual": " RGB \u53CC\u5C42",
      "info.auto-search": "\u641C\u7D22\uFF1AN={n}\uFF08\u4E3B\u8272\u4E0B\u9650 {floor}\uFF09\uFF0C\u9884\u7559\u534A\u900F\u660E {semi} \u69FD{actual}",
      "info.auto-search-actual": "\uFF08\u5B9E\u9645 {n} \u9879\uFF09",
      "info.auto-quality": "\u753B\u8D28\u76EE\u6807\uFF1A{pct}%\uFF08\u9009\u76D8\u65F6\u9884\u4F30 {q}\uFF09",
      "info.auto-scheme": "\u65B9\u6848\uFF1A{scheme}\uFF08\u6BD4\u8F83 {n} \u4E2A\u5019\u9009{trunc}\uFF09",
      "info.auto-trunc": "\uFF0C\u641C\u7D22\u9884\u7B97\u5DF2\u622A\u65AD",
      "info.auto-result": "\u7ED3\u679C\uFF1A{size}\uFF1B\u5DF2\u751F\u6210\u9884\u89C8\uFF0C\u672A\u4E0B\u8F7D",
      "status.auto-done": "\u81EA\u52A8\u8F6C\u7801\u5B8C\u6210\uFF1A\u5B9E\u6D4B\u753B\u8D28 {q} / \u76EE\u6807 {target}\uFF0C{size}\uFF08\u4EC5\u9884\u89C8\uFF0C\u672A\u4E0B\u8F7D\uFF09",
      "status.auto-fail": "\u81EA\u52A8\u8F6C\u7801\u5931\u8D25\uFF1A{msg}",
      "sample.builtin": "builtin_sample.vadg\uFF08\u5185\u7F6E\u6837\u4F8B\uFF09",
      "status.sample-loaded": "\u5185\u7F6E\u6837\u4F8B\u5DF2\u52A0\u8F7D",
      "status.load-fail": "\u52A0\u8F7D\u5931\u8D25\uFF1A{msg}",
      "status.downloaded": "\u5DF2\u4E0B\u8F7D {name}",
      "status.png-exported": "\u5DF2\u5BFC\u51FA PNG",
      "status.png-fail": "PNG \u5BFC\u51FA\u5931\u8D25\uFF1A{msg}",
      "status.palette-cancel": "\u5DF2\u53D6\u6D88\u4FEE\u6539\uFF0C\u8C03\u8272\u76D8\u5DF2\u6062\u590D",
      "status.palette-joint": "\u5DF2\u4FEE\u6539\u8054\u5408 RGBA \u7B2C {n} \u9879\uFF08Alpha={a}\uFF09\uFF0C\u6B63\u5728\u91CD\u65B0\u7F16\u7801\u2026",
      "status.palette-color": "\u5DF2\u4FEE\u6539\u8C03\u8272\u76D8\u7B2C {n} \u9879\uFF0C\u6B63\u5728\u91CD\u65B0\u7F16\u7801\u2026",
      "status.palette-alpha": "\u5DF2\u4FEE\u6539 Alpha \u8C03\u8272\u76D8\u7B2C {n} \u9879\uFF0C\u6B63\u5728\u91CD\u65B0\u7F16\u7801\u2026",
      "status.palette-ok": "\u53D6\u8272\u6846\u4FEE\u6539\u5DF2\u5E94\u7528",
      "bit.color": "{d} bit\uFF08{n} \u8272\uFF09",
      "bit.per-channel": "{d} bit\uFF08{n} \u7EA7/\u901A\u9053\uFF09",
      "bit.alpha": "{d} bit\uFF08{n} \u7EA7\uFF09",
      "bit.per-pixel": "{d} bit\uFF08{n} \u7EA7/\u50CF\u7D20\uFF09",
      "info.file": "\u6587\u4EF6\uFF1A{label}",
      "info.model": "\u6A21\u578B\uFF1A{model}",
      "info.model-direct": "\u975E\u7D22\u5F15\u8272",
      "info.palette": "\u8C03\u8272\u76D8\uFF1A{p}",
      "info.palette-joint": "\u8054\u5408 RGBA\uFF08bit5\uFF09",
      "info.palette-dual": "\u53CC\u5C42\u72EC\u7ACB",
      "info.depth": "\u4F4D\u6DF1\uFF1A\u989C\u8272 {c} bit / alpha {a} bit",
      "info.scheme": "\u65B9\u6848\uFF1A{c} / {a}",
      "info.format": "\u683C\u5F0F\uFF1A{c} / {a}",
      "info.bytes": "\u5927\u5C0F\uFF1A{size}",
      "info.lossy": "\u6709\u635F\uFF1A\u989C\u8272 {c} / alpha {a}",
      "yes": "\u662F",
      "no": "\u5426",
      "info.ratio": "\u76F8\u5BF9\u6E90\u6587\u4EF6\uFF1A{pct}%\uFF08\u6E90 {size}\uFF09",
      "info.warn": "\u8B66\u544A\uFF1A{msg}",
      "scheme.s0-short": "S0 \u65E0\u538B\u7F29",
      "scheme.s8-short": "S8 \u4F4D\u5E73\u9762",
      "status.alpha-requant": "\u5DF2\u6309 Alpha {label} \u91CD\u65B0\u91CF\u5316\uFF1A\u8054\u5408\u76D8 {levels} \u4E2A\u900F\u660E\u5EA6\u7EA7 / {n} \u9879\uFF08\u6587\u4EF6\u5934\u7D22\u5F15\u4F4D\u6DF1 {d} bit\uFF09",
      "status.alpha-cap": "{v} bit\uFF08\u4E0A\u9650 {n} \u7EA7\uFF09",
      "status.depth-requant": "\u5DF2\u6309 {d} bit \u4ECE\u539F\u59CB\u50CF\u7D20\u91CD\u65B0\u91CF\u5316\u8054\u5408\u8C03\u8272\u76D8\uFF1A{n} \u9879\uFF08\u6587\u4EF6\u5934\u7D22\u5F15\u4F4D\u6DF1 {fd} bit\uFF09",
      "status.joint-cap": "\u4E0A\u9650 {v} \u9879",
      "status.joint-reserve": "\u9884\u7559 {v} \u4E2A\u534A\u900F\u660E\u9879",
      "status.joint-recolor": "\u5DF2\u6309\u8054\u5408\u76D8 {label} \u91CD\u65B0\u9009\u8272\uFF1A{n} \u9879 / {levels} \u4E2A Alpha \u7EA7\uFF08\u6587\u4EF6\u5934\u7D22\u5F15\u4F4D\u6DF1 {d} bit\uFF09",
      "status.switch-joint": "\u5DF2\u5207\u6362\u5230\u8054\u5408 RGBA \u8C03\u8272\u76D8\uFF1ARGB / Alpha \u7EC4\u7981\u7528\uFF0C\u8054\u5408\u76D8\u7EC4\u542F\u7528",
      "status.switch-dual": "\u5DF2\u5207\u6362\u5230\u72EC\u7ACB\u8C03\u8272\u76D8\uFF1ARGB / Alpha \u7EC4\u6062\u590D\uFF0C\u8054\u5408\u76D8\u7EC4\u7981\u7528",
      "status.joint-method": "\u5DF2\u6309\u8054\u5408\u76D8\u300C{label}\u300D\u91CD\u65B0\u9009\u8272",
      "status.init": "\u6253\u5F00 .vadg \u67E5\u770B\uFF0C\u6216\u6253\u5F00 PNG / JPEG / WebP \u7B49\u56FE\u7247\u8F6C\u7801\u4E3A .vadg"
    },
    en: {
      "title": "VADG Viewer / Transcoder",
      "subtitle": "Pure JavaScript, no server needed: open a .vadg to view it, or convert PNG / JPEG / WebP and other images into .vadg to download.",
      "lang.label": "Language",
      "file.button": "Choose file (.vadg or image)",
      "sample": "Load built-in sample",
      "encode": "Transcode to VADG",
      "encode-auto": "Auto VADG (quality first)",
      "encode-auto.title": "No parameters needed: picks the joint palette by quality target; preview only, no download",
      "save-vadg": "Download .vadg",
      "download": "Export PNG",
      "vadg-size": "VADG: {s}",
      "dropzone": "You can also drop a .vadg or any common image here",
      "info.legend": "Image preview & file info",
      "source.empty": "No file loaded yet.",
      "quality.title": "Perceptual fidelity by CIE Lab color difference: badly reconstructed patches sharply lower the score",
      "quality.score": "Quality score: \u2014",
      "quality.value": "Quality score: {score} / {percent}%{goal}",
      "quality.goal": " (target {p}%)",
      "info.empty": "No image loaded yet.",
      "enc.params": "Encoding parameters",
      "color-model": "Color model",
      "model.indexed": "INDEXED palette (only supported mode)",
      "model.direct": "Non-indexed mode (transcoding not implemented, unavailable)",
      "model.hint": "Transcoding always uses an INDEXED palette; non-indexed compression is not implemented, so this dropdown is disabled. Bit depth means palette index width.",
      "has-alpha": "Include Alpha (flags bit1)",
      "joint-palette": "Joint RGBA palette (flags bit5, INDEXED only)",
      "joint.flaghint": "Joint mode merges (RGB, Alpha) into one RGBA palette; when checked, the RGB / Alpha groups are disabled and the joint group below is enabled.",
      "rgb.legend": "RGB layer (depth \xB7 scheme \xB7 palette)",
      "color-depth": "Color depth",
      "color-depth.indexed": "Color depth (index)",
      "color-depth.direct": "Color depth (per channel)",
      "alpha-depth-label": "Alpha depth",
      "scheme": "Compression scheme",
      "scheme.auto": "Auto (recommended)",
      "scheme.auto-joint": "Auto (S8 recommended)",
      "scheme.s0": "S0 no compression",
      "scheme.s8": "S8 bit-plane context",
      "scheme.s8-rec": "S8 bit-plane context (recommended)",
      "palette.method": "Palette selection",
      "method.adaptive": "Adaptive (median cut)",
      "method.adaptive-gray": "Adaptive (gray ramp)",
      "method.selective": "Selective (frequency first)",
      "method.perceptual": "Perceptual (weighted)",
      "method.dither": "Dither (adaptive + dithering)",
      "method.current": "Current algorithm (3-way split \xB7 fine selection)",
      "palette.preview": "Palette preview",
      "palette.colors-suffix": "colors (similar adjacent)",
      "palette.levels-suffix": "levels (black \u2192 white grayscale)",
      "palette.joint-pre": "\xB7",
      "palette.joint-suffix": "entries actual (N is cap, checkerboard = transparent)",
      "palette.colors": "{n} colors (similar colors adjacent)",
      "palette.levels": "{n} levels (black \u2192 white grayscale)",
      "palette.joint-title": "RGBA palette preview",
      "palette.joint-note": " \xB7 {n} entries actual (N is the cap, checkerboard = transparent)",
      "semi.legend": " \xB7 red frame = semitransparent entry (8 &lt; Alpha &lt; 255)",
      "rgb.hint": 'Under INDEXED, extract the RGB palette by the chosen method (Adaptive / median cut by default) and order by spatial locality to improve compression; click a cell to open the color picker, edits re-encode and refresh the preview automatically. Schemes are S0 or S8; S8 compresses the index matrix with bit-plane context. Changing color depth re-quantizes the palette from the original pixels; images with inherently few colors (like UI icons) may keep the same entry count. When the joint palette is checked this group is disabled and RGBA entries are set in the "Joint RGBA palette" group below. In non-indexed mode depth means bits per channel (1\u201316) and no palette is needed.',
      "alpha.legend": "Alpha layer (depth \xB7 scheme \xB7 palette)",
      "alpha.hint": 'Unchecking "Include Alpha" above removes the alpha layer entirely (no palette, no compressed chunk) and reduces size. When the joint palette is checked this group is disabled: alpha is not a separate layer; transparency lives in the A channel of each joint RGBA entry below, with the reserved semitransparent count set in the joint group. In independent mode depth gives the upper bound of selectable levels <code>2^d</code>, and palette selection decides which levels are picked; click an alpha palette cell to edit its gray level, which re-encodes and refreshes automatically.',
      "joint.legend": "Joint RGBA palette (bit5)",
      "joint.max": "Joint palette color cap (N)",
      "joint.max.title": "Maximum RGBA joint palette entries; fully transparent merges into 1, the rest allocated by frequency, depth derived from the actual count",
      "joint.semi": "Reserved semitransparent colors",
      "joint.semi.title": "Palette slots reserved for 8 &lt; Alpha &lt; 255; opaque colors take the remaining slots, default max(0, floor(log2(N/8))): 0 for N&lt;16, 1 for 16\u201331, 2 for 32\u201363, 3 for 64\u2013127, 5 from 256. User can override; disabled and 0 when no semitransparent pixels; auto-reduced for small N to preserve silhouettes; rewritten to the actual count after selection",
      "joint.method.title": "Standard methods share names and meanings with the independent palettes; the current algorithm keeps 3-way split, perceptual merge, outline priority and the real alpha histogram",
      "joint.hint": 'Split by alpha into 3 classes: fully/near transparent merges into 1 entry, semitransparent colors <code>8 &lt; Alpha &lt; 255</code> exclusively occupy the "reserved semitransparent" slots, opaque colors take the rest \u2014 the two classes never compete. "Palette selection" defaults to the current algorithm (real alpha histogram + outline priority + 3-level dedup); Adaptive / Selective / Perceptual / Dither are standard methods synonymous with the independent palettes, still honoring 3-way split, similar-color merge and Morton locality ordering, with Dither adding Floyd\u2013Steinberg error diffusion. The reserved count defaults to <code>max(0, floor(log2(N/8)))</code> (0 for N&lt;16, 1 for 16\u201331, 2 for 32\u201363, 3 for 64\u2013127, 5 from 256), updates automatically when N changes (kept if manually edited); when the source has no semitransparent pixels (alpha all 255) it is set to 0 and disabled, and after selection the input is rewritten with the **actual** number of semitransparent entries (the request may be unattainable for small N or monochrome images). The status bar reports the actual count and the header depth derived by <code>ceil(log2 actual count)</code>. Smaller N means smaller files but more error. Click a cell to open the RGBA picker and edit each RGB and Alpha. Unchecking the box disables this group and restores the RGB / Alpha groups.',
      "bottom.hint": 'Changing depth, scheme or palette method re-encodes and refreshes the preview instantly, and the quality score updates with it. "Auto VADG (quality first)" needs no parameters, generates a preview only and does not download; confirm, then click "Download .vadg". For size choose S8 (bit-plane context), which applies to the INDEXED alpha layer, standalone RGB index layer and joint RGBA color layer. Large images are scaled down to within 2048 px.',
      "footer": "To display VADG on a page just use <code>VADG.render('#view', './image.vadg')</code>; to transcode use <code>VADGEncoder.imageToVadg(file)</code>. See <code>README.md</code> for details.",
      "dialog.title": "Edit palette entry",
      "dialog.preview": "Preview",
      "dialog.ok": "OK",
      "dialog.cancel": "Cancel",
      "dlg.joint": "Edit joint RGBA entry {n} (bit5)",
      "dlg.color": "Edit RGB entry {n}",
      "dlg.alpha": "Edit Alpha gray entry {n}",
      "dlg.editing-joint": "Editing joint RGBA entry {n}: set RGB and this entry's Alpha separately\u2026",
      "dlg.editing": "Editing palette entry {n}\u2026",
      "status.reading": "Reading {name} \u2026",
      "status.loaded-vadg": "VADG loaded; you can re-encode or export PNG",
      "status.img-loaded": "Image loaded, adjust parameters for instant preview",
      "status.read-fail": "Read failed: {msg}",
      "status.quality-hint-load": "No original pixels to compare for a loaded .vadg",
      "status.quality-hint-gen": "Quality score appears after generating a VADG preview",
      "status.size-limit": " (scaled down to within 2048 px)",
      "info.size": "Size: {w} \xD7 {h}",
      "info.colors": "Distinct colors: {n}",
      "info.colors-over": "over 256",
      "info.tip": 'Adjusting parameters on the right refreshes the preview instantly; you can also click "Transcode to VADG".',
      "status.encoding": "Transcode done: {size}, quality {q}",
      "status.encode-fail": "Transcode failed: {msg}",
      "status.auto-running": "Auto-transcoding to VADG (quality first)\u2026",
      "info.auto-title": "[Auto VADG \xB7 quality first]",
      "info.auto-palette": "Palette: {type}{joint}",
      "info.auto-joint": " joint RGBA (bit5)",
      "info.auto-dual": " RGB dual-layer",
      "info.auto-search": "Search: N={n} (dominant floor {floor}), {semi} semitransparent slots reserved{actual}",
      "info.auto-search-actual": " ({n} actual)",
      "info.auto-quality": "Quality target: {pct}% (estimated {q} at selection)",
      "info.auto-scheme": "Scheme: {scheme} ({n} candidates compared{trunc})",
      "info.auto-trunc": ", search budget truncated",
      "info.auto-result": "Result: {size}; preview generated, not downloaded",
      "status.auto-done": "Auto transcode done: measured quality {q} / target {target}, {size} (preview only, not downloaded)",
      "status.auto-fail": "Auto transcode failed: {msg}",
      "sample.builtin": "builtin_sample.vadg (built-in sample)",
      "status.sample-loaded": "Built-in sample loaded",
      "status.load-fail": "Load failed: {msg}",
      "status.downloaded": "Downloaded {name}",
      "status.png-exported": "PNG exported",
      "status.png-fail": "PNG export failed: {msg}",
      "status.palette-cancel": "Edit cancelled, palette restored",
      "status.palette-joint": "Edited joint RGBA entry {n} (Alpha={a}), re-encoding\u2026",
      "status.palette-color": "Edited palette entry {n}, re-encoding\u2026",
      "status.palette-alpha": "Edited Alpha palette entry {n}, re-encoding\u2026",
      "status.palette-ok": "Picker changes applied",
      "bit.color": "{d} bit ({n} colors)",
      "bit.per-channel": "{d} bit ({n} levels/channel)",
      "bit.alpha": "{d} bit ({n} levels)",
      "bit.per-pixel": "{d} bit ({n} levels/pixel)",
      "info.file": "File: {label}",
      "info.model": "Model: {model}",
      "info.model-direct": "non-indexed",
      "info.palette": "Palette: {p}",
      "info.palette-joint": "joint RGBA (bit5)",
      "info.palette-dual": "two independent",
      "info.depth": "Depth: color {c} bit / alpha {a} bit",
      "info.scheme": "Scheme: {c} / {a}",
      "info.format": "Format: {c} / {a}",
      "info.bytes": "Size: {size}",
      "info.lossy": "Lossy: color {c} / alpha {a}",
      "yes": "yes",
      "no": "no",
      "info.ratio": "Relative to source: {pct}% (source {size})",
      "info.warn": "Warning: {msg}",
      "scheme.s0-short": "S0 none",
      "scheme.s8-short": "S8 bit-plane",
      "status.alpha-requant": "Re-quantized by Alpha {label}: joint palette {levels} transparency levels / {n} entries (header index depth {d} bit)",
      "status.alpha-cap": "{v} bit (cap {n} levels)",
      "status.depth-requant": "Re-quantized joint palette from original pixels at {d} bit: {n} entries (header index depth {fd} bit)",
      "status.joint-cap": "cap {v} entries",
      "status.joint-reserve": "reserve {v} semitransparent entries",
      "status.joint-recolor": "Re-selected joint palette by {label}: {n} entries / {levels} alpha levels (header index depth {d} bit)",
      "status.switch-joint": "Switched to joint RGBA palette: RGB / Alpha groups disabled, joint group enabled",
      "status.switch-dual": "Switched to independent palettes: RGB / Alpha groups restored, joint group disabled",
      "status.joint-method": 'Re-selected joint palette by "{label}"',
      "status.init": "Open a .vadg to view, or open PNG / JPEG / WebP and other images to transcode into .vadg"
    },
    fr: {
      "title": "Visionneuse / Transcodeur VADG",
      "subtitle": "JavaScript pur, sans serveur : ouvrez un .vadg pour l'afficher, ou convertissez PNG / JPEG / WebP et d'autres images en .vadg \xE0 t\xE9l\xE9charger.",
      "lang.label": "Langue",
      "file.button": "Choisir un fichier (.vadg ou image)",
      "sample": "Charger l'\xE9chantillon int\xE9gr\xE9",
      "encode": "Transcoder en VADG",
      "encode-auto": "VADG auto (qualit\xE9 prioritaire)",
      "encode-auto.title": "Aucun param\xE8tre requis : choisit la palette jointe selon la qualit\xE9 ; aper\xE7u uniquement, aucun t\xE9l\xE9chargement",
      "save-vadg": "T\xE9l\xE9charger .vadg",
      "download": "Exporter PNG",
      "vadg-size": "VADG : {s}",
      "dropzone": "Vous pouvez aussi d\xE9poser un .vadg ou toute image courante ici",
      "info.legend": "Aper\xE7u de l'image et infos du fichier",
      "source.empty": "Aucun fichier charg\xE9.",
      "quality.title": "Fid\xE9lit\xE9 perceptive par diff\xE9rence de couleur CIE Lab : les zones mal reconstruites font chuter le score",
      "quality.score": "Score de qualit\xE9 : \u2014",
      "quality.value": "Score de qualit\xE9 : {score} / {percent}%{goal}",
      "quality.goal": " (cible {p} %)",
      "info.empty": "Aucune image charg\xE9e.",
      "enc.params": "Param\xE8tres d'encodage",
      "color-model": "Mod\xE8le de couleur",
      "model.indexed": "Palette INDEXED (seul mode pris en charge)",
      "model.direct": "Mode non index\xE9 (transcodage non impl\xE9ment\xE9, indisponible)",
      "model.hint": "Le transcodage utilise toujours une palette INDEXED ; la compression non index\xE9e n'est pas impl\xE9ment\xE9e, donc cette liste est d\xE9sactiv\xE9e. La profondeur est la largeur de l'index de palette.",
      "has-alpha": "Inclure Alpha (flags bit1)",
      "joint-palette": "Palette RGBA jointe (flags bit5, INDEXED uniquement)",
      "joint.flaghint": "Le mode joint fusionne (RGB, Alpha) en une palette RGBA ; une fois coch\xE9, les groupes RGB / Alpha sont d\xE9sactiv\xE9s et le groupe joint ci-dessous est activ\xE9.",
      "rgb.legend": "Couche RGB (profondeur \xB7 sch\xE9ma \xB7 palette)",
      "color-depth": "Profondeur de couleur",
      "color-depth.indexed": "Profondeur de couleur (index)",
      "color-depth.direct": "Profondeur de couleur (par canal)",
      "alpha-depth-label": "Profondeur Alpha",
      "scheme": "Sch\xE9ma de compression",
      "scheme.auto": "Auto (recommand\xE9)",
      "scheme.auto-joint": "Auto (S8 recommand\xE9)",
      "scheme.s0": "S0 sans compression",
      "scheme.s8": "S8 plans de bits contextuels",
      "scheme.s8-rec": "S8 plans de bits contextuels (recommand\xE9)",
      "palette.method": "S\xE9lection de palette",
      "method.adaptive": "Adaptive (coupe m\xE9diane)",
      "method.adaptive-gray": "Adaptive (rampe de gris)",
      "method.selective": "Selective (fr\xE9quence d'abord)",
      "method.perceptual": "Perceptual (pond\xE9r\xE9)",
      "method.dither": "Dither (adaptatif + tramage)",
      "method.current": "Algorithme actuel (3 voies \xB7 s\xE9lection fine)",
      "palette.preview": "Aper\xE7u de la palette",
      "palette.colors-suffix": "couleurs (similaires adjacentes)",
      "palette.levels-suffix": "niveaux (noir \u2192 blanc en gris)",
      "palette.joint-pre": "\xB7",
      "palette.joint-suffix": "entr\xE9es r\xE9elles (N est la limite, damier = transparent)",
      "palette.colors": "{n} couleurs (similaires adjacentes)",
      "palette.levels": "{n} niveaux (noir \u2192 blanc en gris)",
      "palette.joint-title": "Aper\xE7u de la palette RGBA",
      "palette.joint-note": " \xB7 {n} entr\xE9es r\xE9elles (N est la limite, damier = transparent)",
      "semi.legend": " \xB7 cadre rouge = entr\xE9e semi-transparente (8 &lt; Alpha &lt; 255)",
      "rgb.hint": "En INDEXED, extrait la palette RGB selon la m\xE9thode choisie (Adaptive / coupe m\xE9diane par d\xE9faut) et ordonne par proximit\xE9 spatiale pour am\xE9liorer la compression ; cliquez sur une case pour ouvrir le s\xE9lecteur, les modifications r\xE9-encodent et rafra\xEEchissent l'aper\xE7u automatiquement. Les sch\xE9mas sont S0 ou S8 ; S8 compresse la matrice d'index par plans de bits contextuels. Changer la profondeur requantifie la palette \xE0 partir des pixels d'origine ; les images peu color\xE9es (comme les ic\xF4nes UI) peuvent garder le m\xEAme nombre d'entr\xE9es. Si la palette jointe est coch\xE9e, ce groupe est d\xE9sactiv\xE9 et les entr\xE9es RGBA se r\xE8glent dans le groupe \xAB Palette RGBA jointe \xBB ci-dessous. En mode non index\xE9, la profondeur est le nombre de bits par canal (1\u201316) et aucune palette n'est n\xE9cessaire.",
      "alpha.legend": "Couche Alpha (profondeur \xB7 sch\xE9ma \xB7 palette)",
      "alpha.hint": "D\xE9cocher \xAB Inclure Alpha \xBB ci-dessus supprime enti\xE8rement la couche alpha (pas de palette, pas de bloc compress\xE9) et r\xE9duit la taille. Si la palette jointe est coch\xE9e, ce groupe est d\xE9sactiv\xE9 : alpha n'est pas une couche s\xE9par\xE9e, la transparence r\xE9side dans le canal A de chaque entr\xE9e RGBA jointe ci-dessous, et le nombre de semi-transparentes r\xE9serv\xE9es se r\xE8gle dans le groupe joint. En mode ind\xE9pendant, la profondeur donne la limite sup\xE9rieure des niveaux <code>2^d</code>, et la s\xE9lection de palette d\xE9cide quels niveaux sont choisis ; cliquez sur une case de la palette alpha pour modifier son niveau de gris, ce qui r\xE9-encode et rafra\xEEchit automatiquement.",
      "joint.legend": "Palette RGBA jointe (bit5)",
      "joint.max": "Limite de couleurs de la palette jointe (N)",
      "joint.max.title": "Nombre maximum d'entr\xE9es de la palette RGBA jointe ; tout transparent fusionne en 1, le reste allou\xE9 par fr\xE9quence, profondeur d\xE9duite du nombre r\xE9el",
      "joint.semi": "Couleurs semi-transparentes r\xE9serv\xE9es",
      "joint.semi.title": "Cases r\xE9serv\xE9es \xE0 8 &lt; Alpha &lt; 255 ; les couleurs opaques prennent les autres, valeur par d\xE9faut max(0, floor(log2(N/8))) : 0 pour N&lt;16, 1 pour 16\u201331, 2 pour 32\u201363, 3 pour 64\u2013127, 5 d\xE8s 256. Modifiable ; d\xE9sactiv\xE9 et \xE0 0 sans pixels semi-transparents ; r\xE9duit automatiquement pour petit N ; r\xE9\xE9crit au nombre r\xE9el apr\xE8s s\xE9lection",
      "joint.method.title": "Les m\xE9thodes standard portent les m\xEAmes noms et sens que les palettes ind\xE9pendantes ; l'algorithme actuel conserve s\xE9paration 3 voies, fusion perceptive, priorit\xE9 aux contours et l'histogramme alpha r\xE9el",
      "joint.hint": "S\xE9paration par alpha en 3 classes : transparent/proche transparent fusionne en 1 entr\xE9e, les semi-transparentes <code>8 &lt; Alpha &lt; 255</code> occupent exclusivement les cases \xAB semi-transparentes r\xE9serv\xE9es \xBB, les opaques prennent le reste \u2014 les deux classes ne se concurrencent pas. \xAB S\xE9lection de palette \xBB utilise par d\xE9faut l'algorithme actuel (histogramme alpha r\xE9el + priorit\xE9 aux contours + d\xE9duplication \xE0 3 niveaux) ; Adaptive / Selective / Perceptual / Dither sont des m\xE9thodes\u6807\u51C6 synonymes des palettes ind\xE9pendantes, respectant toujours s\xE9paration 3 voies, fusion des couleurs similaires et ordre de proximit\xE9 de Morton, Dither ajoutant la diffusion d'erreur Floyd\u2013Steinberg. Le nombre r\xE9serv\xE9 vaut par d\xE9faut <code>max(0, floor(log2(N/8)))</code> (0 pour N&lt;16, 1 pour 16\u201331, 2 pour 32\u201363, 3 pour 64\u2013127, 5 d\xE8s 256), se met \xE0 jour quand N change (conserv\xE9 si modifi\xE9 manuellement) ; sans pixels semi-transparents (alpha tout \xE0 255) il passe \xE0 0 et est d\xE9sactiv\xE9, et apr\xE8s s\xE9lection le champ est r\xE9\xE9crit avec le nombre **r\xE9el** d'entr\xE9es semi-transparentes (la demande peut \xEAtre irr\xE9alisable pour petit N ou image monochrome). La barre d'\xE9tat rapporte le nombre r\xE9el et la profondeur d'en-t\xEAte d\xE9duite par <code>ceil(log2 nombre r\xE9el)</code>. Plus N est petit, plus le fichier est petit mais l'erreur grande. Cliquez sur une case pour ouvrir le s\xE9lecteur RGBA et modifier chaque RGB et Alpha. D\xE9cocher la case d\xE9sactive ce groupe et restaure les groupes RGB / Alpha.",
      "bottom.hint": "Changer profondeur, sch\xE9ma ou m\xE9thode de palette r\xE9-encode et rafra\xEEchit l'aper\xE7u instantan\xE9ment, et le score de qualit\xE9 se met \xE0 jour. \xAB VADG auto (qualit\xE9 prioritaire) \xBB ne n\xE9cessite aucun param\xE8tre, g\xE9n\xE8re un aper\xE7u uniquement et ne t\xE9l\xE9charge pas ; confirmez, puis cliquez sur \xAB T\xE9l\xE9charger .vadg \xBB. Pour la taille, choisissez S8 (plans de bits contextuels), applicable \xE0 la couche alpha INDEXED, \xE0 la couche d'index RGB ind\xE9pendante et \xE0 la couche de couleur RGBA jointe. Les grandes images sont r\xE9duites \xE0 2048 px.",
      "footer": "Pour afficher VADG sur une page, utilisez <code>VADG.render('#view', './image.vadg')</code> ; pour transcoder, <code>VADGEncoder.imageToVadg(file)</code>. Voir <code>README.md</code> pour les d\xE9tails.",
      "dialog.title": "Modifier l'entr\xE9e de palette",
      "dialog.preview": "Aper\xE7u",
      "dialog.ok": "OK",
      "dialog.cancel": "Annuler",
      "dlg.joint": "Modifier l'entr\xE9e RGBA jointe {n} (bit5)",
      "dlg.color": "Modifier l'entr\xE9e RGB {n}",
      "dlg.alpha": "Modifier l'entr\xE9e grise Alpha {n}",
      "dlg.editing-joint": "Modification de l'entr\xE9e RGBA jointe {n} : RGB et Alpha de cette entr\xE9e s\xE9par\xE9ment\u2026",
      "dlg.editing": "Modification de l'entr\xE9e de palette {n}\u2026",
      "status.reading": "Lecture de {name} \u2026",
      "status.loaded-vadg": "VADG charg\xE9 ; r\xE9-encodez ou exportez en PNG",
      "status.img-loaded": "Image charg\xE9e, ajustez les param\xE8tres pour un aper\xE7u instantan\xE9",
      "status.read-fail": "\xC9chec de lecture : {msg}",
      "status.quality-hint-load": "Aucun pixel d'origine \xE0 comparer pour un .vadg charg\xE9",
      "status.quality-hint-gen": "Le score appara\xEEt apr\xE8s g\xE9n\xE9ration d'un aper\xE7u VADG",
      "status.size-limit": " (r\xE9duit \xE0 2048 px)",
      "info.size": "Taille : {w} \xD7 {h}",
      "info.colors": "Couleurs distinctes : {n}",
      "info.colors-over": "plus de 256",
      "info.tip": "Ajuster les param\xE8tres \xE0 droite rafra\xEEchit l'aper\xE7u ; vous pouvez aussi cliquer sur \xAB Transcoder en VADG \xBB.",
      "status.encoding": "Transcodage termin\xE9 : {size}, qualit\xE9 {q}",
      "status.encode-fail": "\xC9chec du transcodage : {msg}",
      "status.auto-running": "Transcodage auto en VADG (qualit\xE9 prioritaire)\u2026",
      "info.auto-title": "[VADG auto \xB7 qualit\xE9 prioritaire]",
      "info.auto-palette": "Palette : {type}{joint}",
      "info.auto-joint": " RGBA jointe (bit5)",
      "info.auto-dual": " RGB \xE0 deux couches",
      "info.auto-search": "Recherche : N={n} (plancher dominant {floor}), {semi} cases semi-transparentes r\xE9serv\xE9es{actual}",
      "info.auto-search-actual": " ({n} r\xE9elles)",
      "info.auto-quality": "Cible qualit\xE9 : {pct} % (estim\xE9e {q} \xE0 la s\xE9lection)",
      "info.auto-scheme": "Sch\xE9ma : {scheme} ({n} candidats compar\xE9s{trunc})",
      "info.auto-trunc": ", budget de recherche tronqu\xE9",
      "info.auto-result": "R\xE9sultat : {size} ; aper\xE7u g\xE9n\xE9r\xE9, non t\xE9l\xE9charg\xE9",
      "status.auto-done": "Transcodage auto termin\xE9 : qualit\xE9 mesur\xE9e {q} / cible {target}, {size} (aper\xE7u seul, non t\xE9l\xE9charg\xE9)",
      "status.auto-fail": "\xC9chec du transcodage auto : {msg}",
      "sample.builtin": "builtin_sample.vadg (\xE9chantillon int\xE9gr\xE9)",
      "status.sample-loaded": "\xC9chantillon int\xE9gr\xE9 charg\xE9",
      "status.load-fail": "\xC9chec du chargement : {msg}",
      "status.downloaded": "T\xE9l\xE9charg\xE9 {name}",
      "status.png-exported": "PNG export\xE9",
      "status.png-fail": "\xC9chec de l'export PNG : {msg}",
      "status.palette-cancel": "Modification annul\xE9e, palette restaur\xE9e",
      "status.palette-joint": "Entr\xE9e RGBA jointe {n} modifi\xE9e (Alpha={a}), r\xE9-encodage\u2026",
      "status.palette-color": "Entr\xE9e de palette {n} modifi\xE9e, r\xE9-encodage\u2026",
      "status.palette-alpha": "Entr\xE9e de palette Alpha {n} modifi\xE9e, r\xE9-encodage\u2026",
      "status.palette-ok": "Modifications du s\xE9lecteur appliqu\xE9es",
      "bit.color": "{d} bit ({n} couleurs)",
      "bit.per-channel": "{d} bit ({n} niveaux/canal)",
      "bit.alpha": "{d} bit ({n} niveaux)",
      "bit.per-pixel": "{d} bit ({n} niveaux/pixel)",
      "info.file": "Fichier : {label}",
      "info.model": "Mod\xE8le : {model}",
      "info.model-direct": "non index\xE9",
      "info.palette": "Palette : {p}",
      "info.palette-joint": "RGBA jointe (bit5)",
      "info.palette-dual": "deux ind\xE9pendantes",
      "info.depth": "Profondeur : couleur {c} bit / alpha {a} bit",
      "info.scheme": "Sch\xE9ma : {c} / {a}",
      "info.format": "Format : {c} / {a}",
      "info.bytes": "Taille : {size}",
      "info.lossy": "Perte : couleur {c} / alpha {a}",
      "yes": "oui",
      "no": "non",
      "info.ratio": "Par rapport \xE0 la source : {pct} % (source {size})",
      "info.warn": "Avertissement : {msg}",
      "scheme.s0-short": "S0 aucun",
      "scheme.s8-short": "S8 plans de bits",
      "status.alpha-requant": "Requantifi\xE9 par Alpha {label} : palette jointe {levels} niveaux de transparence / {n} entr\xE9es (profondeur d'index d'en-t\xEAte {d} bit)",
      "status.alpha-cap": "{v} bit (limite {n} niveaux)",
      "status.depth-requant": "Palette jointe requantifi\xE9e depuis les pixels d'origine \xE0 {d} bit : {n} entr\xE9es (profondeur d'index d'en-t\xEAte {fd} bit)",
      "status.joint-cap": "limite {v} entr\xE9es",
      "status.joint-reserve": "r\xE9server {v} entr\xE9es semi-transparentes",
      "status.joint-recolor": "Palette jointe re-s\xE9lectionn\xE9e par {label} : {n} entr\xE9es / {levels} niveaux alpha (profondeur d'index d'en-t\xEAte {d} bit)",
      "status.switch-joint": "Passage \xE0 la palette RGBA jointe : groupes RGB / Alpha d\xE9sactiv\xE9s, groupe joint activ\xE9",
      "status.switch-dual": "Passage aux palettes ind\xE9pendantes : groupes RGB / Alpha restaur\xE9s, groupe joint d\xE9sactiv\xE9",
      "status.joint-method": "Palette jointe re-s\xE9lectionn\xE9e par \xAB {label} \xBB",
      "status.init": "Ouvrez un .vadg \xE0 afficher, ou ouvrez PNG / JPEG / WebP et d'autres images \xE0 transcoder en .vadg"
    },
    ru: {
      "title": "\u041F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u0449\u0438\u043A / \u043A\u043E\u043D\u0432\u0435\u0440\u0442\u0435\u0440 VADG",
      "subtitle": "\u0427\u0438\u0441\u0442\u044B\u0439 JavaScript, \u0431\u0435\u0437 \u0441\u0435\u0440\u0432\u0435\u0440\u0430: \u043E\u0442\u043A\u0440\u043E\u0439\u0442\u0435 .vadg \u0434\u043B\u044F \u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u0430 \u0438\u043B\u0438 \u043F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u0443\u0439\u0442\u0435 PNG / JPEG / WebP \u0438 \u0434\u0440\u0443\u0433\u0438\u0435 \u0438\u0437\u043E\u0431\u0440\u0430\u0436\u0435\u043D\u0438\u044F \u0432 .vadg \u0434\u043B\u044F \u0441\u043A\u0430\u0447\u0438\u0432\u0430\u043D\u0438\u044F.",
      "lang.label": "\u042F\u0437\u044B\u043A",
      "file.button": "\u0412\u044B\u0431\u0440\u0430\u0442\u044C \u0444\u0430\u0439\u043B (.vadg \u0438\u043B\u0438 \u0438\u0437\u043E\u0431\u0440\u0430\u0436\u0435\u043D\u0438\u0435)",
      "sample": "\u0417\u0430\u0433\u0440\u0443\u0437\u0438\u0442\u044C \u0432\u0441\u0442\u0440\u043E\u0435\u043D\u043D\u044B\u0439 \u043F\u0440\u0438\u043C\u0435\u0440",
      "encode": "\u041F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u0442\u044C \u0432 VADG",
      "encode-auto": "\u0410\u0432\u0442\u043E VADG (\u043F\u0440\u0438\u043E\u0440\u0438\u0442\u0435\u0442 \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u0430)",
      "encode-auto.title": "\u0411\u0435\u0437 \u043F\u0430\u0440\u0430\u043C\u0435\u0442\u0440\u043E\u0432: \u0432\u044B\u0431\u0438\u0440\u0430\u0435\u0442 \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0443\u044E \u043F\u0430\u043B\u0438\u0442\u0440\u0443 \u043F\u043E \u0446\u0435\u043B\u0438 \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u0430; \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440, \u0431\u0435\u0437 \u0441\u043A\u0430\u0447\u0438\u0432\u0430\u043D\u0438\u044F",
      "save-vadg": "\u0421\u043A\u0430\u0447\u0430\u0442\u044C .vadg",
      "download": "\u042D\u043A\u0441\u043F\u043E\u0440\u0442 PNG",
      "vadg-size": "VADG: {s}",
      "dropzone": "\u0422\u0430\u043A\u0436\u0435 \u043C\u043E\u0436\u043D\u043E \u043F\u0435\u0440\u0435\u0442\u0430\u0449\u0438\u0442\u044C .vadg \u0438\u043B\u0438 \u043B\u044E\u0431\u043E\u0435 \u0438\u0437\u043E\u0431\u0440\u0430\u0436\u0435\u043D\u0438\u0435 \u0441\u044E\u0434\u0430",
      "info.legend": "\u041F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440 \u0438 \u0438\u043D\u0444\u043E\u0440\u043C\u0430\u0446\u0438\u044F \u043E \u0444\u0430\u0439\u043B\u0435",
      "source.empty": "\u0424\u0430\u0439\u043B \u0435\u0449\u0451 \u043D\u0435 \u0437\u0430\u0433\u0440\u0443\u0436\u0435\u043D.",
      "quality.title": "\u0412\u043E\u0441\u043F\u0440\u0438\u043D\u0438\u043C\u0430\u0435\u043C\u043E\u0435 \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u043E \u043F\u043E \u0446\u0432\u0435\u0442\u043E\u0432\u043E\u043C\u0443 \u0440\u0430\u0437\u043B\u0438\u0447\u0438\u044E CIE Lab: \u0441\u0438\u043B\u044C\u043D\u043E \u0438\u0441\u043A\u0430\u0436\u0451\u043D\u043D\u044B\u0435 \u043E\u0431\u043B\u0430\u0441\u0442\u0438 \u0440\u0435\u0437\u043A\u043E \u0441\u043D\u0438\u0436\u0430\u044E\u0442 \u043E\u0446\u0435\u043D\u043A\u0443",
      "quality.score": "\u041E\u0446\u0435\u043D\u043A\u0430 \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u0430: \u2014",
      "quality.value": "\u041E\u0446\u0435\u043D\u043A\u0430 \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u0430: {score} / {percent}%{goal}",
      "quality.goal": " (\u0446\u0435\u043B\u044C {p}%)",
      "info.empty": "\u0418\u0437\u043E\u0431\u0440\u0430\u0436\u0435\u043D\u0438\u0435 \u0435\u0449\u0451 \u043D\u0435 \u0437\u0430\u0433\u0440\u0443\u0436\u0435\u043D\u043E.",
      "enc.params": "\u041F\u0430\u0440\u0430\u043C\u0435\u0442\u0440\u044B \u043A\u043E\u0434\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u044F",
      "color-model": "\u0426\u0432\u0435\u0442\u043E\u0432\u0430\u044F \u043C\u043E\u0434\u0435\u043B\u044C",
      "model.indexed": "\u041F\u0430\u043B\u0438\u0442\u0440\u0430 INDEXED (\u0435\u0434\u0438\u043D\u0441\u0442\u0432\u0435\u043D\u043D\u044B\u0439 \u0440\u0435\u0436\u0438\u043C)",
      "model.direct": "\u041D\u0435\u0438\u043D\u0434\u0435\u043A\u0441\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0439 \u0440\u0435\u0436\u0438\u043C (\u043F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u043D\u0438\u0435 \u043D\u0435 \u0440\u0435\u0430\u043B\u0438\u0437\u043E\u0432\u0430\u043D\u043E)",
      "model.hint": "\u041F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u043D\u0438\u0435 \u0432\u0441\u0435\u0433\u0434\u0430 \u0438\u0441\u043F\u043E\u043B\u044C\u0437\u0443\u0435\u0442 \u043F\u0430\u043B\u0438\u0442\u0440\u0443 INDEXED; \u043D\u0435\u0438\u043D\u0434\u0435\u043A\u0441\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u043E\u0435 \u0441\u0436\u0430\u0442\u0438\u0435 \u043D\u0435 \u0440\u0435\u0430\u043B\u0438\u0437\u043E\u0432\u0430\u043D\u043E, \u043F\u043E\u044D\u0442\u043E\u043C\u0443 \u0441\u043F\u0438\u0441\u043E\u043A \u043E\u0442\u043A\u043B\u044E\u0447\u0451\u043D. \u0413\u043B\u0443\u0431\u0438\u043D\u0430 \u2014 \u0448\u0438\u0440\u0438\u043D\u0430 \u0438\u043D\u0434\u0435\u043A\u0441\u0430 \u043F\u0430\u043B\u0438\u0442\u0440\u044B.",
      "has-alpha": "\u0412\u043A\u043B\u044E\u0447\u0430\u0442\u044C Alpha (flags bit1)",
      "joint-palette": "\u0421\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u043F\u0430\u043B\u0438\u0442\u0440\u0430 RGBA (flags bit5, \u0442\u043E\u043B\u044C\u043A\u043E INDEXED)",
      "joint.flaghint": "\u0421\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u044B\u0439 \u0440\u0435\u0436\u0438\u043C \u043E\u0431\u044A\u0435\u0434\u0438\u043D\u044F\u0435\u0442 (RGB, Alpha) \u0432 \u043E\u0434\u043D\u0443 \u043F\u0430\u043B\u0438\u0442\u0440\u0443 RGBA; \u043F\u0440\u0438 \u0432\u043A\u043B\u044E\u0447\u0435\u043D\u0438\u0438 \u0433\u0440\u0443\u043F\u043F\u044B RGB / Alpha \u043E\u0442\u043A\u043B\u044E\u0447\u0430\u044E\u0442\u0441\u044F, \u0430 \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u0433\u0440\u0443\u043F\u043F\u0430 \u043D\u0438\u0436\u0435 \u0432\u043A\u043B\u044E\u0447\u0430\u0435\u0442\u0441\u044F.",
      "rgb.legend": "\u0421\u043B\u043E\u0439 RGB (\u0433\u043B\u0443\u0431\u0438\u043D\u0430 \xB7 \u0441\u0445\u0435\u043C\u0430 \xB7 \u043F\u0430\u043B\u0438\u0442\u0440\u0430)",
      "color-depth": "\u0413\u043B\u0443\u0431\u0438\u043D\u0430 \u0446\u0432\u0435\u0442\u0430",
      "color-depth.indexed": "\u0413\u043B\u0443\u0431\u0438\u043D\u0430 \u0446\u0432\u0435\u0442\u0430 (\u0438\u043D\u0434\u0435\u043A\u0441)",
      "color-depth.direct": "\u0413\u043B\u0443\u0431\u0438\u043D\u0430 \u0446\u0432\u0435\u0442\u0430 (\u043D\u0430 \u043A\u0430\u043D\u0430\u043B)",
      "alpha-depth-label": "\u0413\u043B\u0443\u0431\u0438\u043D\u0430 Alpha",
      "scheme": "\u0421\u0445\u0435\u043C\u0430 \u0441\u0436\u0430\u0442\u0438\u044F",
      "scheme.auto": "\u0410\u0432\u0442\u043E (\u0440\u0435\u043A\u043E\u043C\u0435\u043D\u0434\u0443\u0435\u0442\u0441\u044F)",
      "scheme.auto-joint": "\u0410\u0432\u0442\u043E (\u0440\u0435\u043A\u043E\u043C\u0435\u043D\u0434\u0443\u0435\u0442\u0441\u044F S8)",
      "scheme.s0": "S0 \u0431\u0435\u0437 \u0441\u0436\u0430\u0442\u0438\u044F",
      "scheme.s8": "S8 \u0431\u0438\u0442\u043E\u0432\u044B\u0435 \u043F\u043B\u043E\u0441\u043A\u043E\u0441\u0442\u0438 \u0441 \u043A\u043E\u043D\u0442\u0435\u043A\u0441\u0442\u043E\u043C",
      "scheme.s8-rec": "S8 \u0431\u0438\u0442\u043E\u0432\u044B\u0435 \u043F\u043B\u043E\u0441\u043A\u043E\u0441\u0442\u0438 \u0441 \u043A\u043E\u043D\u0442\u0435\u043A\u0441\u0442\u043E\u043C (\u0440\u0435\u043A\u043E\u043C\u0435\u043D\u0434\u0443\u0435\u0442\u0441\u044F)",
      "palette.method": "\u0412\u044B\u0431\u043E\u0440 \u043F\u0430\u043B\u0438\u0442\u0440\u044B",
      "method.adaptive": "Adaptive (\u043C\u0435\u0434\u0438\u0430\u043D\u043D\u043E\u0435 \u0434\u0435\u043B\u0435\u043D\u0438\u0435)",
      "method.adaptive-gray": "Adaptive (\u0448\u043A\u0430\u043B\u0430 \u0441\u0435\u0440\u043E\u0433\u043E)",
      "method.selective": "Selective (\u043F\u043E \u0447\u0430\u0441\u0442\u043E\u0442\u0435)",
      "method.perceptual": "Perceptual (\u0432\u0437\u0432\u0435\u0448\u0435\u043D\u043D\u043E)",
      "method.dither": "Dither (\u0430\u0434\u0430\u043F\u0442\u0438\u0432\u043D\u043E + \u0434\u0438\u0437\u0435\u0440\u0438\u043D\u0433)",
      "method.current": "\u0422\u0435\u043A\u0443\u0449\u0438\u0439 \u0430\u043B\u0433\u043E\u0440\u0438\u0442\u043C (3 \u043F\u043E\u0442\u043E\u043A\u0430 \xB7 \u0442\u043E\u0447\u043D\u044B\u0439 \u0432\u044B\u0431\u043E\u0440)",
      "palette.preview": "\u041F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440 \u043F\u0430\u043B\u0438\u0442\u0440\u044B",
      "palette.colors-suffix": "\u0446\u0432\u0435\u0442\u043E\u0432 (\u043F\u043E\u0445\u043E\u0436\u0438\u0435 \u0440\u044F\u0434\u043E\u043C)",
      "palette.levels-suffix": "\u0443\u0440\u043E\u0432\u043D\u0435\u0439 (\u0447\u0451\u0440\u043D\u044B\u0439 \u2192 \u0431\u0435\u043B\u044B\u0439)",
      "palette.joint-pre": "\xB7 \u0444\u0430\u043A\u0442\u0438\u0447\u0435\u0441\u043A\u0438",
      "palette.joint-suffix": "\u0437\u0430\u043F\u0438\u0441\u0435\u0439 (N \u2014 \u043F\u0440\u0435\u0434\u0435\u043B, \u0448\u0430\u0448\u043A\u0430 = \u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u043E\u0441\u0442\u044C)",
      "palette.colors": "{n} \u0446\u0432\u0435\u0442\u043E\u0432 (\u043F\u043E\u0445\u043E\u0436\u0438\u0435 \u0440\u044F\u0434\u043E\u043C)",
      "palette.levels": "{n} \u0443\u0440\u043E\u0432\u043D\u0435\u0439 (\u0447\u0451\u0440\u043D\u044B\u0439 \u2192 \u0431\u0435\u043B\u044B\u0439)",
      "palette.joint-title": "\u041F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440 \u043F\u0430\u043B\u0438\u0442\u0440\u044B RGBA",
      "palette.joint-note": " \xB7 \u0444\u0430\u043A\u0442\u0438\u0447\u0435\u0441\u043A\u0438 {n} \u0437\u0430\u043F\u0438\u0441\u0435\u0439 (N \u2014 \u043F\u0440\u0435\u0434\u0435\u043B, \u0448\u0430\u0448\u043A\u0430 = \u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u043E\u0441\u0442\u044C)",
      "semi.legend": " \xB7 \u043A\u0440\u0430\u0441\u043D\u0430\u044F \u0440\u0430\u043C\u043A\u0430 = \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u0430\u044F \u0437\u0430\u043F\u0438\u0441\u044C (8 &lt; Alpha &lt; 255)",
      "rgb.hint": "\u0412 INDEXED \u043F\u0430\u043B\u0438\u0442\u0440\u0430 RGB \u0438\u0437\u0432\u043B\u0435\u043A\u0430\u0435\u0442\u0441\u044F \u0432\u044B\u0431\u0440\u0430\u043D\u043D\u044B\u043C \u043C\u0435\u0442\u043E\u0434\u043E\u043C (Adaptive / \u043C\u0435\u0434\u0438\u0430\u043D\u043D\u043E\u0435 \u0434\u0435\u043B\u0435\u043D\u0438\u0435 \u043F\u043E \u0443\u043C\u043E\u043B\u0447\u0430\u043D\u0438\u044E) \u0438 \u0443\u043F\u043E\u0440\u044F\u0434\u043E\u0447\u0438\u0432\u0430\u0435\u0442\u0441\u044F \u043F\u043E \u043F\u0440\u043E\u0441\u0442\u0440\u0430\u043D\u0441\u0442\u0432\u0435\u043D\u043D\u043E\u0439 \u0431\u043B\u0438\u0437\u043E\u0441\u0442\u0438 \u0434\u043B\u044F \u043B\u0443\u0447\u0448\u0435\u0433\u043E \u0441\u0436\u0430\u0442\u0438\u044F; \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \u043D\u0430 \u044F\u0447\u0435\u0439\u043A\u0443, \u0447\u0442\u043E\u0431\u044B \u043E\u0442\u043A\u0440\u044B\u0442\u044C \u0432\u044B\u0431\u043E\u0440 \u0446\u0432\u0435\u0442\u0430 \u2014 \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u044F \u0441\u0440\u0430\u0437\u0443 \u043F\u0435\u0440\u0435\u043A\u043E\u0434\u0438\u0440\u0443\u044E\u0442 \u0438 \u043E\u0431\u043D\u043E\u0432\u043B\u044F\u044E\u0442 \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440. \u0421\u0445\u0435\u043C\u044B: S0 \u0438\u043B\u0438 S8; S8 \u0441\u0436\u0438\u043C\u0430\u0435\u0442 \u043C\u0430\u0442\u0440\u0438\u0446\u0443 \u0438\u043D\u0434\u0435\u043A\u0441\u043E\u0432 \u0431\u0438\u0442\u043E\u0432\u044B\u043C\u0438 \u043F\u043B\u043E\u0441\u043A\u043E\u0441\u0442\u044F\u043C\u0438 \u0441 \u043A\u043E\u043D\u0442\u0435\u043A\u0441\u0442\u043E\u043C. \u0418\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435 \u0433\u043B\u0443\u0431\u0438\u043D\u044B \u0446\u0432\u0435\u0442\u0430 \u043F\u0435\u0440\u0435\u043A\u0432\u0430\u043D\u0442\u0443\u0435\u0442 \u043F\u0430\u043B\u0438\u0442\u0440\u0443 \u0438\u0437 \u0438\u0441\u0445\u043E\u0434\u043D\u044B\u0445 \u043F\u0438\u043A\u0441\u0435\u043B\u0435\u0439; \u0443 \u0438\u0437\u043E\u0431\u0440\u0430\u0436\u0435\u043D\u0438\u0439 \u0441 \u0438\u0437\u043D\u0430\u0447\u0430\u043B\u044C\u043D\u043E \u043C\u0430\u043B\u044B\u043C \u0447\u0438\u0441\u043B\u043E\u043C \u0446\u0432\u0435\u0442\u043E\u0432 (\u043D\u0430\u043F\u0440\u0438\u043C\u0435\u0440, \u0438\u043A\u043E\u043D\u043E\u043A UI) \u0447\u0438\u0441\u043B\u043E \u0437\u0430\u043F\u0438\u0441\u0435\u0439 \u043C\u043E\u0436\u0435\u0442 \u043D\u0435 \u0438\u0437\u043C\u0435\u043D\u0438\u0442\u044C\u0441\u044F. \u041F\u0440\u0438 \u0432\u043A\u043B\u044E\u0447\u0451\u043D\u043D\u043E\u0439 \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u043E\u0439 \u043F\u0430\u043B\u0438\u0442\u0440\u0435 \u044D\u0442\u0430 \u0433\u0440\u0443\u043F\u043F\u0430 \u043E\u0442\u043A\u043B\u044E\u0447\u0430\u0435\u0442\u0441\u044F, \u0430 \u0437\u0430\u043F\u0438\u0441\u0438 RGBA \u0437\u0430\u0434\u0430\u044E\u0442\u0441\u044F \u0432 \u0433\u0440\u0443\u043F\u043F\u0435 \xAB\u0421\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u043F\u0430\u043B\u0438\u0442\u0440\u0430 RGBA\xBB \u043D\u0438\u0436\u0435. \u0412 \u043D\u0435\u0438\u043D\u0434\u0435\u043A\u0441\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u043E\u043C \u0440\u0435\u0436\u0438\u043C\u0435 \u0433\u043B\u0443\u0431\u0438\u043D\u0430 \u2014 \u0431\u0438\u0442\u044B \u043D\u0430 \u043A\u0430\u043D\u0430\u043B (1\u201316), \u043F\u0430\u043B\u0438\u0442\u0440\u0430 \u043D\u0435 \u043D\u0443\u0436\u043D\u0430.",
      "alpha.legend": "\u0421\u043B\u043E\u0439 Alpha (\u0433\u043B\u0443\u0431\u0438\u043D\u0430 \xB7 \u0441\u0445\u0435\u043C\u0430 \xB7 \u043F\u0430\u043B\u0438\u0442\u0440\u0430)",
      "alpha.hint": "\u0421\u043D\u044F\u0442\u0438\u0435 \u0444\u043B\u0430\u0433\u0430 \xAB\u0412\u043A\u043B\u044E\u0447\u0430\u0442\u044C Alpha\xBB \u043F\u043E\u043B\u043D\u043E\u0441\u0442\u044C\u044E \u0443\u0434\u0430\u043B\u044F\u0435\u0442 \u0441\u043B\u043E\u0439 alpha (\u0431\u0435\u0437 \u043F\u0430\u043B\u0438\u0442\u0440\u044B \u0438 \u0441\u0436\u0430\u0442\u043E\u0433\u043E \u0431\u043B\u043E\u043A\u0430), \u0443\u043C\u0435\u043D\u044C\u0448\u0430\u044F \u0440\u0430\u0437\u043C\u0435\u0440. \u041F\u0440\u0438 \u0432\u043A\u043B\u044E\u0447\u0451\u043D\u043D\u043E\u0439 \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u043E\u0439 \u043F\u0430\u043B\u0438\u0442\u0440\u0435 \u044D\u0442\u0430 \u0433\u0440\u0443\u043F\u043F\u0430 \u043E\u0442\u043A\u043B\u044E\u0447\u0430\u0435\u0442\u0441\u044F: alpha \u043D\u0435 \u043E\u0442\u0434\u0435\u043B\u044C\u043D\u044B\u0439 \u0441\u043B\u043E\u0439, \u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u043E\u0441\u0442\u044C \u0445\u0440\u0430\u043D\u0438\u0442\u0441\u044F \u0432 \u043A\u0430\u043D\u0430\u043B\u0435 A \u043A\u0430\u0436\u0434\u043E\u0439 \u0437\u0430\u043F\u0438\u0441\u0438 RGBA \u043D\u0438\u0436\u0435, \u0430 \u0447\u0438\u0441\u043B\u043E \u0437\u0430\u0440\u0435\u0437\u0435\u0440\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0445 \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0445 \u0437\u0430\u0434\u0430\u0451\u0442\u0441\u044F \u0432 \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u043E\u0439 \u0433\u0440\u0443\u043F\u043F\u0435. \u0412 \u043D\u0435\u0437\u0430\u0432\u0438\u0441\u0438\u043C\u043E\u043C \u0440\u0435\u0436\u0438\u043C\u0435 \u0433\u043B\u0443\u0431\u0438\u043D\u0430 \u0437\u0430\u0434\u0430\u0451\u0442 \u0432\u0435\u0440\u0445\u043D\u044E\u044E \u0433\u0440\u0430\u043D\u0438\u0446\u0443 \u0443\u0440\u043E\u0432\u043D\u0435\u0439 <code>2^d</code>, \u0430 \u0432\u044B\u0431\u043E\u0440 \u043F\u0430\u043B\u0438\u0442\u0440\u044B \u0440\u0435\u0448\u0430\u0435\u0442, \u043A\u0430\u043A\u0438\u0435 \u0443\u0440\u043E\u0432\u043D\u0438 \u0431\u0435\u0440\u0443\u0442\u0441\u044F; \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \u043D\u0430 \u044F\u0447\u0435\u0439\u043A\u0443 \u043F\u0430\u043B\u0438\u0442\u0440\u044B alpha, \u0447\u0442\u043E\u0431\u044B \u0438\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u0443\u0440\u043E\u0432\u0435\u043D\u044C \u0441\u0435\u0440\u043E\u0433\u043E \u2014 \u044D\u0442\u043E \u0441\u0440\u0430\u0437\u0443 \u043F\u0435\u0440\u0435\u043A\u043E\u0434\u0438\u0440\u0443\u0435\u0442 \u0438 \u043E\u0431\u043D\u043E\u0432\u0438\u0442 \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440.",
      "joint.legend": "\u0421\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u043F\u0430\u043B\u0438\u0442\u0440\u0430 RGBA (bit5)",
      "joint.max": "\u041F\u0440\u0435\u0434\u0435\u043B \u0446\u0432\u0435\u0442\u043E\u0432 \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u043E\u0439 \u043F\u0430\u043B\u0438\u0442\u0440\u044B (N)",
      "joint.max.title": "\u041C\u0430\u043A\u0441\u0438\u043C\u0443\u043C \u0437\u0430\u043F\u0438\u0441\u0435\u0439 \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u043E\u0439 \u043F\u0430\u043B\u0438\u0442\u0440\u044B RGBA; \u043F\u043E\u043B\u043D\u043E\u0441\u0442\u044C\u044E \u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0435 \u043E\u0431\u044A\u0435\u0434\u0438\u043D\u044F\u044E\u0442\u0441\u044F \u0432 1, \u043E\u0441\u0442\u0430\u043B\u044C\u043D\u044B\u0435 \u0440\u0430\u0441\u043F\u0440\u0435\u0434\u0435\u043B\u044F\u044E\u0442\u0441\u044F \u043F\u043E \u0447\u0430\u0441\u0442\u043E\u0442\u0435, \u0433\u043B\u0443\u0431\u0438\u043D\u0430 \u0432\u044B\u0432\u043E\u0434\u0438\u0442\u0441\u044F \u0438\u0437 \u0444\u0430\u043A\u0442\u0438\u0447\u0435\u0441\u043A\u043E\u0433\u043E \u0447\u0438\u0441\u043B\u0430",
      "joint.semi": "\u0417\u0430\u0440\u0435\u0437\u0435\u0440\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0435 \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0435 \u0446\u0432\u0435\u0442\u0430",
      "joint.semi.title": "\u0421\u043B\u043E\u0442\u044B \u0434\u043B\u044F 8 &lt; Alpha &lt; 255; \u043D\u0435\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0435 \u0437\u0430\u043D\u0438\u043C\u0430\u044E\u0442 \u043E\u0441\u0442\u0430\u043B\u044C\u043D\u044B\u0435, \u043F\u043E \u0443\u043C\u043E\u043B\u0447\u0430\u043D\u0438\u044E max(0, floor(log2(N/8))): 0 \u043F\u0440\u0438 N&lt;16, 1 \u043F\u0440\u0438 16\u201331, 2 \u043F\u0440\u0438 32\u201363, 3 \u043F\u0440\u0438 64\u2013127, 5 \u0441 256. \u041C\u043E\u0436\u043D\u043E \u0437\u0430\u0434\u0430\u0442\u044C \u0432\u0440\u0443\u0447\u043D\u0443\u044E; \u043E\u0442\u043A\u043B\u044E\u0447\u0430\u0435\u0442\u0441\u044F \u0438 \u0440\u0430\u0432\u043D\u043E 0 \u0431\u0435\u0437 \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0445 \u043F\u0438\u043A\u0441\u0435\u043B\u0435\u0439; \u0443\u043C\u0435\u043D\u044C\u0448\u0430\u0435\u0442\u0441\u044F \u043F\u0440\u0438 \u043C\u0430\u043B\u043E\u043C N; \u043F\u0435\u0440\u0435\u0437\u0430\u043F\u0438\u0441\u044B\u0432\u0430\u0435\u0442\u0441\u044F \u0444\u0430\u043A\u0442\u0438\u0447\u0435\u0441\u043A\u0438\u043C \u0447\u0438\u0441\u043B\u043E\u043C \u043F\u043E\u0441\u043B\u0435 \u0432\u044B\u0431\u043E\u0440\u0430",
      "joint.method.title": "\u0421\u0442\u0430\u043D\u0434\u0430\u0440\u0442\u043D\u044B\u0435 \u043C\u0435\u0442\u043E\u0434\u044B \u0441\u043E\u0432\u043F\u0430\u0434\u0430\u044E\u0442 \u043F\u043E \u043D\u0430\u0437\u0432\u0430\u043D\u0438\u044E \u0438 \u0441\u043C\u044B\u0441\u043B\u0443 \u0441 \u043D\u0435\u0437\u0430\u0432\u0438\u0441\u0438\u043C\u044B\u043C\u0438 \u043F\u0430\u043B\u0438\u0442\u0440\u0430\u043C\u0438; \u0442\u0435\u043A\u0443\u0449\u0438\u0439 \u0430\u043B\u0433\u043E\u0440\u0438\u0442\u043C \u0441\u043E\u0445\u0440\u0430\u043D\u044F\u0435\u0442 3 \u043F\u043E\u0442\u043E\u043A\u0430, perceptual-\u043E\u0431\u044A\u0435\u0434\u0438\u043D\u0435\u043D\u0438\u0435, \u043F\u0440\u0438\u043E\u0440\u0438\u0442\u0435\u0442 \u043A\u043E\u043D\u0442\u0443\u0440\u043E\u0432 \u0438 \u0440\u0435\u0430\u043B\u044C\u043D\u0443\u044E \u0433\u0438\u0441\u0442\u043E\u0433\u0440\u0430\u043C\u043C\u0443 alpha",
      "joint.hint": "\u0420\u0430\u0437\u0434\u0435\u043B\u0435\u043D\u0438\u0435 \u043F\u043E alpha \u043D\u0430 3 \u043A\u043B\u0430\u0441\u0441\u0430: \u043F\u043E\u043B\u043D\u043E\u0441\u0442\u044C\u044E/\u043F\u043E\u0447\u0442\u0438 \u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0435 \u043E\u0431\u044A\u0435\u0434\u0438\u043D\u044F\u044E\u0442\u0441\u044F \u0432 1 \u0437\u0430\u043F\u0438\u0441\u044C, \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0435 <code>8 &lt; Alpha &lt; 255</code> \u0437\u0430\u043D\u0438\u043C\u0430\u044E\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u0441\u043B\u043E\u0442\u044B \xAB\u0437\u0430\u0440\u0435\u0437\u0435\u0440\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u044B\u0445 \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0445\xBB, \u043D\u0435\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0435 \u2014 \u043E\u0441\u0442\u0430\u043B\u044C\u043D\u044B\u0435, \u043A\u043B\u0430\u0441\u0441\u044B \u043D\u0435 \u043A\u043E\u043D\u043A\u0443\u0440\u0438\u0440\u0443\u044E\u0442. \xAB\u0412\u044B\u0431\u043E\u0440 \u043F\u0430\u043B\u0438\u0442\u0440\u044B\xBB \u043F\u043E \u0443\u043C\u043E\u043B\u0447\u0430\u043D\u0438\u044E \u2014 \u0442\u0435\u043A\u0443\u0449\u0438\u0439 \u0430\u043B\u0433\u043E\u0440\u0438\u0442\u043C (\u0440\u0435\u0430\u043B\u044C\u043D\u0430\u044F \u0433\u0438\u0441\u0442\u043E\u0433\u0440\u0430\u043C\u043C\u0430 alpha + \u043F\u0440\u0438\u043E\u0440\u0438\u0442\u0435\u0442 \u043A\u043E\u043D\u0442\u0443\u0440\u043E\u0432 + 3-\u0443\u0440\u043E\u0432\u043D\u0435\u0432\u0430\u044F \u0434\u0435\u0434\u0443\u043F\u043B\u0438\u043A\u0430\u0446\u0438\u044F); Adaptive / Selective / Perceptual / Dither \u2014 \u0441\u0442\u0430\u043D\u0434\u0430\u0440\u0442\u043D\u044B\u0435 \u043C\u0435\u0442\u043E\u0434\u044B, \u0430\u043D\u0430\u043B\u043E\u0433\u0438\u0447\u043D\u044B\u0435 \u043D\u0435\u0437\u0430\u0432\u0438\u0441\u0438\u043C\u044B\u043C \u043F\u0430\u043B\u0438\u0442\u0440\u0430\u043C, \u0441\u043E\u0445\u0440\u0430\u043D\u044F\u044E\u0449\u0438\u0435 3 \u043F\u043E\u0442\u043E\u043A\u0430, \u043E\u0431\u044A\u0435\u0434\u0438\u043D\u0435\u043D\u0438\u0435 \u043F\u043E\u0445\u043E\u0436\u0438\u0445 \u0438 \u043F\u043E\u0440\u044F\u0434\u043E\u043A \u043F\u043E \u0431\u043B\u0438\u0437\u043E\u0441\u0442\u0438 \u041C\u043E\u0440\u0442\u043E\u043D\u0430, Dither \u0434\u043E\u0431\u0430\u0432\u043B\u044F\u0435\u0442 \u0434\u0438\u0437\u0435\u0440\u0438\u043D\u0433 \u0424\u043B\u043E\u0439\u0434\u0430 \u2014 \u0428\u0442\u0435\u0439\u043D\u0431\u0435\u0440\u0433\u0430. \u0427\u0438\u0441\u043B\u043E \u0440\u0435\u0437\u0435\u0440\u0432\u0430 \u043F\u043E \u0443\u043C\u043E\u043B\u0447\u0430\u043D\u0438\u044E <code>max(0, floor(log2(N/8)))</code> (0 \u043F\u0440\u0438 N&lt;16, 1 \u043F\u0440\u0438 16\u201331, 2 \u043F\u0440\u0438 32\u201363, 3 \u043F\u0440\u0438 64\u2013127, 5 \u0441 256), \u043E\u0431\u043D\u043E\u0432\u043B\u044F\u0435\u0442\u0441\u044F \u043F\u0440\u0438 \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0438 N (\u0441\u043E\u0445\u0440\u0430\u043D\u044F\u0435\u0442\u0441\u044F \u043F\u0440\u0438 \u0440\u0443\u0447\u043D\u043E\u0439 \u043F\u0440\u0430\u0432\u043A\u0435); \u0431\u0435\u0437 \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0445 \u043F\u0438\u043A\u0441\u0435\u043B\u0435\u0439 (alpha \u0432\u0441\u044F 255) \u043F\u043E\u043B\u0435 \u0441\u0442\u0430\u043D\u043E\u0432\u0438\u0442\u0441\u044F 0 \u0438 \u043E\u0442\u043A\u043B\u044E\u0447\u0430\u0435\u0442\u0441\u044F, \u043F\u043E\u0441\u043B\u0435 \u0432\u044B\u0431\u043E\u0440\u0430 \u043F\u0435\u0440\u0435\u0437\u0430\u043F\u0438\u0441\u044B\u0432\u0430\u0435\u0442\u0441\u044F **\u0444\u0430\u043A\u0442\u0438\u0447\u0435\u0441\u043A\u0438\u043C** \u0447\u0438\u0441\u043B\u043E\u043C \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0445 \u0437\u0430\u043F\u0438\u0441\u0435\u0439 (\u0437\u0430\u043F\u0440\u043E\u0441 \u043C\u043E\u0436\u0435\u0442 \u0431\u044B\u0442\u044C \u043D\u0435\u0434\u043E\u0441\u0442\u0438\u0436\u0438\u043C \u043F\u0440\u0438 \u043C\u0430\u043B\u043E\u043C N \u0438\u043B\u0438 \u043C\u043E\u043D\u043E\u0445rome). \u0421\u0442\u0440\u043E\u043A\u0430 \u0441\u043E\u0441\u0442\u043E\u044F\u043D\u0438\u044F \u043F\u043E\u043A\u0430\u0437\u044B\u0432\u0430\u0435\u0442 \u0444\u0430\u043A\u0442\u0438\u0447\u0435\u0441\u043A\u043E\u0435 \u0447\u0438\u0441\u043B\u043E \u0438 \u0433\u043B\u0443\u0431\u0438\u043D\u0443 \u0437\u0430\u0433\u043E\u043B\u043E\u0432\u043A\u0430 \u043F\u043E <code>ceil(log2 \u0444\u0430\u043A\u0442\u0438\u0447\u0435\u0441\u043A\u043E\u0435 \u0447\u0438\u0441\u043B\u043E)</code>. \u041C\u0435\u043D\u044C\u0448\u0435 N \u2014 \u043C\u0435\u043D\u044C\u0448\u0435 \u0444\u0430\u0439\u043B, \u043D\u043E \u0431\u043E\u043B\u044C\u0448\u0435 \u043E\u0448\u0438\u0431\u043A\u0430. \u041D\u0430\u0436\u043C\u0438\u0442\u0435 \u043D\u0430 \u044F\u0447\u0435\u0439\u043A\u0443, \u0447\u0442\u043E\u0431\u044B \u043E\u0442\u043A\u0440\u044B\u0442\u044C RGBA-\u0432\u044B\u0431\u043E\u0440 \u0438 \u0438\u0437\u043C\u0435\u043D\u0438\u0442\u044C RGB \u0438 Alpha. \u0421\u043D\u044F\u0442\u0438\u0435 \u0444\u043B\u0430\u0433\u0430 \u043E\u0442\u043A\u043B\u044E\u0447\u0430\u0435\u0442 \u044D\u0442\u0443 \u0433\u0440\u0443\u043F\u043F\u0443 \u0438 \u0432\u043E\u0441\u0441\u0442\u0430\u043D\u0430\u0432\u043B\u0438\u0432\u0430\u0435\u0442 \u0433\u0440\u0443\u043F\u043F\u044B RGB / Alpha.",
      "bottom.hint": "\u0418\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435 \u0433\u043B\u0443\u0431\u0438\u043D\u044B, \u0441\u0445\u0435\u043C\u044B \u0438\u043B\u0438 \u043C\u0435\u0442\u043E\u0434\u0430 \u043F\u0430\u043B\u0438\u0442\u0440\u044B \u0441\u0440\u0430\u0437\u0443 \u043F\u0435\u0440\u0435\u043A\u043E\u0434\u0438\u0440\u0443\u0435\u0442 \u0438 \u043E\u0431\u043D\u043E\u0432\u043B\u044F\u0435\u0442 \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440, \u043E\u0446\u0435\u043D\u043A\u0430 \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u0430 \u043E\u0431\u043D\u043E\u0432\u043B\u044F\u0435\u0442\u0441\u044F \u0432\u043C\u0435\u0441\u0442\u0435 \u0441 \u043D\u0438\u043C. \xAB\u0410\u0432\u0442\u043E VADG (\u043F\u0440\u0438\u043E\u0440\u0438\u0442\u0435\u0442 \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u0430)\xBB \u043D\u0435 \u0442\u0440\u0435\u0431\u0443\u0435\u0442 \u043F\u0430\u0440\u0430\u043C\u0435\u0442\u0440\u043E\u0432, \u0441\u043E\u0437\u0434\u0430\u0451\u0442 \u0442\u043E\u043B\u044C\u043A\u043E \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440 \u0438 \u043D\u0435 \u0441\u043A\u0430\u0447\u0438\u0432\u0430\u0435\u0442; \u043F\u043E\u0434\u0442\u0432\u0435\u0440\u0434\u0438\u0442\u0435, \u0437\u0430\u0442\u0435\u043C \u043D\u0430\u0436\u043C\u0438\u0442\u0435 \xAB\u0421\u043A\u0430\u0447\u0430\u0442\u044C .vadg\xBB. \u0414\u043B\u044F \u0440\u0430\u0437\u043C\u0435\u0440\u0430 \u0432\u044B\u0431\u0438\u0440\u0430\u0439\u0442\u0435 S8 (\u0431\u0438\u0442\u043E\u0432\u044B\u0435 \u043F\u043B\u043E\u0441\u043A\u043E\u0441\u0442\u0438 \u0441 \u043A\u043E\u043D\u0442\u0435\u043A\u0441\u0442\u043E\u043C) \u2014 \u0434\u043B\u044F \u0441\u043B\u043E\u044F alpha INDEXED, \u043E\u0442\u0434\u0435\u043B\u044C\u043D\u043E\u0433\u043E \u0441\u043B\u043E\u044F RGB-\u0438\u043D\u0434\u0435\u043A\u0441\u043E\u0432 \u0438 \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u043E\u0433\u043E \u0446\u0432\u0435\u0442\u043E\u0432\u043E\u0433\u043E \u0441\u043B\u043E\u044F RGBA. \u0411\u043E\u043B\u044C\u0448\u0438\u0435 \u0438\u0437\u043E\u0431\u0440\u0430\u0436\u0435\u043D\u0438\u044F \u0443\u043C\u0435\u043D\u044C\u0448\u0430\u044E\u0442\u0441\u044F \u0434\u043E 2048 px.",
      "footer": "\u0414\u043B\u044F \u043F\u043E\u043A\u0430\u0437\u0430 VADG \u043D\u0430 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0435 \u0434\u043E\u0441\u0442\u0430\u0442\u043E\u0447\u043D\u043E <code>VADG.render('#view', './image.vadg')</code>; \u0434\u043B\u044F \u043F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u043D\u0438\u044F \u2014 <code>VADGEncoder.imageToVadg(file)</code>. \u041F\u043E\u0434\u0440\u043E\u0431\u043D\u043E\u0441\u0442\u0438 \u0432 <code>README.md</code>.",
      "dialog.title": "\u0418\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u0437\u0430\u043F\u0438\u0441\u044C \u043F\u0430\u043B\u0438\u0442\u0440\u044B",
      "dialog.preview": "\u041F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440",
      "dialog.ok": "\u041E\u041A",
      "dialog.cancel": "\u041E\u0442\u043C\u0435\u043D\u0430",
      "dlg.joint": "\u0418\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u0437\u0430\u043F\u0438\u0441\u044C RGBA {n} (bit5)",
      "dlg.color": "\u0418\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u0437\u0430\u043F\u0438\u0441\u044C RGB {n}",
      "dlg.alpha": "\u0418\u0437\u043C\u0435\u043D\u0438\u0442\u044C \u0441\u0435\u0440\u0443\u044E \u0437\u0430\u043F\u0438\u0441\u044C Alpha {n}",
      "dlg.editing-joint": "\u0420\u0435\u0434\u0430\u043A\u0442\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435 \u0437\u0430\u043F\u0438\u0441\u0438 RGBA {n}: RGB \u0438 Alpha \u044D\u0442\u043E\u0439 \u0437\u0430\u043F\u0438\u0441\u0438 \u043E\u0442\u0434\u0435\u043B\u044C\u043D\u043E\u2026",
      "dlg.editing": "\u0420\u0435\u0434\u0430\u043A\u0442\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435 \u0437\u0430\u043F\u0438\u0441\u0438 \u043F\u0430\u043B\u0438\u0442\u0440\u044B {n}\u2026",
      "status.reading": "\u0427\u0442\u0435\u043D\u0438\u0435 {name} \u2026",
      "status.loaded-vadg": "VADG \u0437\u0430\u0433\u0440\u0443\u0436\u0435\u043D; \u043C\u043E\u0436\u043D\u043E \u043F\u0435\u0440\u0435\u043A\u043E\u0434\u0438\u0440\u043E\u0432\u0430\u0442\u044C \u0438\u043B\u0438 \u044D\u043A\u0441\u043F\u043E\u0440\u0442\u0438\u0440\u043E\u0432\u0430\u0442\u044C PNG",
      "status.img-loaded": "\u0418\u0437\u043E\u0431\u0440\u0430\u0436\u0435\u043D\u0438\u0435 \u0437\u0430\u0433\u0440\u0443\u0436\u0435\u043D\u043E, \u043C\u0435\u043D\u044F\u0439\u0442\u0435 \u043F\u0430\u0440\u0430\u043C\u0435\u0442\u0440\u044B \u0434\u043B\u044F \u043C\u0433\u043D\u043E\u0432\u0435\u043D\u043D\u043E\u0433\u043E \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u0430",
      "status.read-fail": "\u041E\u0448\u0438\u0431\u043A\u0430 \u0447\u0442\u0435\u043D\u0438\u044F: {msg}",
      "status.quality-hint-load": "\u041D\u0435\u0442 \u0438\u0441\u0445\u043E\u0434\u043D\u044B\u0445 \u043F\u0438\u043A\u0441\u0435\u043B\u0435\u0439 \u0434\u043B\u044F \u0441\u0440\u0430\u0432\u043D\u0435\u043D\u0438\u044F \u0437\u0430\u0433\u0440\u0443\u0436\u0435\u043D\u043D\u043E\u0433\u043E .vadg",
      "status.quality-hint-gen": "\u041E\u0446\u0435\u043D\u043A\u0430 \u043F\u043E\u044F\u0432\u0438\u0442\u0441\u044F \u043F\u043E\u0441\u043B\u0435 \u0441\u043E\u0437\u0434\u0430\u043D\u0438\u044F \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u0430 VADG",
      "status.size-limit": " (\u0443\u043C\u0435\u043D\u044C\u0448\u0435\u043D\u043E \u0434\u043E 2048 px)",
      "info.size": "\u0420\u0430\u0437\u043C\u0435\u0440: {w} \xD7 {h}",
      "info.colors": "\u0420\u0430\u0437\u043B\u0438\u0447\u043D\u044B\u0445 \u0446\u0432\u0435\u0442\u043E\u0432: {n}",
      "info.colors-over": "\u0431\u043E\u043B\u0435\u0435 256",
      "info.tip": "\u0418\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u0435 \u043F\u0430\u0440\u0430\u043C\u0435\u0442\u0440\u043E\u0432 \u0441\u043F\u0440\u0430\u0432\u0430 \u0441\u0440\u0430\u0437\u0443 \u043E\u0431\u043D\u043E\u0432\u043B\u044F\u0435\u0442 \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440; \u0442\u0430\u043A\u0436\u0435 \u043C\u043E\u0436\u043D\u043E \u043D\u0430\u0436\u0430\u0442\u044C \xAB\u041F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u0442\u044C \u0432 VADG\xBB.",
      "status.encoding": "\u041F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u043D\u0438\u0435 \u0433\u043E\u0442\u043E\u0432\u043E: {size}, \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u043E {q}",
      "status.encode-fail": "\u041E\u0448\u0438\u0431\u043A\u0430 \u043F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u043D\u0438\u044F: {msg}",
      "status.auto-running": "\u0410\u0432\u0442\u043E\u043F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u043D\u0438\u0435 \u0432 VADG (\u043F\u0440\u0438\u043E\u0440\u0438\u0442\u0435\u0442 \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u0430)\u2026",
      "info.auto-title": "[\u0410\u0432\u0442\u043E VADG \xB7 \u043F\u0440\u0438\u043E\u0440\u0438\u0442\u0435\u0442 \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u0430]",
      "info.auto-palette": "\u041F\u0430\u043B\u0438\u0442\u0440\u0430: {type}{joint}",
      "info.auto-joint": " \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F RGBA (bit5)",
      "info.auto-dual": " RGB \u0432 \u0434\u0432\u0430 \u0441\u043B\u043E\u044F",
      "info.auto-search": "\u041F\u043E\u0438\u0441\u043A: N={n} (\u043F\u043E\u0440\u043E\u0433 \u0434\u043E\u043C\u0438\u043D\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u044F {floor}), \u0437\u0430\u0440\u0435\u0437\u0435\u0440\u0432\u0438\u0440\u043E\u0432\u0430\u043D\u043E \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0445 {semi}{actual}",
      "info.auto-search-actual": " (\u0444\u0430\u043A\u0442\u0438\u0447\u0435\u0441\u043A\u0438 {n})",
      "info.auto-quality": "\u0426\u0435\u043B\u044C \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u0430: {pct}% (\u043E\u0446\u0435\u043D\u043A\u0430 {q} \u043F\u0440\u0438 \u0432\u044B\u0431\u043E\u0440\u0435)",
      "info.auto-scheme": "\u0421\u0445\u0435\u043C\u0430: {scheme} (\u0441\u0440\u0430\u0432\u043D\u0435\u043D\u043E \u043A\u0430\u043D\u0434\u0438\u0434\u0430\u0442\u043E\u0432: {n}{trunc})",
      "info.auto-trunc": ", \u0431\u044E\u0434\u0436\u0435\u0442 \u043F\u043E\u0438\u0441\u043A\u0430 \u0438\u0441\u0447\u0435\u0440\u043F\u0430\u043D",
      "info.auto-result": "\u0420\u0435\u0437\u0443\u043B\u044C\u0442\u0430\u0442: {size}; \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440 \u0441\u043E\u0437\u0434\u0430\u043D, \u043D\u0435 \u0441\u043A\u0430\u0447\u0430\u043D",
      "status.auto-done": "\u0410\u0432\u0442\u043E\u043F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u043D\u0438\u0435 \u0433\u043E\u0442\u043E\u0432\u043E: \u043A\u0430\u0447\u0435\u0441\u0442\u0432\u043E {q} / \u0446\u0435\u043B\u044C {target}, {size} (\u0442\u043E\u043B\u044C\u043A\u043E \u043F\u0440\u0435\u0434\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440, \u043D\u0435 \u0441\u043A\u0430\u0447\u0430\u043D\u043E)",
      "status.auto-fail": "\u041E\u0448\u0438\u0431\u043A\u0430 \u0430\u0432\u0442\u043E\u043F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u043D\u0438\u044F: {msg}",
      "sample.builtin": "builtin_sample.vadg (\u0432\u0441\u0442\u0440\u043E\u0435\u043D\u043D\u044B\u0439 \u043F\u0440\u0438\u043C\u0435\u0440)",
      "status.sample-loaded": "\u0412\u0441\u0442\u0440\u043E\u0435\u043D\u043D\u044B\u0439 \u043F\u0440\u0438\u043C\u0435\u0440 \u0437\u0430\u0433\u0440\u0443\u0436\u0435\u043D",
      "status.load-fail": "\u041E\u0448\u0438\u0431\u043A\u0430 \u0437\u0430\u0433\u0440\u0443\u0437\u043A\u0438: {msg}",
      "status.downloaded": "\u0421\u043A\u0430\u0447\u0430\u043D\u043E {name}",
      "status.png-exported": "PNG \u044D\u043A\u0441\u043F\u043E\u0440\u0442\u0438\u0440\u043E\u0432\u0430\u043D",
      "status.png-fail": "\u041E\u0448\u0438\u0431\u043A\u0430 \u044D\u043A\u0441\u043F\u043E\u0440\u0442\u0430 PNG: {msg}",
      "status.palette-cancel": "\u041F\u0440\u0430\u0432\u043A\u0430 \u043E\u0442\u043C\u0435\u043D\u0435\u043D\u0430, \u043F\u0430\u043B\u0438\u0442\u0440\u0430 \u0432\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u0430",
      "status.palette-joint": "\u0417\u0430\u043F\u0438\u0441\u044C RGBA {n} \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0430 (Alpha={a}), \u043F\u0435\u0440\u0435\u043A\u043E\u0434\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435\u2026",
      "status.palette-color": "\u0417\u0430\u043F\u0438\u0441\u044C \u043F\u0430\u043B\u0438\u0442\u0440\u044B {n} \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0430, \u043F\u0435\u0440\u0435\u043A\u043E\u0434\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435\u2026",
      "status.palette-alpha": "\u0417\u0430\u043F\u0438\u0441\u044C \u043F\u0430\u043B\u0438\u0442\u0440\u044B Alpha {n} \u0438\u0437\u043C\u0435\u043D\u0435\u043D\u0430, \u043F\u0435\u0440\u0435\u043A\u043E\u0434\u0438\u0440\u043E\u0432\u0430\u043D\u0438\u0435\u2026",
      "status.palette-ok": "\u0418\u0437\u043C\u0435\u043D\u0435\u043D\u0438\u044F \u0432\u044B\u0431\u043E\u0440\u043A\u0438 \u043F\u0440\u0438\u043C\u0435\u043D\u0435\u043D\u044B",
      "bit.color": "{d} \u0431\u0438\u0442 ({n} \u0446\u0432\u0435\u0442\u043E\u0432)",
      "bit.per-channel": "{d} \u0431\u0438\u0442 ({n} \u0443\u0440\u043E\u0432\u043D\u0435\u0439/\u043A\u0430\u043D\u0430\u043B)",
      "bit.alpha": "{d} \u0431\u0438\u0442 ({n} \u0443\u0440\u043E\u0432\u043D\u0435\u0439)",
      "bit.per-pixel": "{d} \u0431\u0438\u0442 ({n} \u0443\u0440\u043E\u0432\u043D\u0435\u0439/\u043F\u0438\u043A\u0441\u0435\u043B\u044C)",
      "info.file": "\u0424\u0430\u0439\u043B: {label}",
      "info.model": "\u041C\u043E\u0434\u0435\u043B\u044C: {model}",
      "info.model-direct": "\u043D\u0435\u0438\u043D\u0434\u0435\u043A\u0441\u0438\u0440\u043E\u0432\u0430\u043D\u043D\u0430\u044F",
      "info.palette": "\u041F\u0430\u043B\u0438\u0442\u0440\u0430: {p}",
      "info.palette-joint": "\u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F RGBA (bit5)",
      "info.palette-dual": "\u0434\u0432\u0435 \u043D\u0435\u0437\u0430\u0432\u0438\u0441\u0438\u043C\u044B\u0435",
      "info.depth": "\u0413\u043B\u0443\u0431\u0438\u043D\u0430: \u0446\u0432\u0435\u0442 {c} \u0431\u0438\u0442 / alpha {a} \u0431\u0438\u0442",
      "info.scheme": "\u0421\u0445\u0435\u043C\u0430: {c} / {a}",
      "info.format": "\u0424\u043E\u0440\u043C\u0430\u0442: {c} / {a}",
      "info.bytes": "\u0420\u0430\u0437\u043C\u0435\u0440: {size}",
      "info.lossy": "\u0421 Lossy: \u0446\u0432\u0435\u0442 {c} / alpha {a}",
      "yes": "\u0434\u0430",
      "no": "\u043D\u0435\u0442",
      "info.ratio": "\u041E\u0442\u043D\u043E\u0441\u0438\u0442\u0435\u043B\u044C\u043D\u043E \u0438\u0441\u0442\u043E\u0447\u043D\u0438\u043A\u0430: {pct}% (\u0438\u0441\u0442\u043E\u0447\u043D\u0438\u043A {size})",
      "info.warn": "\u041F\u0440\u0435\u0434\u0443\u043F\u0440\u0435\u0436\u0434\u0435\u043D\u0438\u0435: {msg}",
      "scheme.s0-short": "S0 \u043D\u0435\u0442",
      "scheme.s8-short": "S8 \u0431\u0438\u0442\u043E\u0432\u044B\u0435 \u043F\u043B\u043E\u0441\u043A\u043E\u0441\u0442\u0438",
      "status.alpha-requant": "\u041F\u0435\u0440\u0435\u043A\u0432\u0430\u043D\u0442\u043E\u0432\u0430\u043D\u043E \u043F\u043E Alpha {label}: \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u043F\u0430\u043B\u0438\u0442\u0440\u0430 {levels} \u0443\u0440\u043E\u0432\u043D\u0435\u0439 \u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u043E\u0441\u0442\u0438 / {n} \u0437\u0430\u043F\u0438\u0441\u0435\u0439 (\u0433\u043B\u0443\u0431\u0438\u043D\u0430 \u0438\u043D\u0434\u0435\u043A\u0441\u0430 \u0437\u0430\u0433\u043E\u043B\u043E\u0432\u043A\u0430 {d} \u0431\u0438\u0442)",
      "status.alpha-cap": "{v} \u0431\u0438\u0442 (\u043F\u0440\u0435\u0434\u0435\u043B {n} \u0443\u0440\u043E\u0432\u043D\u0435\u0439)",
      "status.depth-requant": "\u0421\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u043F\u0430\u043B\u0438\u0442\u0440\u0430 \u043F\u0435\u0440\u0435\u043A\u0432\u0430\u043D\u0442\u043E\u0432\u0430\u043D\u0430 \u0438\u0437 \u0438\u0441\u0445\u043E\u0434\u043D\u044B\u0445 \u043F\u0438\u043A\u0441\u0435\u043B\u0435\u0439 \u043F\u0440\u0438 {d} \u0431\u0438\u0442: {n} \u0437\u0430\u043F\u0438\u0441\u0435\u0439 (\u0433\u043B\u0443\u0431\u0438\u043D\u0430 \u0438\u043D\u0434\u0435\u043A\u0441\u0430 \u0437\u0430\u0433\u043E\u043B\u043E\u0432\u043A\u0430 {fd} \u0431\u0438\u0442)",
      "status.joint-cap": "\u043F\u0440\u0435\u0434\u0435\u043B {v} \u0437\u0430\u043F\u0438\u0441\u0435\u0439",
      "status.joint-reserve": "\u0437\u0430\u0440\u0435\u0437\u0435\u0440\u0432\u0438\u0440\u043E\u0432\u0430\u0442\u044C {v} \u043F\u043E\u043B\u0443\u043F\u0440\u043E\u0437\u0440\u0430\u0447\u043D\u044B\u0445 \u0437\u0430\u043F\u0438\u0441\u0435\u0439",
      "status.joint-recolor": "\u0421\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u043F\u0430\u043B\u0438\u0442\u0440\u0430 \u0432\u044B\u0431\u0440\u0430\u043D\u0430 \u0437\u0430\u043D\u043E\u0432\u043E \u043F\u043E {label}: {n} \u0437\u0430\u043F\u0438\u0441\u0435\u0439 / {levels} \u0443\u0440\u043E\u0432\u043D\u0435\u0439 alpha (\u0433\u043B\u0443\u0431\u0438\u043D\u0430 \u0438\u043D\u0434\u0435\u043A\u0441\u0430 \u0437\u0430\u0433\u043E\u043B\u043E\u0432\u043A\u0430 {d} \u0431\u0438\u0442)",
      "status.switch-joint": "\u041F\u0435\u0440\u0435\u043A\u043B\u044E\u0447\u0435\u043D\u043E \u043D\u0430 \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0443\u044E \u043F\u0430\u043B\u0438\u0442\u0440\u0443 RGBA: \u0433\u0440\u0443\u043F\u043F\u044B RGB / Alpha \u043E\u0442\u043A\u043B\u044E\u0447\u0435\u043D\u044B, \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u0432\u043A\u043B\u044E\u0447\u0435\u043D\u0430",
      "status.switch-dual": "\u041F\u0435\u0440\u0435\u043A\u043B\u044E\u0447\u0435\u043D\u043E \u043D\u0430 \u043D\u0435\u0437\u0430\u0432\u0438\u0441\u0438\u043C\u044B\u0435 \u043F\u0430\u043B\u0438\u0442\u0440\u044B: \u0433\u0440\u0443\u043F\u043F\u044B RGB / Alpha \u0432\u043E\u0441\u0441\u0442\u0430\u043D\u043E\u0432\u043B\u0435\u043D\u044B, \u0441\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u043E\u0442\u043A\u043B\u044E\u0447\u0435\u043D\u0430",
      "status.joint-method": "\u0421\u043E\u0432\u043C\u0435\u0441\u0442\u043D\u0430\u044F \u043F\u0430\u043B\u0438\u0442\u0440\u0430 \u0432\u044B\u0431\u0440\u0430\u043D\u0430 \u0437\u0430\u043D\u043E\u0432\u043E \u043F\u043E \xAB{label}\xBB",
      "status.init": "\u041E\u0442\u043A\u0440\u043E\u0439\u0442\u0435 .vadg \u0434\u043B\u044F \u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u0430 \u0438\u043B\u0438 PNG / JPEG / WebP \u0438 \u0434\u0440\u0443\u0433\u0438\u0435 \u0438\u0437\u043E\u0431\u0440\u0430\u0436\u0435\u043D\u0438\u044F \u0434\u043B\u044F \u043F\u0440\u0435\u043E\u0431\u0440\u0430\u0437\u043E\u0432\u0430\u043D\u0438\u044F \u0432 .vadg"
    },
    es: {
      "title": "Visor / Conversor VADG",
      "subtitle": "JavaScript puro, sin servidor: abra un .vadg para verlo o convierta PNG / JPEG / WebP y otras im\xE1genes a .vadg para descargar.",
      "lang.label": "Idioma",
      "file.button": "Elegir archivo (.vadg o imagen)",
      "sample": "Cargar ejemplo integrado",
      "encode": "Transcodificar a VADG",
      "encode-auto": "VADG auto (calidad primero)",
      "encode-auto.title": "Sin par\xE1metros: elige la paleta conjunta seg\xFAn el objetivo de calidad; solo vista previa, sin descarga",
      "save-vadg": "Descargar .vadg",
      "download": "Exportar PNG",
      "vadg-size": "VADG: {s}",
      "dropzone": "Tambi\xE9n puede arrastrar un .vadg o cualquier imagen com\xFAn aqu\xED",
      "info.legend": "Vista previa e informaci\xF3n del archivo",
      "source.empty": "A\xFAn no se ha cargado ning\xFAn archivo.",
      "quality.title": "Fidelidad perceptiva por diferencia de color CIE Lab: las zonas mal reconstruidas bajan mucho la puntuaci\xF3n",
      "quality.score": "Puntuaci\xF3n de calidad: \u2014",
      "quality.value": "Puntuaci\xF3n de calidad: {score} / {percent}%{goal}",
      "quality.goal": " (objetivo {p}%)",
      "info.empty": "A\xFAn no se ha cargado ninguna imagen.",
      "enc.params": "Par\xE1metros de codificaci\xF3n",
      "color-model": "Modelo de color",
      "model.indexed": "Paleta INDEXED (\xFAnico modo admitido)",
      "model.direct": "Modo no indexado (transcodificaci\xF3n no implementada, no disponible)",
      "model.hint": "La transcodificaci\xF3n siempre usa una paleta INDEXED; la compresi\xF3n no indexada no est\xE1 implementada, por lo que este desplegable est\xE1 desactivado. La profundidad es el ancho del \xEDndice de paleta.",
      "has-alpha": "Incluir Alpha (flags bit1)",
      "joint-palette": "Paleta RGBA conjunta (flags bit5, solo INDEXED)",
      "joint.flaghint": "El modo conjunto fusiona (RGB, Alpha) en una paleta RGBA; al marcarlo, los grupos RGB / Alpha se desactivan y se activa el grupo conjunto inferior.",
      "rgb.legend": "Capa RGB (profundidad \xB7 esquema \xB7 paleta)",
      "color-depth": "Profundidad de color",
      "color-depth.indexed": "Profundidad de color (\xEDndice)",
      "color-depth.direct": "Profundidad de color (por canal)",
      "alpha-depth-label": "Profundidad Alpha",
      "scheme": "Esquema de compresi\xF3n",
      "scheme.auto": "Auto (recomendado)",
      "scheme.auto-joint": "Auto (S8 recomendado)",
      "scheme.s0": "S0 sin compresi\xF3n",
      "scheme.s8": "S8 planos de bits contextuales",
      "scheme.s8-rec": "S8 planos de bits contextuales (recomendado)",
      "palette.method": "Selecci\xF3n de paleta",
      "method.adaptive": "Adaptive (corte mediano)",
      "method.adaptive-gray": "Adaptive (rampa de gris)",
      "method.selective": "Selective (frecuencia primero)",
      "method.perceptual": "Perceptual (ponderado)",
      "method.dither": "Dither (adaptativo + tramado)",
      "method.current": "Algoritmo actual (3 v\xEDas \xB7 selecci\xF3n fina)",
      "palette.preview": "Vista previa de paleta",
      "palette.colors-suffix": "colores (similares juntos)",
      "palette.levels-suffix": "niveles (negro \u2192 blanco en gris)",
      "palette.joint-pre": "\xB7",
      "palette.joint-suffix": "entradas reales (N es el l\xEDmite, tablero = transparente)",
      "palette.colors": "{n} colores (similares juntos)",
      "palette.levels": "{n} niveles (negro \u2192 blanco en gris)",
      "palette.joint-title": "Vista previa de paleta RGBA",
      "palette.joint-note": " \xB7 {n} entradas reales (N es el l\xEDmite, tablero = transparente)",
      "semi.legend": " \xB7 marco rojo = entrada semitransparente (8 &lt; Alpha &lt; 255)",
      "rgb.hint": "En INDEXED, extrae la paleta RGB por el m\xE9todo elegido (Adaptive / corte mediano por defecto) y ordena por proximidad espacial para mejorar la compresi\xF3n; haga clic en una celda para abrir el selector de color, los cambios recodifican y actualizan la vista previa autom\xE1ticamente. Los esquemas son S0 o S8; S8 comprime la matriz de \xEDndices con planos de bits contextuales. Cambiar la profundidad de color recuantifica la paleta desde los p\xEDxeles originales; las im\xE1genes con pocos colores (como los iconos UI) pueden mantener el n\xFAmero de entradas. Al marcar la paleta conjunta este grupo se desactiva y las entradas RGBA se ajustan en el grupo \xABPaleta RGBA conjunta\xBB inferior. En modo no indexado la profundidad son bits por canal (1\u201316) y no se necesita paleta.",
      "alpha.legend": "Capa Alpha (profundidad \xB7 esquema \xB7 paleta)",
      "alpha.hint": "Desmarcar \xABIncluir Alpha\xBB arriba elimina por completo la capa alpha (sin paleta, sin bloque comprimido) y reduce el tama\xF1o. Al marcar la paleta conjunta este grupo se desactiva: alpha no es una capa separada, la transparencia vive en el canal A de cada entrada RGBA conjunta inferior, y el n\xFAmero de semitransparentes reservadas se ajusta en el grupo conjunto. En modo independiente la profundidad da el l\xEDmite superior de niveles <code>2^d</code>, y la selecci\xF3n de paleta decide qu\xE9 niveles se eligen; haga clic en una celda de la paleta alpha para editar su nivel de gris, lo que recodifica y actualiza autom\xE1ticamente.",
      "joint.legend": "Paleta RGBA conjunta (bit5)",
      "joint.max": "L\xEDmite de colores de la paleta conjunta (N)",
      "joint.max.title": "N\xFAmero m\xE1ximo de entradas de la paleta RGBA conjunta; todo transparente se fusiona en 1, el resto se asigna por frecuencia, profundidad derivada del n\xFAmero real",
      "joint.semi": "Colores semitransparentes reservados",
      "joint.semi.title": "Ranuras reservadas para 8 &lt; Alpha &lt; 255; los opacos toman el resto, valor por defecto max(0, floor(log2(N/8))): 0 si N&lt;16, 1 para 16\u201331, 2 para 32\u201363, 3 para 64\u2013127, 5 desde 256. Se puede modificar; desactivado y 0 sin p\xEDxeles semitransparentes; se reduce autom\xE1ticamente con N peque\xF1o; se reescribe al n\xFAmero real tras la selecci\xF3n",
      "joint.method.title": "Los m\xE9todos est\xE1ndar tienen los mismos nombres y significado que las paletas independientes; el algoritmo actual conserva separaci\xF3n en 3 v\xEDas, fusi\xF3n perceptiva, prioridad de contornos y el histograma alpha real",
      "joint.hint": "Separaci\xF3n por alpha en 3 clases: transparente/casi transparente se fusiona en 1 entrada, los semitransparentes <code>8 &lt; Alpha &lt; 255</code> ocupan exclusivamente las ranuras de \xABsemitransparentes reservadas\xBB, los opacos toman el resto \u2014 las clases no compiten. \xABSelecci\xF3n de paleta\xBB usa por defecto el algoritmo actual (histograma alpha real + prioridad de contornos + deduplicaci\xF3n de 3 niveles); Adaptive / Selective / Perceptual / Dither son m\xE9todos est\xE1ndar sin\xF3nimos de las paletas independientes, que siguen respetando la separaci\xF3n en 3 v\xEDas, la fusi\xF3n de colores similares y el orden de proximidad de Morton, con Dither a\xF1adiendo difusi\xF3n de error Floyd\u2013Steinberg. El n\xFAmero reservado por defecto es <code>max(0, floor(log2(N/8)))</code> (0 si N&lt;16, 1 para 16\u201331, 2 para 32\u201363, 3 para 64\u2013127, 5 desde 256), se actualiza al cambiar N (se conserva si se edit\xF3 a mano); sin p\xEDxeles semitransparentes (alpha todo 255) se pone a 0 y se desactiva, y tras la selecci\xF3n el campo se reescribe con el n\xFAmero **real** de entradas semitransparentes (la petici\xF3n puede ser inalcanzable con N peque\xF1o o imagen monocroma). La barra de estado informa del n\xFAmero real y de la profundidad de cabecera derivada por <code>ceil(log2 n\xFAmero real)</code>. Menor N significa archivo m\xE1s peque\xF1o pero m\xE1s error. Haga clic en una celda para abrir el selector RGBA y editar cada RGB y Alpha. Desmarcar la casilla desactiva este grupo y restaura los grupos RGB / Alpha.",
      "bottom.hint": "Cambiar profundidad, esquema o m\xE9todo de paleta recodifica y actualiza la vista previa al instante, y la puntuaci\xF3n de calidad se actualiza con ella. \xABVADG auto (calidad primero)\xBB no necesita par\xE1metros, solo genera una vista previa y no descarga; confirme y luego haga clic en \xABDescargar .vadg\xBB. Para tama\xF1o elija S8 (planos de bits contextuales), aplicable a la capa alpha INDEXED, a la capa de \xEDndices RGB independiente y a la capa de color RGBA conjunta. Las im\xE1genes grandes se reducen a 2048 px.",
      "footer": "Para mostrar VADG en una p\xE1gina basta <code>VADG.render('#view', './image.vadg')</code>; para transcodificar, <code>VADGEncoder.imageToVadg(file)</code>. Consulte <code>README.md</code> para m\xE1s detalles.",
      "dialog.title": "Editar entrada de paleta",
      "dialog.preview": "Vista previa",
      "dialog.ok": "Aceptar",
      "dialog.cancel": "Cancelar",
      "dlg.joint": "Editar entrada RGBA conjunta {n} (bit5)",
      "dlg.color": "Editar entrada RGB {n}",
      "dlg.alpha": "Editar entrada gris Alpha {n}",
      "dlg.editing-joint": "Editando entrada RGBA conjunta {n}: RGB y Alpha de esta entrada por separado\u2026",
      "dlg.editing": "Editando entrada de paleta {n}\u2026",
      "status.reading": "Leyendo {name} \u2026",
      "status.loaded-vadg": "VADG cargado; puede recodificar o exportar PNG",
      "status.img-loaded": "Imagen cargada, ajuste los par\xE1metros para una vista previa instant\xE1nea",
      "status.read-fail": "Error de lectura: {msg}",
      "status.quality-hint-load": "No hay p\xEDxeles originales para comparar un .vadg cargado",
      "status.quality-hint-gen": "La puntuaci\xF3n aparece tras generar una vista previa VADG",
      "status.size-limit": " (reducido a 2048 px)",
      "info.size": "Tama\xF1o: {w} \xD7 {h}",
      "info.colors": "Colores distintos: {n}",
      "info.colors-over": "m\xE1s de 256",
      "info.tip": "Ajustar los par\xE1metros a la derecha actualiza la vista previa; tambi\xE9n puede hacer clic en \xABTranscodificar a VADG\xBB.",
      "status.encoding": "Transcodificaci\xF3n completa: {size}, calidad {q}",
      "status.encode-fail": "Error de transcodificaci\xF3n: {msg}",
      "status.auto-running": "Transcodificando a VADG autom\xE1ticamente (calidad primero)\u2026",
      "info.auto-title": "[VADG auto \xB7 calidad primero]",
      "info.auto-palette": "Paleta: {type}{joint}",
      "info.auto-joint": " RGBA conjunta (bit5)",
      "info.auto-dual": " RGB de dos capas",
      "info.auto-search": "B\xFAsqueda: N={n} (m\xEDnimo dominante {floor}), {semi} ranuras semitransparentes reservadas{actual}",
      "info.auto-search-actual": " ({n} reales)",
      "info.auto-quality": "Objetivo de calidad: {pct}% (estimado {q} al elegir)",
      "info.auto-scheme": "Esquema: {scheme} ({n} candidatos comparados{trunc})",
      "info.auto-trunc": ", presupuesto de b\xFAsqueda agotado",
      "info.auto-result": "Resultado: {size}; vista previa generada, no descargado",
      "status.auto-done": "Transcodificaci\xF3n autom\xE1tica completa: calidad medida {q} / objetivo {target}, {size} (solo vista previa, no descargado)",
      "status.auto-fail": "Error de transcodificaci\xF3n autom\xE1tica: {msg}",
      "sample.builtin": "builtin_sample.vadg (ejemplo integrado)",
      "status.sample-loaded": "Ejemplo integrado cargado",
      "status.load-fail": "Error de carga: {msg}",
      "status.downloaded": "Descargado {name}",
      "status.png-exported": "PNG exportado",
      "status.png-fail": "Error de exportaci\xF3n PNG: {msg}",
      "status.palette-cancel": "Edici\xF3n cancelada, paleta restaurada",
      "status.palette-joint": "Entrada RGBA conjunta {n} modificada (Alpha={a}), recodificando\u2026",
      "status.palette-color": "Entrada de paleta {n} modificada, recodificando\u2026",
      "status.palette-alpha": "Entrada de paleta Alpha {n} modificada, recodificando\u2026",
      "status.palette-ok": "Cambios del selector aplicados",
      "bit.color": "{d} bit ({n} colores)",
      "bit.per-channel": "{d} bit ({n} niveles/canal)",
      "bit.alpha": "{d} bit ({n} niveles)",
      "bit.per-pixel": "{d} bit ({n} niveles/p\xEDxel)",
      "info.file": "Archivo: {label}",
      "info.model": "Modelo: {model}",
      "info.model-direct": "no indexado",
      "info.palette": "Paleta: {p}",
      "info.palette-joint": "RGBA conjunta (bit5)",
      "info.palette-dual": "dos independientes",
      "info.depth": "Profundidad: color {c} bit / alpha {a} bit",
      "info.scheme": "Esquema: {c} / {a}",
      "info.format": "Formato: {c} / {a}",
      "info.bytes": "Tama\xF1o: {size}",
      "info.lossy": "Con p\xE9rdida: color {c} / alpha {a}",
      "yes": "s\xED",
      "no": "no",
      "info.ratio": "Respecto a la fuente: {pct}% (fuente {size})",
      "info.warn": "Advertencia: {msg}",
      "scheme.s0-short": "S0 ninguno",
      "scheme.s8-short": "S8 planos de bits",
      "status.alpha-requant": "Recuantificado por Alpha {label}: paleta conjunta {levels} niveles de transparencia / {n} entradas (profundidad de \xEDndice de cabecera {d} bit)",
      "status.alpha-cap": "{v} bit (l\xEDmite {n} niveles)",
      "status.depth-requant": "Paleta conjunta recuantificada desde los p\xEDxeles originales a {d} bit: {n} entradas (profundidad de \xEDndice de cabecera {fd} bit)",
      "status.joint-cap": "l\xEDmite {v} entradas",
      "status.joint-reserve": "reservar {v} entradas semitransparentes",
      "status.joint-recolor": "Paleta conjunta reseleccionada por {label}: {n} entradas / {levels} niveles alpha (profundidad de \xEDndice de cabecera {d} bit)",
      "status.switch-joint": "Cambiado a paleta RGBA conjunta: grupos RGB / Alpha desactivados, grupo conjunto activado",
      "status.switch-dual": "Cambiado a paletas independientes: grupos RGB / Alpha restaurados, grupo conjunto desactivado",
      "status.joint-method": "Paleta conjunta reseleccionada por \xAB{label}\xBB",
      "status.init": "Abra un .vadg para verlo, o abra PNG / JPEG / WebP y otras im\xE1genes para transcodificar a .vadg"
    },
    ar: {
      "title": "\u0639\u0627\u0631\u0636 / \u0645\u062D\u0648\u0651\u0644 VADG",
      "subtitle": "JavaScript \u062E\u0627\u0644\u0635\u060C \u0628\u0644\u0627 \u062E\u0627\u062F\u0645: \u0627\u0641\u062A\u062D \u0645\u0644\u0641 .vadg \u0644\u0639\u0631\u0636\u0647\u060C \u0623\u0648 \u062D\u0648\u0651\u0644 \u0635\u0648\u0631 PNG / JPEG / WebP \u0648\u063A\u064A\u0631\u0647\u0627 \u0625\u0644\u0649 .vadg \u0644\u0644\u062A\u0646\u0632\u064A\u0644.",
      "lang.label": "\u0627\u0644\u0644\u063A\u0629",
      "file.button": "\u0627\u062E\u062A\u0631 \u0645\u0644\u0641\u064B\u0627 (.vadg \u0623\u0648 \u0635\u0648\u0631\u0629)",
      "sample": "\u062A\u062D\u0645\u064A\u0644 \u0627\u0644\u0639\u064A\u0646\u0629 \u0627\u0644\u0645\u062F\u0645\u062C\u0629",
      "encode": "\u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0625\u0644\u0649 VADG",
      "encode-auto": "VADG \u062A\u0644\u0642\u0627\u0626\u064A (\u0627\u0644\u062C\u0648\u062F\u0629 \u0623\u0648\u0644\u064B\u0627)",
      "encode-auto.title": "\u0628\u0644\u0627 \u0645\u0639\u0627\u0645\u0644\u0627\u062A: \u064A\u062E\u062A\u0627\u0631 \u0627\u0644\u0644\u0648\u062D\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 \u062D\u0633\u0628 \u0647\u062F\u0641 \u0627\u0644\u062C\u0648\u062F\u0629\u061B \u0645\u0639\u0627\u064A\u0646\u0629 \u0641\u0642\u0637\u060C \u0628\u0644\u0627 \u062A\u0646\u0632\u064A\u0644",
      "save-vadg": "\u062A\u0646\u0632\u064A\u0644 .vadg",
      "download": "\u062A\u0635\u062F\u064A\u0631 PNG",
      "vadg-size": "VADG: {s}",
      "dropzone": "\u064A\u0645\u0643\u0646\u0643 \u0623\u064A\u0636\u064B\u0627 \u0625\u0633\u0642\u0627\u0637 \u0645\u0644\u0641 .vadg \u0623\u0648 \u0623\u064A \u0635\u0648\u0631\u0629 \u0634\u0627\u0626\u0639\u0629 \u0647\u0646\u0627",
      "info.legend": "\u0645\u0639\u0627\u064A\u0646\u0629 \u0627\u0644\u0635\u0648\u0631\u0629 \u0648\u0645\u0639\u0644\u0648\u0645\u0627\u062A \u0627\u0644\u0645\u0644\u0641",
      "source.empty": "\u0644\u0645 \u064A\u062A\u0645 \u062A\u062D\u0645\u064A\u0644 \u0623\u064A \u0645\u0644\u0641 \u0628\u0639\u062F.",
      "quality.title": "\u0627\u0644\u062F\u0642\u0629 \u0627\u0644\u0625\u062F\u0631\u0627\u0643\u064A\u0629 \u0639\u0628\u0631 \u0641\u0631\u0642 \u0627\u0644\u0623\u0644\u0648\u0627\u0646 CIE Lab: \u0627\u0644\u0645\u0646\u0627\u0637\u0642 \u0627\u0644\u0645\u0639\u0627\u062F \u0628\u0646\u0627\u0624\u0647\u0627 \u0628\u0634\u0643\u0644 \u0633\u064A\u0626 \u062A\u062E\u0641\u0636 \u0627\u0644\u062F\u0631\u062C\u0629 \u0628\u0634\u062F\u0629",
      "quality.score": "\u062F\u0631\u062C\u0629 \u0627\u0644\u062C\u0648\u062F\u0629: \u2014",
      "quality.value": "\u062F\u0631\u062C\u0629 \u0627\u0644\u062C\u0648\u062F\u0629: {score} / {percent}%{goal}",
      "quality.goal": " (\u0627\u0644\u0647\u062F\u0641 {p}%)",
      "info.empty": "\u0644\u0645 \u064A\u062A\u0645 \u062A\u062D\u0645\u064A\u0644 \u0623\u064A \u0635\u0648\u0631\u0629 \u0628\u0639\u062F.",
      "enc.params": "\u0645\u0639\u0627\u0645\u0644\u0627\u062A \u0627\u0644\u062A\u0631\u0645\u064A\u0632",
      "color-model": "\u0646\u0645\u0648\u0630\u062C \u0627\u0644\u0644\u0648\u0646",
      "model.indexed": "\u0644\u0648\u062D\u0629 INDEXED (\u0627\u0644\u0648\u0636\u0639 \u0627\u0644\u0645\u062F\u0639\u0648\u0645 \u0627\u0644\u0648\u062D\u064A\u062F)",
      "model.direct": "\u0627\u0644\u0648\u0636\u0639 \u063A\u064A\u0631 \u0627\u0644\u0645\u0641\u0647\u0631\u0633 (\u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u063A\u064A\u0631 \u0645\u0637\u0628\u0642\u060C \u063A\u064A\u0631 \u0645\u062A\u0627\u062D)",
      "model.hint": "\u064A\u0633\u062A\u062E\u062F\u0645 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u062F\u0627\u0626\u0645\u064B\u0627 \u0644\u0648\u062D\u0629 INDEXED\u061B \u0627\u0644\u0636\u063A\u0637 \u063A\u064A\u0631 \u0627\u0644\u0645\u0641\u0647\u0631\u0633 \u063A\u064A\u0631 \u0645\u0637\u0628\u0642\u060C \u0644\u0630\u0644\u0643 \u0647\u0630\u0647 \u0627\u0644\u0642\u0627\u0626\u0645\u0629 \u0645\u0639\u0637\u0644\u0629. \u0627\u0644\u0639\u0645\u0642 \u0647\u0648 \u0639\u0631\u0636 \u0641\u0647\u0631\u0633 \u0627\u0644\u0644\u0648\u062D\u0629.",
      "has-alpha": "\u062A\u0636\u0645\u064A\u0646 Alpha (flags bit1)",
      "joint-palette": "\u0644\u0648\u062D\u0629 RGBA \u0645\u0634\u062A\u0631\u0643\u0629 (flags bit5\u060C INDEXED \u0641\u0642\u0637)",
      "joint.flaghint": "\u0627\u0644\u0648\u0636\u0639 \u0627\u0644\u0645\u0634\u062A\u0631\u0643 \u064A\u062F\u0645\u062C (RGB, Alpha) \u0641\u064A \u0644\u0648\u062D\u0629 RGBA \u0648\u0627\u062D\u062F\u0629\u061B \u0639\u0646\u062F \u0627\u0644\u062A\u062D\u062F\u064A\u062F \u062A\u064F\u0639\u0637\u0651\u0644 \u0645\u062C\u0645\u0648\u0639\u062A\u0627 RGB / Alpha \u0648\u062A\u064F\u0641\u0639\u0651\u0644 \u0627\u0644\u0645\u062C\u0645\u0648\u0639\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 \u0623\u062F\u0646\u0627\u0647.",
      "rgb.legend": "\u0637\u0628\u0642\u0629 RGB (\u0627\u0644\u0639\u0645\u0642 \xB7 \u0627\u0644\u0645\u062E\u0637\u0637 \xB7 \u0627\u0644\u0644\u0648\u062D\u0629)",
      "color-depth": "\u0639\u0645\u0642 \u0627\u0644\u0644\u0648\u0646",
      "color-depth.indexed": "\u0639\u0645\u0642 \u0627\u0644\u0644\u0648\u0646 (\u0641\u0647\u0631\u0633)",
      "color-depth.direct": "\u0639\u0645\u0642 \u0627\u0644\u0644\u0648\u0646 (\u0644\u0643\u0644 \u0642\u0646\u0627\u0629)",
      "alpha-depth-label": "\u0639\u0645\u0642 Alpha",
      "scheme": "\u0645\u062E\u0637\u0637 \u0627\u0644\u0636\u063A\u0637",
      "scheme.auto": "\u062A\u0644\u0642\u0627\u0626\u064A (\u0645\u0648\u0635\u0649 \u0628\u0647)",
      "scheme.auto-joint": "\u062A\u0644\u0642\u0627\u0626\u064A (S8 \u0645\u0648\u0635\u0649 \u0628\u0647)",
      "scheme.s0": "S0 \u0628\u0644\u0627 \u0636\u063A\u0637",
      "scheme.s8": "S8 \u0645\u0633\u062A\u0648\u064A\u0627\u062A \u0628\u062A \u0645\u0639 \u0627\u0644\u0633\u064A\u0627\u0642",
      "scheme.s8-rec": "S8 \u0645\u0633\u062A\u0648\u064A\u0627\u062A \u0628\u062A \u0645\u0639 \u0627\u0644\u0633\u064A\u0627\u0642 (\u0645\u0648\u0635\u0649 \u0628\u0647)",
      "palette.method": "\u0627\u062E\u062A\u064A\u0627\u0631 \u0627\u0644\u0644\u0648\u062D\u0629",
      "method.adaptive": "Adaptive (\u062A\u0642\u0633\u064A\u0645 \u0648\u0633\u064A\u0637)",
      "method.adaptive-gray": "Adaptive (\u062A\u062F\u0631\u062C \u0631\u0645\u0627\u062F\u064A)",
      "method.selective": "Selective (\u0627\u0644\u062A\u0643\u0631\u0627\u0631 \u0623\u0648\u0644\u064B\u0627)",
      "method.perceptual": "Perceptual (\u0645\u0631\u062C\u0651\u062D)",
      "method.dither": "Dither (\u062A\u0643\u064A\u0641 + \u062A\u0646\u0642\u064A\u0637)",
      "method.current": "\u0627\u0644\u062E\u0648\u0627\u0631\u0632\u0645\u064A\u0629 \u0627\u0644\u062D\u0627\u0644\u064A\u0629 (3 \u0645\u0633\u0627\u0631\u0627\u062A \xB7 \u0627\u062E\u062A\u064A\u0627\u0631 \u062F\u0642\u064A\u0642)",
      "palette.preview": "\u0645\u0639\u0627\u064A\u0646\u0629 \u0627\u0644\u0644\u0648\u062D\u0629",
      "palette.colors-suffix": "\u0644\u0648\u0646 (\u0627\u0644\u0645\u062A\u0642\u0627\u0631\u0628\u0629 \u0645\u062A\u062C\u0627\u0648\u0631\u0629)",
      "palette.levels-suffix": "\u0645\u0633\u062A\u0648\u0649 (\u0623\u0633\u0648\u062F \u2192 \u0623\u0628\u064A\u0636 \u0631\u0645\u0627\u062F\u064A)",
      "palette.joint-pre": "\xB7",
      "palette.joint-suffix": "\u0625\u062F\u062E\u0627\u0644\u0627\u062A \u0641\u0639\u0644\u064A\u0629 (N \u0647\u0648 \u0627\u0644\u062D\u062F\u060C \u0627\u0644\u0645\u0631\u0628\u0639\u0627\u062A = \u0634\u0641\u0627\u0641)",
      "palette.colors": "{n} \u0644\u0648\u0646 (\u0627\u0644\u0645\u062A\u0642\u0627\u0631\u0628\u0629 \u0645\u062A\u062C\u0627\u0648\u0631\u0629)",
      "palette.levels": "{n} \u0645\u0633\u062A\u0648\u0649 (\u0623\u0633\u0648\u062F \u2192 \u0623\u0628\u064A\u0636 \u0631\u0645\u0627\u062F\u064A)",
      "palette.joint-title": "\u0645\u0639\u0627\u064A\u0646\u0629 \u0644\u0648\u062D\u0629 RGBA",
      "palette.joint-note": " \xB7 {n} entrada \u0641\u0639\u0644\u064A\u0629 (N \u0647\u0648 \u0627\u0644\u062D\u062F\u060C \u0627\u0644\u0645\u0631\u0628\u0639\u0627\u062A = \u0634\u0641\u0627\u0641)",
      "semi.legend": " \xB7 \u0625\u0637\u0627\u0631 \u0623\u062D\u0645\u0631 = \u0625\u062F\u062E\u0627\u0644 \u0634\u0641\u0627\u0641 \u062C\u0632\u0626\u064A\u064B\u0627 (8 &lt; Alpha &lt; 255)",
      "rgb.hint": "\u0641\u064A INDEXED\u060C \u062A\u064F\u0633\u062A\u062E\u0631\u062C \u0644\u0648\u062D\u0629 RGB \u0628\u0627\u0644\u0637\u0631\u064A\u0642\u0629 \u0627\u0644\u0645\u062E\u062A\u0627\u0631\u0629 (Adaptive / \u0627\u0644\u062A\u0642\u0633\u064A\u0645 \u0627\u0644\u0648\u0633\u064A\u0637 \u0627\u0641\u062A\u0631\u0627\u0636\u064A\u064B\u0627) \u0648\u062A\u064F\u0631\u062A\u0651\u0628 \u062D\u0633\u0628 \u0627\u0644\u0642\u0631\u0628 \u0627\u0644\u0645\u0643\u0627\u0646\u064A \u0644\u062A\u062D\u0633\u064A\u0646 \u0627\u0644\u0636\u063A\u0637\u061B \u0627\u0646\u0642\u0631 \u0639\u0644\u0649 \u062E\u0644\u064A\u0629 \u0644\u0641\u062A\u062D \u0645\u0646\u062A\u0642\u064A \u0627\u0644\u0623\u0644\u0648\u0627\u0646\u060C \u0648\u062A\u064F\u0639\u0627\u062F \u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u062A\u0631\u0645\u064A\u0632 \u0648\u062A\u062D\u062F\u064A\u062B \u0627\u0644\u0645\u0639\u0627\u064A\u0646\u0629 \u062A\u0644\u0642\u0627\u0626\u064A\u064B\u0627 \u0639\u0646\u062F \u0627\u0644\u062A\u0639\u062F\u064A\u0644. \u0627\u0644\u0645\u062E\u0637\u0637\u0627\u062A S0 \u0623\u0648 S8\u061B \u064A\u0636\u063A\u0637 S8 \u0645\u0635\u0641\u0648\u0641\u0629 \u0627\u0644\u0641\u0647\u0627\u0631\u0633 \u0628\u0645\u0633\u062A\u0648\u064A\u0627\u062A \u0627\u0644\u0628\u062A \u0645\u0639 \u0627\u0644\u0633\u064A\u0627\u0642. \u062A\u063A\u064A\u064A\u0631 \u0639\u0645\u0642 \u0627\u0644\u0644\u0648\u0646 \u064A\u0639\u064A\u062F \u0643\u0645\u064A\u0629 \u0627\u0644\u0644\u0648\u062D\u0629 \u0645\u0646 \u0627\u0644\u0628\u0643\u0633\u0644\u0627\u062A \u0627\u0644\u0623\u0635\u0644\u064A\u0629\u061B \u0627\u0644\u0635\u0648\u0631 \u0642\u0644\u064A\u0644\u0629 \u0627\u0644\u0623\u0644\u0648\u0627\u0646 (\u0643\u0623\u064A\u0642\u0648\u0646\u0627\u062A \u0627\u0644\u0648\u0627\u062C\u0647\u0629) \u0642\u062F \u062A\u062D\u062A\u0641\u0638 \u0628\u0639\u062F\u062F \u0627\u0644\u0625\u062F\u062E\u0627\u0644\u0627\u062A. \u0639\u0646\u062F \u062A\u062D\u062F\u064A\u062F \u0627\u0644\u0644\u0648\u062D\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 \u062A\u064F\u0639\u0637\u0651\u0644 \u0647\u0630\u0647 \u0627\u0644\u0645\u062C\u0645\u0648\u0639\u0629 \u0648\u062A\u064F\u0636\u0628\u0637 \u0625\u062F\u062E\u0627\u0644\u0627\u062A RGBA \u0641\u064A \u0645\u062C\u0645\u0648\u0639\u0629 \xAB\u0644\u0648\u062D\u0629 RGBA \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629\xBB \u0623\u062F\u0646\u0627\u0647. \u0641\u064A \u0627\u0644\u0648\u0636\u0639 \u063A\u064A\u0631 \u0627\u0644\u0645\u0641\u0647\u0631\u0633 \u064A\u0643\u0648\u0646 \u0627\u0644\u0639\u0645\u0642 \u0647\u0648 \u0628\u062A\u0627\u062A \u0644\u0643\u0644 \u0642\u0646\u0627\u0629 (1\u201316) \u0648\u0644\u0627 \u062D\u0627\u062C\u0629 \u0644\u0644\u0648\u062D\u0629.",
      "alpha.legend": "\u0637\u0628\u0642\u0629 Alpha (\u0627\u0644\u0639\u0645\u0642 \xB7 \u0627\u0644\u0645\u062E\u0637\u0637 \xB7 \u0627\u0644\u0644\u0648\u062D\u0629)",
      "alpha.hint": "\u0625\u0644\u063A\u0627\u0621 \xAB\u062A\u0636\u0645\u064A\u0646 Alpha\xBB \u0623\u0639\u0644\u0627\u0647 \u064A\u0632\u064A\u0644 \u0637\u0628\u0642\u0629 alpha \u0628\u0627\u0644\u0643\u0627\u0645\u0644 (\u0628\u0644\u0627 \u0644\u0648\u062D\u0629\u060C \u0628\u0644\u0627 \u0643\u062A\u0644\u0629 \u0645\u0636\u063A\u0648\u0637\u0629) \u0648\u064A\u0642\u0644\u0644 \u0627\u0644\u062D\u062C\u0645. \u0639\u0646\u062F \u062A\u062D\u062F\u064A\u062F \u0627\u0644\u0644\u0648\u062D\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 \u062A\u064F\u0639\u0637\u0651\u0644 \u0647\u0630\u0647 \u0627\u0644\u0645\u062C\u0645\u0648\u0639\u0629: alpha \u0644\u064A\u0633\u062A \u0637\u0628\u0642\u0629 \u0645\u0646\u0641\u0635\u0644\u0629\u060C \u0648\u062A\u0643\u0645\u0646 \u0627\u0644\u0634\u0641\u0627\u0641\u064A\u0629 \u0641\u064A \u0642\u0646\u0627\u0629 A \u0644\u0643\u0644 \u0625\u062F\u062E\u0627\u0644 RGBA \u0645\u0634\u062A\u0631\u0643 \u0623\u062F\u0646\u0627\u0647\u060C \u0648\u064A\u064F\u062D\u062F\u064E\u0651\u062F \u0639\u062F\u062F \u0627\u0644\u0634\u0641\u0627\u0641\u0629 \u062C\u0632\u0626\u064A\u064B\u0627 \u0627\u0644\u0645\u062D\u062C\u0648\u0632\u0629 \u0641\u064A \u0627\u0644\u0645\u062C\u0645\u0648\u0639\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629. \u0641\u064A \u0627\u0644\u0648\u0636\u0639 \u0627\u0644\u0645\u0633\u062A\u0642\u0644 \u064A\u0639\u0637\u064A \u0627\u0644\u0639\u0645\u0642 \u0627\u0644\u062D\u062F \u0627\u0644\u0623\u0639\u0644\u0649 \u0644\u0644\u0645\u0633\u062A\u0648\u064A\u0627\u062A <code>2^d</code>\u060C \u0648\u064A\u0642\u0631\u0631 \u0627\u062E\u062A\u064A\u0627\u0631 \u0627\u0644\u0644\u0648\u062D\u0629 \u0623\u064A \u0645\u0633\u062A\u0648\u064A\u0627\u062A \u062A\u064F\u062E\u062A\u0627\u0631\u061B \u0627\u0646\u0642\u0631 \u0639\u0644\u0649 \u062E\u0644\u064A\u0629 \u0644\u0648\u062D\u0629 alpha \u0644\u062A\u0639\u062F\u064A\u0644 \u0645\u0633\u062A\u0648\u0627\u0647\u0627 \u0627\u0644\u0631\u0645\u0627\u062F\u064A\u060C \u0645\u0645\u0627 \u064A\u0639\u064A\u062F \u0627\u0644\u062A\u0631\u0645\u064A\u0632 \u0648\u0627\u0644\u062A\u062D\u062F\u064A\u062B \u062A\u0644\u0642\u0627\u0626\u064A\u064B\u0627.",
      "joint.legend": "\u0644\u0648\u062D\u0629 RGBA \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 (bit5)",
      "joint.max": "\u0627\u0644\u062D\u062F \u0627\u0644\u0623\u0639\u0644\u0649 \u0644\u0623\u0644\u0648\u0627\u0646 \u0627\u0644\u0644\u0648\u062D\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 (N)",
      "joint.max.title": "\u0623\u0642\u0635\u0649 \u0639\u062F\u062F \u0644\u0625\u062F\u062E\u0627\u0644\u0627\u062A \u0644\u0648\u062D\u0629 RGBA \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629\u061B \u0627\u0644\u0634\u0641\u0627\u0641 \u0628\u0627\u0644\u0643\u0627\u0645\u0644 \u064A\u0646\u062F\u0645\u062C \u0641\u064A \u0625\u062F\u062E\u0627\u0644 \u0648\u0627\u062D\u062F\u060C \u0648\u0627\u0644\u0628\u0627\u0642\u064A \u064A\u064F\u0648\u0632\u064E\u0651\u0639 \u062D\u0633\u0628 \u0627\u0644\u062A\u0643\u0631\u0627\u0631\u060C \u0648\u064A\u064F\u0634\u062A\u0642 \u0627\u0644\u0639\u0645\u0642 \u0645\u0646 \u0627\u0644\u0639\u062F\u062F \u0627\u0644\u0641\u0639\u0644\u064A",
      "joint.semi": "\u0627\u0644\u0623\u0644\u0648\u0627\u0646 \u0627\u0644\u0634\u0641\u0627\u0641\u0629 \u062C\u0632\u0626\u064A\u064B\u0627 \u0627\u0644\u0645\u062D\u062C\u0648\u0632\u0629",
      "joint.semi.title": "\u062E\u0644\u0627\u064A\u0627 \u0645\u062D\u062C\u0648\u0632\u0629 \u0644\u0640 8 &lt; Alpha &lt; 255\u061B \u0627\u0644\u0623\u0644\u0648\u0627\u0646 \u0627\u0644\u0645\u0639\u062A\u0645\u0629 \u062A\u0623\u062E\u0630 \u0627\u0644\u0628\u0627\u0642\u064A\u060C \u0627\u0644\u0627\u0641\u062A\u0631\u0627\u0636\u064A max(0, floor(log2(N/8))): 0 \u0639\u0646\u062F N&lt;16\u060C 1 \u0644\u0640 16\u201331\u060C 2 \u0644\u0640 32\u201363\u060C 3 \u0644\u0640 64\u2013127\u060C 5 \u0645\u0646 256. \u0642\u0627\u0628\u0644 \u0644\u0644\u062A\u0639\u062F\u064A\u0644\u061B \u064A\u064F\u0639\u0637\u0651\u0644 \u0648\u064A\u0635\u064A\u0631 0 \u0639\u0646\u062F \u063A\u064A\u0627\u0628 \u0627\u0644\u0628\u0643\u0633\u0644\u0627\u062A \u0627\u0644\u0634\u0641\u0627\u0641\u0629 \u062C\u0632\u0626\u064A\u064B\u0627\u061B \u064A\u064F\u062E\u0641\u064E\u0651\u0636 \u062A\u0644\u0642\u0627\u0626\u064A\u064B\u0627 \u0645\u0639 N \u0627\u0644\u0635\u063A\u064A\u0631\u061B \u064A\u064F\u0639\u0627\u062F \u0643\u062A\u0627\u0628\u062A\u0647 \u0628\u0627\u0644\u0639\u062F\u062F \u0627\u0644\u0641\u0639\u0644\u064A \u0628\u0639\u062F \u0627\u0644\u0627\u062E\u062A\u064A\u0627\u0631",
      "joint.method.title": "\u0627\u0644\u0637\u0631\u0642 \u0627\u0644\u0642\u064A\u0627\u0633\u064A\u0629 \u0628\u0646\u0641\u0633 \u0623\u0633\u0645\u0627\u0621 \u0648\u0645\u0639\u0627\u0646\u064A \u0627\u0644\u0644\u0648\u062D\u0627\u062A \u0627\u0644\u0645\u0633\u062A\u0642\u0644\u0629\u061B \u0627\u0644\u062E\u0648\u0627\u0631\u0632\u0645\u064A\u0629 \u0627\u0644\u062D\u0627\u0644\u064A\u0629 \u062A\u062D\u0627\u0641\u0638 \u0639\u0644\u0649 \u0627\u0644\u062A\u0642\u0633\u064A\u0645 \u0627\u0644\u062B\u0644\u0627\u062B\u064A \u0648\u0627\u0644\u062F\u0645\u062C \u0627\u0644\u0625\u062F\u0631\u0627\u0643\u064A \u0648\u0623\u0648\u0644\u0648\u064A\u0629 \u0627\u0644\u062D\u0648\u0627\u0641 \u0648\u0627\u0644\u0645\u062F\u0631\u062C \u0627\u0644\u0641\u0639\u0644\u064A \u0644\u0640 alpha",
      "joint.hint": "\u062A\u0642\u0633\u064A\u0645 \u062D\u0633\u0628 alpha \u0625\u0644\u0649 3 \u0641\u0626\u0627\u062A: \u0627\u0644\u0634\u0641\u0627\u0641/\u0627\u0644\u0642\u0631\u064A\u0628 \u0645\u0646 \u0627\u0644\u0634\u0641\u0627\u0641 \u064A\u0646\u062F\u0645\u062C \u0641\u064A \u0625\u062F\u062E\u0627\u0644 \u0648\u0627\u062D\u062F\u060C \u0648\u0627\u0644\u0634\u0641\u0627\u0641\u0629 \u062C\u0632\u0626\u064A\u064B\u0627 <code>8 &lt; Alpha &lt; 255</code> \u062A\u062D\u062A\u0643\u0631 \u062D\u0635\u0631\u064A\u064B\u0627 \u062E\u0644\u0627\u064A\u0627 \xAB\u0627\u0644\u0634\u0641\u0627\u0641\u0629 \u062C\u0632\u0626\u064A\u064B\u0627 \u0627\u0644\u0645\u062D\u062C\u0648\u0632\u0629\xBB\u060C \u0648\u0627\u0644\u0645\u0639\u062A\u0645\u0629 \u062A\u0623\u062E\u0630 \u0627\u0644\u0628\u0627\u0642\u064A \u2014 \u0627\u0644\u0641\u0626\u062A\u0627\u0646 \u0644\u0627 \u062A\u062A\u0646\u0627\u0641\u0633\u0627\u0646. \xAB\u0627\u062E\u062A\u064A\u0627\u0631 \u0627\u0644\u0644\u0648\u062D\u0629\xBB \u064A\u0633\u062A\u062E\u062F\u0645 \u0627\u0641\u062A\u0631\u0627\u0636\u064A\u064B\u0627 \u0627\u0644\u062E\u0648\u0627\u0631\u0632\u0645\u064A\u0629 \u0627\u0644\u062D\u0627\u0644\u064A\u0629 (\u0627\u0644\u0645\u062F\u0631\u062C \u0627\u0644\u0641\u0639\u0644\u064A \u0644\u0640 alpha + \u0623\u0648\u0644\u0648\u064A\u0629 \u0627\u0644\u062D\u0648\u0627\u0641 + \u0625\u0632\u0627\u0644\u0629 \u062A\u0643\u0631\u0627\u0631 \u0628\u062B\u0644\u0627\u062B \u0645\u0633\u062A\u0648\u064A\u0627\u062A)\u061B Adaptive / Selective / Perceptual / Dither \u0637\u0631\u0642 \u0642\u064A\u0627\u0633\u064A\u0629 \u0645\u0631\u0627\u062F\u0641\u0629 \u0644\u0644\u0648\u062D\u0627\u062A \u0627\u0644\u0645\u0633\u062A\u0642\u0644\u0629\u060C \u062A\u062D\u062A\u0631\u0645 \u062F\u0627\u0626\u0645\u064B\u0627 \u0627\u0644\u062A\u0642\u0633\u064A\u0645 \u0627\u0644\u062B\u0644\u0627\u062B\u064A \u0648\u062F\u0645\u062C \u0627\u0644\u0645\u062A\u0642\u0627\u0631\u0628\u0627\u062A \u0648\u062A\u0631\u062A\u064A\u0628 \u0642\u0631\u0628 \u0645\u0648\u0631\u0442\u043E\u043D\u060C \u0645\u0639 \u0625\u0636\u0627\u0641\u0629 Dither \u0644\u062A\u0646\u0642\u064A\u0637 \u062E\u0637\u0623 Floyd\u2013Steinberg. \u0627\u0644\u0639\u062F\u062F \u0627\u0644\u0645\u062D\u062C\u0648\u0632 \u0627\u0641\u062A\u0631\u0627\u0636\u064A\u064B\u0627 <code>max(0, floor(log2(N/8)))</code> (0 \u0639\u0646\u062F N&lt;16\u060C 1 \u0644\u0640 16\u201331\u060C 2 \u0644\u0640 32\u201363\u060C 3 \u0644\u0640 64\u2013127\u060C 5 \u0645\u0646 256)\u060C \u064A\u062A\u062D\u062F\u062B \u062A\u0644\u0642\u0627\u0626\u064A\u064B\u0627 \u0639\u0646\u062F \u062A\u063A\u064A\u064A\u0631 N (\u064A\u064F\u062D\u0641\u0638 \u0625\u0646 \u0639\u064F\u062F\u0650\u0651\u0644 \u064A\u062F\u0648\u064A\u064B\u0627)\u061B \u0639\u0646\u062F \u063A\u064A\u0627\u0628 \u0627\u0644\u0628\u0643\u0633\u0644\u0627\u062A \u0627\u0644\u0634\u0641\u0627\u0641\u0629 \u062C\u0632\u0626\u064A\u064B\u0627 (alpha \u0643\u0644\u0647\u0627 255) \u064A\u064F\u0636\u0628\u0637 \u0639\u0644\u0649 0 \u0648\u064A\u064F\u0639\u0637\u0651\u0644\u060C \u0648\u0628\u0639\u062F \u0627\u0644\u0627\u062E\u062A\u064A\u0627\u0631 \u064A\u064F\u0639\u0627\u062F \u0643\u062A\u0627\u0628\u0629 \u0627\u0644\u062D\u0642\u0644 \u0628\u0640**\u0627\u0644\u0639\u062F\u062F \u0627\u0644\u0641\u0639\u0644\u064A** \u0644\u0644\u0625\u062F\u062E\u0627\u0644\u0627\u062A \u0627\u0644\u0634\u0641\u0627\u0641\u0629 \u062C\u0632\u0626\u064A\u064B\u0627 (\u0642\u062F \u0644\u0627 \u064A\u062A\u062D\u0642\u0642 \u0627\u0644\u0645\u0637\u0644\u0648\u0628 \u0645\u0639 N \u0627\u0644\u0635\u063A\u064A\u0631 \u0623\u0648 \u0627\u0644\u0635\u0648\u0631\u0629 \u0623\u062D\u0627\u062F\u064A\u0629 \u0627\u0644\u0644\u0648\u0646). \u0634\u0631\u064A\u0637 \u0627\u0644\u062D\u0627\u0644\u0629 \u064A\u0639\u0631\u0636 \u0627\u0644\u0639\u062F\u062F \u0627\u0644\u0641\u0639\u0644\u064A \u0648\u0639\u0645\u0642 \u0627\u0644\u0631\u0623\u0633 \u0627\u0644\u0645\u0634\u062A\u0642 \u0628\u0640 <code>ceil(log2 \u0627\u0644\u0639\u062F\u062F \u0627\u0644\u0641\u0639\u0644\u064A)</code>. \u0623\u0635\u063A\u0631 N \u064A\u0639\u0646\u064A \u0645\u0644\u0641\u064B\u0627 \u0623\u0635\u063A\u0631 \u0648\u062E\u0637\u0623\u064B \u0623\u0643\u0628\u0631. \u0627\u0646\u0642\u0631 \u0639\u0644\u0649 \u062E\u0644\u064A\u0629 \u0644\u0641\u062A\u062D \u0645\u0646\u062A\u0642\u064A RGBA \u0648\u062A\u0639\u062F\u064A\u0644 \u0643\u0644 RGB \u0648Alpha. \u0625\u0644\u063A\u0627\u0621 \u062A\u062D\u062F\u064A\u062F \u0627\u0644\u0645\u0631\u0628\u0639 \u064A\u0639\u0637\u0651\u0644 \u0647\u0630\u0647 \u0627\u0644\u0645\u062C\u0645\u0648\u0639\u0629 \u0648\u064A\u0633\u062A\u0639\u064A\u062F \u0645\u062C\u0645\u0648\u0639\u062A\u064A RGB / Alpha.",
      "bottom.hint": "\u062A\u063A\u064A\u064A\u0631 \u0627\u0644\u0639\u0645\u0642 \u0623\u0648 \u0627\u0644\u0645\u062E\u0637\u0637 \u0623\u0648 \u0637\u0631\u064A\u0642\u0629 \u0627\u0644\u0644\u0648\u062D\u0629 \u064A\u0639\u064A\u062F \u0627\u0644\u062A\u0631\u0645\u064A\u0632 \u0648\u064A\u062D\u062F\u062B \u0627\u0644\u0645\u0639\u0627\u064A\u0646\u0629 \u0641\u0648\u0631\u064B\u0627\u060C \u0648\u062A\u062A\u062D\u062F\u062B \u062F\u0631\u062C\u0629 \u0627\u0644\u062C\u0648\u062F\u0629 \u0645\u0639\u0647. \xABVADG \u062A\u0644\u0642\u0627\u0626\u064A (\u0627\u0644\u062C\u0648\u062F\u0629 \u0623\u0648\u0644\u064B\u0627)\xBB \u0628\u0644\u0627 \u0645\u0639\u0627\u0645\u0644\u0627\u062A\u060C \u064A\u0646\u0634\u0626 \u0645\u0639\u0627\u064A\u0646\u0629 \u0641\u0642\u0637 \u0648\u0644\u0627 \u064A\u0646\u0632\u0651\u0644\u061B \u0623\u0643\u0651\u062F \u062B\u0645 \u0627\u0646\u0642\u0631 \xAB\u062A\u0646\u0632\u064A\u0644 .vadg\xBB. \u0644\u0644\u062D\u062C\u0645 \u0627\u062E\u062A\u0631 S8 (\u0645\u0633\u062A\u0648\u064A\u0627\u062A \u0627\u0644\u0628\u062A \u0645\u0639 \u0627\u0644\u0633\u064A\u0627\u0642)\u060C \u0648\u064A\u0646\u0637\u0628\u0642 \u0639\u0644\u0649 \u0637\u0628\u0642\u0629 alpha INDEXED \u0648\u0637\u0628\u0642\u0629 \u0641\u0647\u0627\u0631\u0633 RGB \u0627\u0644\u0645\u0633\u062A\u0642\u0644\u0629 \u0648\u0637\u0628\u0642\u0629 \u0627\u0644\u0644\u0648\u0646 RGBA \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629. \u062A\u064F\u0635\u063A\u064E\u0651\u0631 \u0627\u0644\u0635\u0648\u0631 \u0627\u0644\u0643\u0628\u064A\u0631\u0629 \u0625\u0644\u0649 2048 \u0628\u0643\u0633\u0644.",
      "footer": "\u0644\u0639\u0631\u0636 VADG \u0641\u064A \u0635\u0641\u062D\u0629 \u064A\u0643\u0641\u064A <code>VADG.render('#view', './image.vadg')</code>\u061B \u0648\u0644\u0644\u062A\u062D\u0648\u064A\u0644 <code>VADGEncoder.imageToVadg(file)</code>. \u0627\u0644\u062A\u0641\u0627\u0635\u064A\u0644 \u0641\u064A <code>README.md</code>.",
      "dialog.title": "\u062A\u0639\u062F\u064A\u0644 \u0625\u062F\u062E\u0627\u0644 \u0627\u0644\u0644\u0648\u062D\u0629",
      "dialog.preview": "\u0645\u0639\u0627\u064A\u0646\u0629",
      "dialog.ok": "\u0645\u0648\u0627\u0641\u0642",
      "dialog.cancel": "\u0625\u0644\u063A\u0627\u0621",
      "dlg.joint": "\u062A\u0639\u062F\u064A\u0644 \u0625\u062F\u062E\u0627\u0644 RGBA \u0627\u0644\u0645\u0634\u062A\u0631\u0643 {n} (bit5)",
      "dlg.color": "\u062A\u0639\u062F\u064A\u0644 \u0625\u062F\u062E\u0627\u0644 RGB {n}",
      "dlg.alpha": "\u062A\u0639\u062F\u064A\u0644 \u0625\u062F\u062E\u0627\u0644 Alpha \u0627\u0644\u0631\u0645\u0627\u062F\u064A {n}",
      "dlg.editing-joint": "\u062A\u062D\u0631\u064A\u0631 \u0625\u062F\u062E\u0627\u0644 RGBA \u0627\u0644\u0645\u0634\u062A\u0631\u0643 {n}: RGB \u0648Alpha \u0644\u0647\u0630\u0627 \u0627\u0644\u0625\u062F\u062E\u0627\u0644 \u0628\u0634\u0643\u0644 \u0645\u0646\u0641\u0635\u0644\u2026",
      "dlg.editing": "\u062A\u062D\u0631\u064A\u0631 \u0625\u062F\u062E\u0627\u0644 \u0627\u0644\u0644\u0648\u062D\u0629 {n}\u2026",
      "status.reading": "\u062C\u0627\u0631\u064D \u0642\u0631\u0627\u0621\u0629 {name} \u2026",
      "status.loaded-vadg": "\u062A\u0645 \u062A\u062D\u0645\u064A\u0644 VADG\u061B \u064A\u0645\u0643\u0646\u0643 \u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u062A\u0631\u0645\u064A\u0632 \u0623\u0648 \u062A\u0635\u062F\u064A\u0631 PNG",
      "status.img-loaded": "\u062A\u0645 \u062A\u062D\u0645\u064A\u0644 \u0627\u0644\u0635\u0648\u0631\u0629\u060C \u0639\u062F\u0651\u0644 \u0627\u0644\u0645\u0639\u0627\u0645\u0644\u0627\u062A \u0644\u0645\u0639\u0627\u064A\u0646\u0629 \u0641\u0648\u0631\u064A\u0629",
      "status.read-fail": "\u0641\u0634\u0644 \u0627\u0644\u0642\u0631\u0627\u0621\u0629: {msg}",
      "status.quality-hint-load": "\u0644\u0627 \u062A\u0648\u062C\u062F \u0628\u0643\u0633\u0644\u0627\u062A \u0623\u0635\u0644\u064A\u0629 \u0644\u0644\u0645\u0642\u0627\u0631\u0646\u0629 \u0645\u0639 .vadg \u0645\u062D\u0645\u0651\u0644",
      "status.quality-hint-gen": "\u062A\u0638\u0647\u0631 \u0627\u0644\u062F\u0631\u062C\u0629 \u0628\u0639\u062F \u0625\u0646\u0634\u0627\u0621 \u0645\u0639\u0627\u064A\u0646\u0629 VADG",
      "status.size-limit": " (\u0645\u064F\u0635\u063A\u064E\u0651\u0631 \u0625\u0644\u0649 2048 \u0628\u0643\u0633\u0644)",
      "info.size": "\u0627\u0644\u062D\u062C\u0645: {w} \xD7 {h}",
      "info.colors": "\u0623\u0644\u0648\u0627\u0646 \u0645\u062E\u062A\u0644\u0641\u0629: {n}",
      "info.colors-over": "\u0623\u0643\u062B\u0631 \u0645\u0646 256",
      "info.tip": "\u062A\u0639\u062F\u064A\u0644 \u0627\u0644\u0645\u0639\u0627\u0645\u0644\u0627\u062A \u0639\u0644\u0649 \u0627\u0644\u064A\u0645\u064A\u0646 \u064A\u062D\u062F\u062B \u0627\u0644\u0645\u0639\u0627\u064A\u0646\u0629 \u0641\u0648\u0631\u064B\u0627\u061B \u064A\u0645\u0643\u0646\u0643 \u0623\u064A\u0636\u064B\u0627 \u0627\u0644\u0646\u0642\u0631 \u0639\u0644\u0649 \xAB\u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0625\u0644\u0649 VADG\xBB.",
      "status.encoding": "\u0627\u0643\u062A\u0645\u0644 \u0627\u0644\u062A\u062D\u0648\u064A\u0644: {size}\u060C \u0627\u0644\u062C\u0648\u062F\u0629 {q}",
      "status.encode-fail": "\u0641\u0634\u0644 \u0627\u0644\u062A\u062D\u0648\u064A\u0644: {msg}",
      "status.auto-running": "\u062C\u0627\u0631\u064D \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A \u0625\u0644\u0649 VADG (\u0627\u0644\u062C\u0648\u062F\u0629 \u0623\u0648\u0644\u064B\u0627)\u2026",
      "info.auto-title": "[VADG \u062A\u0644\u0642\u0627\u0626\u064A \xB7 \u0627\u0644\u062C\u0648\u062F\u0629 \u0623\u0648\u0644\u064B\u0627]",
      "info.auto-palette": "\u0627\u0644\u0644\u0648\u062D\u0629: {type}{joint}",
      "info.auto-joint": " RGBA \u0645\u0634\u062A\u0631\u0643\u0629 (bit5)",
      "info.auto-dual": " RGB \u0628\u0637\u0628\u0642\u062A\u064A\u0646",
      "info.auto-search": "\u0627\u0644\u0628\u062D\u062B: N={n} (\u0627\u0644\u062D\u062F \u0627\u0644\u0645\u0647\u064A\u0645\u0646 {floor})\u060C {semi} \u062E\u0644\u064A\u0629 \u0634\u0641\u0627\u0641\u0629 \u062C\u0632\u0626\u064A\u064B\u0627 \u0645\u062D\u062C\u0648\u0632\u0629{actual}",
      "info.auto-search-actual": " ({n} \u0641\u0639\u0644\u064A\u0629)",
      "info.auto-quality": "\u0647\u062F\u0641 \u0627\u0644\u062C\u0648\u062F\u0629: {pct}% (\u0627\u0644\u0645\u0642\u062F\u064E\u0651\u0631 {q} \u0639\u0646\u062F \u0627\u0644\u0627\u062E\u062A\u064A\u0627\u0631)",
      "info.auto-scheme": "\u0627\u0644\u0645\u062E\u0637\u0637: {scheme} (\u0645\u0642\u0627\u0631\u0646\u0629 {n} \u0645\u0631\u0634\u062D{trunc})",
      "info.auto-trunc": "\u060C \u062A\u0645 \u0642\u0637\u0639 \u0645\u064A\u0632\u0627\u0646\u064A\u0629 \u0627\u0644\u0628\u062D\u062B",
      "info.auto-result": "\u0627\u0644\u0646\u062A\u064A\u062C\u0629: {size}\u061B \u062A\u0645 \u0625\u0646\u0634\u0627\u0621 \u0627\u0644\u0645\u0639\u0627\u064A\u0646\u0629\u060C \u0644\u0645 \u064A\u064F\u0646\u0632\u064E\u0651\u0644",
      "status.auto-done": "\u0627\u0643\u062A\u0645\u0644 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A: \u0627\u0644\u062C\u0648\u062F\u0629 \u0627\u0644\u0645\u0642\u0627\u0633\u0629 {q} / \u0627\u0644\u0647\u062F\u0641 {target}\u060C {size} (\u0645\u0639\u0627\u064A\u0646\u0629 \u0641\u0642\u0637\u060C \u0644\u0645 \u064A\u064F\u0646\u0632\u064E\u0651\u0644)",
      "status.auto-fail": "\u0641\u0634\u0644 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A: {msg}",
      "sample.builtin": "builtin_sample.vadg (\u0627\u0644\u0639\u064A\u0646\u0629 \u0627\u0644\u0645\u062F\u0645\u062C\u0629)",
      "status.sample-loaded": "\u062A\u0645 \u062A\u062D\u0645\u064A\u0644 \u0627\u0644\u0639\u064A\u0646\u0629 \u0627\u0644\u0645\u062F\u0645\u062C\u0629",
      "status.load-fail": "\u0641\u0634\u0644 \u0627\u0644\u062A\u062D\u0645\u064A\u0644: {msg}",
      "status.downloaded": "\u062A\u0645 \u062A\u0646\u0632\u064A\u0644 {name}",
      "status.png-exported": "\u062A\u0645 \u062A\u0635\u062F\u064A\u0631 PNG",
      "status.png-fail": "\u0641\u0634\u0644 \u062A\u0635\u062F\u064A\u0631 PNG: {msg}",
      "status.palette-cancel": "\u0623\u064F\u0644\u063A\u064A \u0627\u0644\u062A\u0639\u062F\u064A\u0644\u060C \u0627\u0633\u062A\u064F\u0639\u064A\u062F\u062A \u0627\u0644\u0644\u0648\u062D\u0629",
      "status.palette-joint": "\u0639\u064F\u062F\u0650\u0651\u0644 \u0625\u062F\u062E\u0627\u0644 RGBA \u0627\u0644\u0645\u0634\u062A\u0631\u0643 {n} (Alpha={a})\u060C \u062C\u0627\u0631\u064D \u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u062A\u0631\u0645\u064A\u0632\u2026",
      "status.palette-color": "\u0639\u064F\u062F\u0650\u0651\u0644 \u0625\u062F\u062E\u0627\u0644 \u0627\u0644\u0644\u0648\u062D\u0629 {n}\u060C \u062C\u0627\u0631\u064D \u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u062A\u0631\u0645\u064A\u0632\u2026",
      "status.palette-alpha": "\u0639\u064F\u062F\u0650\u0651\u0644 \u0625\u062F\u062E\u0627\u0644 \u0644\u0648\u062D\u0629 Alpha {n}\u060C \u062C\u0627\u0631\u064D \u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u062A\u0631\u0645\u064A\u0632\u2026",
      "status.palette-ok": "\u062A\u0645 \u062A\u0637\u0628\u064A\u0642 \u062A\u0639\u062F\u064A\u0644\u0627\u062A \u0627\u0644\u0645\u0646\u062A\u0642\u064A",
      "bit.color": "{d} \u0628\u062A ({n} \u0644\u0648\u0646)",
      "bit.per-channel": "{d} \u0628\u062A ({n} \u0645\u0633\u062A\u0648\u0649/\u0642\u0646\u0627\u0629)",
      "bit.alpha": "{d} \u0628\u062A ({n} \u0645\u0633\u062A\u0648\u0649)",
      "bit.per-pixel": "{d} \u0628\u062A ({n} \u0645\u0633\u062A\u0648\u0649/\u0628\u0643\u0633\u0644)",
      "info.file": "\u0627\u0644\u0645\u0644\u0641: {label}",
      "info.model": "\u0627\u0644\u0646\u0645\u0648\u0630\u062C: {model}",
      "info.model-direct": "\u063A\u064A\u0631 \u0645\u0641\u0647\u0631\u0633",
      "info.palette": "\u0627\u0644\u0644\u0648\u062D\u0629: {p}",
      "info.palette-joint": "RGBA \u0645\u0634\u062A\u0631\u0643\u0629 (bit5)",
      "info.palette-dual": "\u0644\u0648\u062D\u062A\u0627\u0646 \u0645\u0633\u062A\u0642\u0644\u062A\u0627\u0646",
      "info.depth": "\u0627\u0644\u0639\u0645\u0642: \u0627\u0644\u0644\u0648\u0646 {c} \u0628\u062A / alpha {a} \u0628\u062A",
      "info.scheme": "\u0627\u0644\u0645\u062E\u0637\u0637: {c} / {a}",
      "info.format": "\u0627\u0644\u062A\u0646\u0633\u064A\u0642: {c} / {a}",
      "info.bytes": "\u0627\u0644\u062D\u062C\u0645: {size}",
      "info.lossy": "\u0641\u0642\u062F: \u0627\u0644\u0644\u0648\u0646 {c} / alpha {a}",
      "yes": "\u0646\u0639\u0645",
      "no": "\u0644\u0627",
      "info.ratio": "\u0646\u0633\u0628\u0629 \u0625\u0644\u0649 \u0627\u0644\u0645\u0635\u062F\u0631: {pct}% (\u0627\u0644\u0645\u0635\u062F\u0631 {size})",
      "info.warn": "\u062A\u062D\u0630\u064A\u0631: {msg}",
      "scheme.s0-short": "S0 \u0628\u0644\u0627",
      "scheme.s8-short": "S8 \u0645\u0633\u062A\u0648\u064A\u0627\u062A \u0628\u062A",
      "status.alpha-requant": "\u0623\u064F\u0639\u064A\u062F \u0627\u0644\u0643\u0645\u064A\u0629 \u062D\u0633\u0628 Alpha {label}: \u0644\u0648\u062D\u0629 \u0645\u0634\u062A\u0631\u0643\u0629 {levels} \u0645\u0633\u062A\u0648\u0649 \u0634\u0641\u0627\u0641\u064A\u0629 / {n} \u0625\u062F\u062E\u0627\u0644 (\u0639\u0645\u0642 \u0641\u0647\u0631\u0633 \u0627\u0644\u0631\u0623\u0633 {d} \u0628\u062A)",
      "status.alpha-cap": "{v} \u0628\u062A (\u062D\u062F {n} \u0645\u0633\u062A\u0648\u0649)",
      "status.depth-requant": "\u0623\u064F\u0639\u064A\u062F \u0643\u0645\u064A\u0629 \u0627\u0644\u0644\u0648\u062D\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 \u0645\u0646 \u0627\u0644\u0628\u0643\u0633\u0644\u0627\u062A \u0627\u0644\u0623\u0635\u0644\u064A\u0629 \u0639\u0646\u062F {d} \u0628\u062A: {n} \u0625\u062F\u062E\u0627\u0644 (\u0639\u0645\u0642 \u0641\u0647\u0631\u0633 \u0627\u0644\u0631\u0623\u0633 {fd} \u0628\u062A)",
      "status.joint-cap": "\u062D\u062F {v} \u0625\u062F\u062E\u0627\u0644",
      "status.joint-reserve": "\u0627\u062D\u062C\u0632 {v} \u0625\u062F\u062E\u0627\u0644 \u0634\u0641\u0627\u0641 \u062C\u0632\u0626\u064A\u064B\u0627",
      "status.joint-recolor": "\u0623\u064F\u0639\u064A\u062F \u0627\u062E\u062A\u064A\u0627\u0631 \u0627\u0644\u0644\u0648\u062D\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 \u0628\u0640 {label}: {n} \u0625\u062F\u062E\u0627\u0644 / {levels} \u0645\u0633\u062A\u0648\u0649 alpha (\u0639\u0645\u0642 \u0641\u0647\u0631\u0633 \u0627\u0644\u0631\u0623\u0633 {d} \u0628\u062A)",
      "status.switch-joint": "\u062A\u0645 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0625\u0644\u0649 \u0644\u0648\u062D\u0629 RGBA \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629: \u0645\u062C\u0645\u0648\u0639\u062A\u0627 RGB / Alpha \u0645\u0639\u0637\u0644\u062A\u0627\u0646\u060C \u0627\u0644\u0645\u062C\u0645\u0648\u0639\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 \u0645\u0641\u0639\u0651\u0644\u0629",
      "status.switch-dual": "\u062A\u0645 \u0627\u0644\u062A\u062D\u0648\u064A\u0644 \u0625\u0644\u0649 \u0644\u0648\u062D\u0627\u062A \u0645\u0633\u062A\u0642\u0644\u0629: \u0627\u0633\u062A\u064F\u0639\u064A\u062F\u062A \u0645\u062C\u0645\u0648\u0639\u062A\u0627 RGB / Alpha\u060C \u0627\u0644\u0645\u062C\u0645\u0648\u0639\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 \u0645\u0639\u0637\u0651\u0644\u0629",
      "status.joint-method": "\u0623\u064F\u0639\u064A\u062F \u0627\u062E\u062A\u064A\u0627\u0631 \u0627\u0644\u0644\u0648\u062D\u0629 \u0627\u0644\u0645\u0634\u062A\u0631\u0643\u0629 \u0628\u0640 \xAB{label}\xBB",
      "status.init": "\u0627\u0641\u062A\u062D \u0645\u0644\u0641 .vadg \u0644\u0639\u0631\u0636\u0647\u060C \u0623\u0648 \u0627\u0641\u062A\u062D PNG / JPEG / WebP \u0648\u063A\u064A\u0631\u0647\u0627 \u0644\u062A\u062D\u0648\u064A\u0644\u0647\u0627 \u0625\u0644\u0649 .vadg"
    }
  };
  var STORAGE_KEY = "vadg-viewer-lang";
  var currentLang = "zh-CN";
  function normalize(code) {
    if (!code) return null;
    const c = String(code).toLowerCase().replace("_", "-");
    if (c.startsWith("zh")) return "zh-CN";
    if (c.startsWith("en")) return "en";
    if (c.startsWith("fr")) return "fr";
    if (c.startsWith("ru")) return "ru";
    if (c.startsWith("es")) return "es";
    if (c.startsWith("ar")) return "ar";
    return null;
  }
  function detect() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      const s = normalize(saved);
      if (s) return s;
    } catch {
    }
    const candidates = [];
    if (typeof navigator !== "undefined") {
      if (Array.isArray(navigator.languages)) candidates.push(...navigator.languages);
      if (navigator.language) candidates.push(navigator.language);
      if (navigator.userLanguage) candidates.push(navigator.userLanguage);
    }
    for (const c of candidates) {
      const n = normalize(c);
      if (n) return n;
    }
    return "zh-CN";
  }
  function t(key, params) {
    const dict = DICT[currentLang] || DICT["zh-CN"];
    let text = dict[key];
    if (text === void 0) text = DICT.en[key] !== void 0 ? DICT.en[key] : key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{${k}}`, String(v));
      }
    }
    return text;
  }
  function applyStatic() {
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    document.querySelectorAll("[data-i18n-title]").forEach((el) => {
      el.setAttribute("title", t(el.getAttribute("data-i18n-title")));
    });
    document.querySelectorAll("[data-i18n-html]").forEach((el) => {
      el.innerHTML = t(el.getAttribute("data-i18n-html"));
    });
    document.documentElement.lang = currentLang;
    document.documentElement.dir = currentLang === "ar" ? "rtl" : "ltr";
    const titleEl = document.querySelector("title");
    if (titleEl) titleEl.textContent = t("title");
  }
  function setLanguage(code) {
    const n = normalize(code);
    currentLang = n || "zh-CN";
    try {
      localStorage.setItem(STORAGE_KEY, currentLang);
    } catch {
    }
    applyStatic();
    const select = document.getElementById("lang-select");
    if (select) select.value = currentLang;
    window.dispatchEvent(new CustomEvent("vadg:languagechange", { detail: { language: currentLang } }));
  }
  function currentLanguage() {
    return currentLang;
  }
  function initI18n() {
    for (const lang of LANGUAGES) {
      if (!DICT[lang.code]) throw new Error(`missing dictionary: ${lang.code}`);
    }
    const select = document.getElementById("lang-select");
    if (select) {
      select.innerHTML = LANGUAGES.map((l) => `<option value="${l.code}">${l.native}</option>`).join("");
      select.addEventListener("change", () => setLanguage(select.value));
    }
    setLanguage(detect());
  }
  window.VADG_I18N = { t, setLanguage, detect, currentLanguage, initI18n, LANGUAGES };

  // viewer/viewer-entry.js
  initI18n();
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
  var qualityScoreElement = document.getElementById("quality-score");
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
    jointEntries: null,
    // [r,g,b,a] entries when joint mode is active
    quality: null,
    qualityTarget: null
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
      sizeBadge.textContent = t("vadg-size", { s: "\u2014" });
      sizeBadge.className = "size-badge empty";
    } else {
      sizeBadge.textContent = t("vadg-size", { s: formatBytes(bytes.length) });
      sizeBadge.className = "size-badge";
    }
  }
  function setQualityScore(score, target = null) {
    state.quality = Number.isFinite(score) ? score : null;
    state.qualityTarget = Number.isFinite(target) ? target : null;
    if (state.quality === null) {
      qualityScoreElement.textContent = t("quality.score");
      qualityScoreElement.className = "quality-score empty";
      return;
    }
    const percent = (state.quality * 100).toFixed(1);
    const goal = state.qualityTarget === null ? "" : t("quality.goal", { p: (state.qualityTarget * 100).toFixed(1) });
    qualityScoreElement.textContent = t("quality.value", {
      score: state.quality.toFixed(4),
      percent,
      goal
    });
    qualityScoreElement.className = state.qualityTarget !== null && state.quality < state.qualityTarget - 1e-9 ? "quality-score low" : "quality-score";
  }
  function clearQualityScore(hint) {
    setQualityScore(null);
    if (hint) qualityScoreElement.title = hint;
    else qualityScoreElement.removeAttribute("title");
  }
  function refreshQualityFromPreview(image, target = null) {
    setQualityScore(scoreRgbaQuality(state.rgba, image), target);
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
  var schemeName = (id) => ({ 0: t("scheme.s0-short"), 8: t("scheme.s8-short"), 255: "CUSTOM" })[id] || `0x${id.toString(16)}`;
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
      jointMaxColorsInput.value = String(Math.max(2, image.colorPalette.length));
      syncSemiDefault();
      state.jointEntries = image.colorPalette.map(([r, g, b, a]) => [r, g, b, a]);
      state.colorIndices = image.colorIndices;
    } else {
      selectValue(alphaDepthSelect, image.alphaDepth || 1);
    }
  }
  function describeVadg(image, label, bytes) {
    const lines = [
      t("info.file", { label }),
      t("info.size", { w: image.width, h: image.height }),
      t("info.model", { model: image.colorModel === 0 ? "INDEXED" : t("info.model-direct") }),
      t("info.palette", { p: image.jointPalette ? t("info.palette-joint") : t("info.palette-dual") }),
      t("info.depth", { c: image.colorDepth, a: image.alphaDepth }),
      t("info.scheme", { c: schemeName(image.colorScheme), a: schemeName(image.alphaScheme) }),
      t("info.format", { c: colorFormatName(image.colorFormat), a: alphaFormatName(image.alphaFormat) }),
      t("info.bytes", { size: formatBytes(bytes.length) })
    ];
    if (image.colorLossy || image.alphaLossy) {
      lines.push(t("info.lossy", {
        c: image.colorLossy ? t("yes") : t("no"),
        a: image.alphaLossy ? t("yes") : t("no")
      }));
    }
    if (state.sourceBytes && state.sourceBytes.length !== bytes.length) {
      const ratio = (bytes.length / state.sourceBytes.length * 100).toFixed(1);
      lines.push(t("info.ratio", { pct: ratio, size: formatBytes(state.sourceBytes.length) }));
    }
    if (image.warnings.length) lines.push(t("info.warn", { msg: image.warnings.join("\uFF1B") }));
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
    clearQualityScore(t("status.quality-hint-load"));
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
    setStatus(t("status.reading", { name: file.name }));
    try {
      const rawBytes = new Uint8Array(await file.arrayBuffer());
      const isVadg = /\.vadg$/i.test(file.name) || file.type === "image/x-vadg";
      if (isVadg) {
        state.sourceBytes = rawBytes;
        state.sourceLabel = file.name;
        showVadg(rawBytes, file.name);
        setStatus(t("status.loaded-vadg"));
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
      clearQualityScore(t("status.quality-hint-gen"));
      sourceInfo.textContent = `${file.name} \xB7 ${result.image.width}\xD7${result.image.height} \xB7 ${formatBytes(state.sourceBytes.length)}`;
      const limited = result.image.width > 2048 || result.image.height > 2048 ? t("status.size-limit") : "";
      info.textContent = [
        t("info.size", { w: result.image.width, h: result.image.height }) + limited,
        t("info.colors", { n: state.uniqueColors > 256 ? t("info.colors-over") : state.uniqueColors }),
        t("info.tip")
      ].join("\n");
      encodeButton.disabled = false;
      autoButton.disabled = false;
      saveButton.disabled = true;
      pngButton.disabled = true;
      updateControlState();
      setStatus(t("status.img-loaded"));
    } catch (error) {
      setStatus(t("status.read-fail", { msg: error.message }), true);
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
    const colorScheme = parseScheme(activeSchemeSelect.value, 8);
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
    for (const c of counts) {
      starts.push(offset);
      offset += c;
    }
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
      dialogTitle.textContent = t("dlg.joint", { n: index + 1 });
      dialogRgb.value = colorKeyToHex(snapshot[0] << 16 | snapshot[1] << 8 | snapshot[2]);
      dialogAlpha.value = String(snapshot[3]);
      dialogAlphaNumber.value = String(snapshot[3]);
      dialogAlphaRow.hidden = false;
    } else if (editKind === "color") {
      if (!state.colorPalette || index >= state.colorPalette.length) return;
      snapshot = state.colorPalette[index];
      dialogTitle.textContent = t("dlg.color", { n: index + 1 });
      dialogRgb.value = colorKeyToHex(snapshot);
      dialogAlphaRow.hidden = true;
    } else {
      if (!state.alphaPalette || index >= state.alphaPalette.length) return;
      snapshot = state.alphaPalette[index];
      dialogTitle.textContent = t("dlg.alpha", { n: index + 1 });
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
    setStatus(editKind === "joint" ? t("dlg.editing-joint", { n: index + 1 }) : t("dlg.editing", { n: index + 1 }));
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
      setStatus(t("status.palette-cancel"));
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
      setStatus(t("status.palette-joint", { n: index + 1, a }));
    } else if (kind === "color") {
      if (!state.colorPalette || index >= state.colorPalette.length) return;
      state.colorPalette[index] = parseHexColor(dialogRgb.value);
      setStatus(t("status.palette-color", { n: index + 1 }));
    } else {
      if (!state.alphaPalette || index >= state.alphaPalette.length) return;
      state.alphaPalette[index] = hexToAlphaValue(dialogRgb.value);
      setStatus(t("status.palette-alpha", { n: index + 1 }));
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
    setStatus(t("status.palette-ok"));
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
    if (depthLabel) depthLabel.textContent = indexed ? t("color-depth.indexed") : t("color-depth.direct");
    for (const option of depthSelect.options) {
      const d = parseInt(option.value, 10);
      option.textContent = indexed ? t("bit.color", { d, n: 1 << d }) : t("bit.per-channel", { d, n: 1 << d });
    }
    for (const option of alphaDepthSelect.options) {
      const d = parseInt(option.value, 10);
      option.textContent = indexed ? t("bit.alpha", { d, n: 1 << d }) : t("bit.per-pixel", { d, n: 1 << d });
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
      const actualSemi = state.jointEntries ? state.jointEntries.filter((e) => e[3] > 8 && e[3] < 255).length : 0;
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
      refreshQualityFromPreview(image);
      saveButton.disabled = false;
      pngButton.disabled = false;
      if (announce) setStatus(t("status.encoding", { size: formatBytes(bytes.length), q: state.quality.toFixed(4) }));
    } catch (error) {
      setStatus(t("status.encode-fail", { msg: error.message }), true);
    }
  }
  async function autoEncodeAndPreview() {
    if (!state.rgba) return;
    clearTimeout(liveTimer);
    setStatus(t("status.auto-running"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    try {
      const { bytes, analysis } = encodeVadgOneClickDetailed({
        width: state.rgba.width,
        height: state.rgba.height,
        rgba: state.rgba.rgba
      });
      const image = decodeVadg(bytes);
      resetCustomPalettes();
      syncControlsFromImage(image);
      updateControlState();
      drawPixels(image);
      state.vadgBytes = bytes;
      describeVadg(image, `${state.sourceLabel.replace(/\.[^.]+$/, "")}.vadg`, bytes);
      updateSizeBadge(bytes);
      refreshQualityFromPreview(image, analysis.targetQuality);
      saveButton.disabled = false;
      pngButton.disabled = false;
      const schemeLabel = (id) => ({ 0: "S0", 8: "S8" })[id] || `0x${id.toString(16)}`;
      info.textContent += [
        "",
        t("info.auto-title"),
        t("info.auto-palette", {
          type: analysis.paletteType,
          joint: analysis.joint ? t("info.auto-joint") : t("info.auto-dual")
        }),
        t("info.auto-search", {
          n: analysis.maxColors,
          floor: analysis.dominantColorFloor,
          semi: analysis.semiColorCount,
          actual: analysis.actualSemiEntries === void 0 ? "" : t("info.auto-search-actual", { n: analysis.actualSemiEntries })
        }),
        t("info.auto-quality", {
          pct: (analysis.targetQuality * 100).toFixed(1),
          q: analysis.quality.toFixed(4)
        }),
        t("info.auto-scheme", {
          scheme: schemeLabel(analysis.scheme),
          n: analysis.candidates.length,
          trunc: analysis.budgetExceeded ? t("info.auto-trunc") : ""
        }),
        t("info.auto-result", { size: formatBytes(bytes.length) })
      ].join("\n");
      setStatus(t("status.auto-done", {
        q: state.quality.toFixed(4),
        target: analysis.targetQuality.toFixed(2),
        size: formatBytes(bytes.length)
      }));
    } catch (error) {
      setStatus(t("status.auto-fail", { msg: error.message }), true);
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
      showVadg(bytes, t("sample.builtin"));
      setStatus(t("status.sample-loaded"));
    } catch (error) {
      setStatus(t("status.load-fail", { msg: error.message }), true);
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
    setStatus(t("status.downloaded", { name }));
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
      setStatus(t("status.png-exported"));
    } catch (error) {
      setStatus(t("status.png-fail", { msg: error.message }), true);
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
        const label = select === alphaDepthSelect ? t("status.alpha-cap", { v: select.value, n: 1 << Number(select.value) }) : select.options[select.selectedIndex].textContent;
        setStatus(t("status.alpha-requant", {
          label,
          levels,
          n,
          d: n <= 1 ? 0 : d
        }));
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
      setStatus(t("status.depth-requant", { d: depthSelect.value, n, fd: fileDepth }));
    }
  });
  var DEFAULT_SEMI_SLOT_BASE_N2 = 8;
  function syncSemiDefault() {
    const n = Math.max(2, Math.min(65536, parseInt(jointMaxColorsInput.value, 10) || 16));
    jointSemiCountInput.max = String(Math.max(0, n - 1));
    if (!sourceHasSemiPixels()) {
      jointSemiCountInput.value = "0";
      jointSemiCountInput.dataset.auto = "1";
      return;
    }
    if (jointSemiCountInput.dataset.auto === "0") return;
    jointSemiCountInput.value = String(Math.min(
      n - 1,
      Math.max(0, Math.floor(Math.log2(n / DEFAULT_SEMI_SLOT_BASE_N2)))
    ));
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
        const label = control === jointMaxColorsInput ? t("status.joint-cap", { v: control.value }) : t("status.joint-reserve", { v: control.value });
        setStatus(t("status.joint-recolor", {
          label,
          n,
          levels,
          d: n <= 1 ? 0 : d
        }));
      }
    });
  }
  for (const control of [hasAlphaCheckbox, jointCheckbox]) {
    control.addEventListener("change", () => {
      if (!hasAlphaCheckbox.checked) jointCheckbox.checked = false;
      resetCustomPalettes();
      scheduleLivePreview();
      setStatus(hasAlphaCheckbox.checked && jointCheckbox.checked ? t("status.switch-joint") : t("status.switch-dual"));
    });
  }
  colorSchemeSelect.addEventListener("change", () => {
    jointColorSchemeSelect.value = colorSchemeSelect.value;
    scheduleLivePreview();
  });
  jointColorSchemeSelect.addEventListener("change", () => {
    colorSchemeSelect.value = jointColorSchemeSelect.value;
    scheduleLivePreview();
  });
  jointPaletteMethodSelect.addEventListener("change", () => {
    resetCustomPalettes();
    scheduleLivePreview();
    const { hasAlpha, joint } = currentFlags();
    if (hasAlpha && joint) {
      const label = jointPaletteMethodSelect.options[jointPaletteMethodSelect.selectedIndex].textContent;
      setStatus(t("status.joint-method", { label }));
    }
  });
  alphaSchemeSelect.addEventListener("change", scheduleLivePreview);
  rgbPaletteCanvas.addEventListener("click", (event) => openPaletteEditor(rgbPaletteCanvas, "color", event));
  alphaPaletteCanvas.addEventListener("click", (event) => openPaletteEditor(alphaPaletteCanvas, "alpha", event));
  jointPaletteCanvas.addEventListener("click", (event) => openPaletteEditor(jointPaletteCanvas, "joint", event));
  updateControlState();
  updateSizeBadge(null);
  setStatus(t("status.init"));
  window.addEventListener("vadg:languagechange", () => {
    updateSizeBadge(state.vadgBytes);
    if (state.quality !== null) {
      setQualityScore(state.quality, state.qualityTarget);
    } else {
      qualityScoreElement.textContent = t("quality.score");
    }
    const indexed = Number(modelSelect.value) === 0;
    for (const option of depthSelect.options) {
      const d = parseInt(option.value, 10);
      option.textContent = indexed ? t("bit.color", { d, n: 1 << d }) : t("bit.per-channel", { d, n: 1 << d });
    }
    for (const option of alphaDepthSelect.options) {
      const d = parseInt(option.value, 10);
      option.textContent = indexed ? t("bit.alpha", { d, n: 1 << d }) : t("bit.per-pixel", { d, n: 1 << d });
    }
    const depthLabel = document.getElementById("color-depth-label");
    if (depthLabel) depthLabel.textContent = indexed ? t("color-depth.indexed") : t("color-depth.direct");
    if (state.vadgBytes) {
      try {
        const image = decodeVadg(state.vadgBytes);
        describeVadg(image, `${state.sourceLabel.replace(/\.[^.]+$/, "")}.vadg`, state.vadgBytes);
      } catch {
      }
    }
    setStatus(t("status.init"));
  });
})();
