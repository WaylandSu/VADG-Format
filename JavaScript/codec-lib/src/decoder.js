// VADG v1.0 container decoder. Mirrors vadg-codec/src/vadg_codec.cpp.
import {
  ByteReader, VadgError, fail, crc32, ceilDiv, unpackRow, reverseFilters,
  scaleUp, halfToAlpha, floatBitsToAlpha,
} from './reader.js';
import { decodeStage, isKnownAlgorithm, ALGORITHM_NAMES } from './algorithms.js';

const SIGNATURE = [0xA5, 0x56, 0x41, 0x44, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const ID_RGB_PLT = 0x00;
const ID_RGB_LYR = 0x01;
const ID_ALF_PLT = 0x02;
const ID_ALF_LYR = 0x03;
const ID_IEND = 0x04;
const MAX_CHUNK = 0x7FFFFFFF;
const MAX_RAW_SIZE = 1 << 30;
const MAX_PIXELS = 1 << 30;

const COLOR_ENTRY_BYTES = { 0: 3, 1: 4, 2: 3, 3: 4, 4: 1, 5: 2, 6: 6, 7: 8 };
const ALPHA_ENTRY_BYTES = { 0: 2, 1: 1, 2: 2, 3: 4 };

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (input && typeof input.byteLength === 'number' && ArrayBuffer.isView(input))
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  fail('input must be an ArrayBuffer or Uint8Array');
}

function readColorEntry(r, format) {
  switch (format) {
    case 0: return [r.u8(), r.u8(), r.u8(), 255];
    case 1: return [r.u8(), r.u8(), r.u8(), r.u8()];
    case 2: { const b = r.u8(), g = r.u8(), red = r.u8(); return [red, g, b, 255]; }
    case 3: { const b = r.u8(), g = r.u8(), red = r.u8(), a = r.u8(); return [red, g, b, a]; }
    case 4: { const l = r.u8(); return [l, l, l, 255]; }
    case 5: { const l = r.u16() >>> 8; return [l, l, l, 255]; }
    case 6: return [r.u16() >>> 8, r.u16() >>> 8, r.u16() >>> 8, 255];
    case 7: return [r.u16() >>> 8, r.u16() >>> 8, r.u16() >>> 8, r.u16() >>> 8];
    default: fail('unsupported color_format');
  }
}

function readAlphaEntry(r, format) {
  switch (format) {
    case 0: return r.u16() >>> 8;
    case 1: return r.u8();
    case 2: return halfToAlpha(r.u16());
    case 3: return floatBitsToAlpha(r.u32());
    default: fail('unsupported alpha_format');
  }
}

function depthForPaletteCount(n, layerExists) {
  if (n <= 1) return layerExists ? 1 : 0;
  let d = 0;
  while (d < 16 && (1 << d) < n) ++d;
  return d;
}

function parseHeader(file) {
  if (file.length < 12) fail('file shorter than header');
  for (let i = 0; i < 9; ++i) if (file[i] !== SIGNATURE[i]) fail('bad signature');
  const headerSize = (file[11] << 8) | file[12];
  const h = {
    headerSize,
    versionMinor: file[10],
    compact: false,
    legacyHeader: false,
    colorDepth: file[13],
    alphaDepth: file[14],
    colorFormat: file[15],
    alphaFormat: file[16],
    flags: (file[18] << 8) | file[19],
    width: (file[20] * 0x1000000) + (file[21] << 16) + (file[22] << 8) + file[23],
    height: (file[24] * 0x1000000) + (file[25] << 16) + (file[26] << 8) + file[27],
  };
  if (headerSize === 36) {
    if (file.length < 36) fail('file shorter than 36-byte header');
    if (h.versionMinor > 1) fail('unsupported version_minor');
    h.compact = h.versionMinor >= 1;
    const storedCrc = (file[32] << 24) | (file[33] << 16) | (file[34] << 8) | file[35];
    if (crc32(file, 0, 32) !== (storedCrc >>> 0)) fail('header CRC mismatch');
    h.colorScheme = file[28];
    h.alphaScheme = file[29];
    h.colorModel = file[30];
    if (file[31] !== 0) fail('reserved header byte must be 0');
  } else if (headerSize >= 52) {
    h.legacyHeader = true;
    if (file.length < 52) fail('file shorter than 52-byte header');
    const storedCrc = (file[48] << 24) | (file[49] << 16) | (file[50] << 8) | file[51];
    if (crc32(file, 0, 48) !== (storedCrc >>> 0)) fail('header CRC mismatch');
    h.colorScheme = file[44];
    h.alphaScheme = file[45];
    h.colorModel = file[46];
    if (file[47] !== 0) fail('reserved header byte must be 0');
  } else {
    fail('unsupported header_size');
  }
  if (file.length < headerSize) fail('file shorter than header_size');
  if (file[9] !== 1) fail('unsupported version_major');
  if (file[17] !== 0) fail('interlace_method must be 0');
  if (h.width === 0 || h.height === 0 || h.width * h.height > MAX_PIXELS) fail('invalid image dimensions');
  if (h.flags & 0xFFC8) fail('reserved flag bits must be 0');
  if (h.colorModel > 1) fail('invalid color_model');
  h.jointPalette = (h.flags & 0x20) !== 0;
  if (h.jointPalette) {
    if (h.colorModel !== 0) fail('JOINT_PALETTE requires INDEXED');
    if (h.alphaDepth !== 0) fail('JOINT_PALETTE requires alpha_depth=0');
    if (![1, 3, 7].includes(h.colorFormat)) fail('JOINT_PALETTE requires an alpha-bearing color_format');
    if (h.alphaScheme !== 0) fail('JOINT_PALETTE requires alpha scheme S0');
    if (!(h.flags & 2)) fail('JOINT_PALETTE requires HAS_ALPHA');
  }

  if (h.colorModel === 0) {
    if (h.colorDepth > 16 || h.alphaDepth > 16) fail('INDEXED depth must be <= 16');
    if (!(h.colorFormat in COLOR_ENTRY_BYTES)) fail('unsupported color_format');
    if (h.alphaDepth && !(h.alphaFormat in ALPHA_ENTRY_BYTES)) fail('unsupported alpha_format');
  } else {
    if (h.colorDepth === 0 || h.colorDepth > 16 || h.alphaDepth > 16) fail('invalid NON_INDEXED depth');
    if (h.colorFormat || h.alphaFormat || (h.flags & 4))
      fail('NON_INDEXED header constraint violated');
  }

  const supported = (s) => s === 0x00 || s === 0x08 || s === 0xFF;
  if (!supported(h.colorScheme) || !supported(h.alphaScheme)) fail('unsupported scheme id');
  if (h.alphaDepth === 0 && h.alphaScheme !== 0) fail('alpha_depth=0 requires alpha scheme S0');
  if (h.colorModel === 0 && h.colorDepth === 0 && h.colorScheme !== 0)
    fail('color_depth=0 requires color scheme S0');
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
    if (length > MAX_CHUNK || !r.left(length)) fail('invalid or truncated chunk length');
    const data = r.bytesOf(length);
    const storedCrc = r.u32();
    pos = r.pos;

    const digest = new Uint8Array(length + 1);
    digest[0] = id;
    digest.set(data, 1);
    const crcOk = crc32(digest) === storedCrc;

    if (id <= 0x7F) {
      if (!crcOk) fail('critical chunk CRC mismatch');
      if (id > ID_IEND) fail('unknown critical chunk');
      if (ended) fail('data after IEND');
      if (id === ID_IEND) {
        if (length !== 0) fail('IEND must be empty');
        ended = true;
      } else {
        critical.push({ id, data });
      }
    } else {
      if (!crcOk) warnings.push('auxiliary chunk CRC mismatch');
      auxiliary.push({ id, data, crcOk });
    }
  }
  if (!ended) fail('missing IEND');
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
        if (!isKnownAlgorithm(algorithmId)) fail('LayerData: unknown algorithm id');
        stages.push({ algorithmId, params, compressedSize });
      }
    }
  } else {
    rawSize = r.u64();
    r.u16(); // legacy compression_ratio, informational only
    filter = r.u8();
    const stageCount = r.u8();
    for (let i = 0; i < stageCount; ++i) {
      const algorithmId = r.u8();
      const paramsLen = r.u16();
      const params = r.bytesOf(paramsLen);
      const compressedSize = r.u64();
      if (!isKnownAlgorithm(algorithmId)) fail('LayerData: unknown algorithm id');
      stages.push({ algorithmId, params, compressedSize });
    }
  }
  if (filter > 4) fail('LayerData: invalid filter_method');
  const finalBlob = data.subarray(r.pos);
  const expectedFinal = stages.length ? stages[stages.length - 1].compressedSize : rawSize;
  if (stages.length || !compact) {
    if (finalBlob.length !== expectedFinal) fail('LayerData: final_blob length mismatch');
  }
  if (rawSize > MAX_RAW_SIZE) fail('LayerData: raw_size exceeds implementation limit');
  return { rawSize, filter, stages, finalBlob };
}

function defaultStageParams(algorithmId) {
  if (algorithmId === 0x08) return new Uint8Array([1, 0, 0, 0]);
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
    case 0x00: return [];
    case 0x08:
      if (!indexed) fail('S8 is INDEXED only');
      if (depth === 0) fail('S8 requires depth > 0');
      return [0x08];
    case 0xFF: return null; // CUSTOM: follow the file's stage descriptors
    default: fail('unsupported scheme id');
  }
}

function decodeLayerPipeline(layer, scheme, compact, ctx, warnings) {
  if (compact && scheme !== 0xFF) {
    layer.stages = deriveStages(scheme, ctx.colorModel, ctx.depth, layer.finalBlob.length) || [];
  } else if (!compact && scheme !== 0xFF) {
    const expected = expandScheme(scheme, ctx.colorModel, ctx.depth);
    const actual = layer.stages.map((s) => s.algorithmId);
    if (expected && (expected.length !== actual.length || expected.some((v, i) => v !== actual[i])))
      warnings.push('official scheme stage list differs from file stages');
  }
  if (scheme === 0x08 && layer.filter !== 0) fail('S8 requires filter_method=0');
  if (layer.rawSize === 0 && layer.stages.length === 0) return new Uint8Array(0);

  let current = layer.finalBlob;
  for (let i = layer.stages.length; i-- > 0;) {
    const stage = layer.stages[i];
    const expectedLen = i === 0 ? layer.rawSize : layer.stages[i - 1].compressedSize;
    try {
      current = decodeStage(stage.algorithmId, current, stage.params, ctx, expectedLen);
    } catch (error) {
      if (error instanceof VadgError) fail(`stage ${ALGORITHM_NAMES[stage.algorithmId] || 'UNKNOWN'}: ${error.message}`);
      throw error;
    }
  }
  if (current.length !== layer.rawSize) fail('layer output size mismatch');
  return reverseFilters(current, ctx.rowBytes, ctx.height, layer.filter);
}

function concatenateLayers(critical) {
  let lastId = 0xFF;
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
      if ((seenLayers & bit) && lastId !== chunk.id) fail('layer segments are not consecutive');
      seenLayers |= bit;
      target = chunk.id === ID_RGB_LYR ? 'color' : 'alpha';
    }
    if (target === 'color') colorBytes = append(colorBytes, chunk.data);
    if (target === 'alpha') alphaBytes = append(alphaBytes, chunk.data);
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
      if (!b || chunk.data.length % b !== 0) fail('RGB_PLT length not a multiple of entry size');
      colorCount = chunk.data.length / b;
      if (colorCount < 1 || colorCount > (1 << h.colorDepth) ||
          depthForPaletteCount(colorCount, false) !== h.colorDepth)
        fail('RGB_PLT count/depth mismatch');
      const r = new ByteReader(chunk.data);
      colorPalette = [];
      for (let i = 0; i < colorCount; ++i) colorPalette.push(readColorEntry(r, h.colorFormat));
    } else if (chunk.id === ID_ALF_PLT) {
      const b = ALPHA_ENTRY_BYTES[h.alphaFormat];
      if (!b || chunk.data.length % b !== 0) fail('ALF_PLT length not a multiple of entry size');
      alphaCount = chunk.data.length / b;
      if (alphaCount < 1 || alphaCount > (1 << h.alphaDepth) ||
          depthForPaletteCount(alphaCount, true) !== h.alphaDepth)
        fail('ALF_PLT count/depth mismatch');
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

export function decodeVadgCore(input) {
  const file = toBytes(input);
  const h = parseHeader(file);
  const warnings = [];
  const { critical } = readChunks(file, h.headerSize, warnings);
  if (!sameIds(critical.map((c) => c.id), expectedCriticalChunks(h)))
    fail('critical chunk set/order mismatch');

  const { colorBytes, alphaBytes } = concatenateLayers(critical);
  const { colorPalette, alphaPalette } = readPalettes(critical, h);

  let colorLayer = null;
  let alphaLayer = null;
  if (colorBytes.length) colorLayer = parseLayer(colorBytes, h.compact, h.colorScheme === 0xFF);
  if (h.alphaDepth && alphaBytes.length) alphaLayer = parseLayer(alphaBytes, h.compact, h.alphaScheme === 0xFF);

  const indexed = h.colorModel === 0;
  const colorRowBytes = indexed
    ? ceilDiv(h.width * h.colorDepth, 8)
    : ceilDiv(h.width * 3 * h.colorDepth, 8);
  const alphaRowBytes = ceilDiv(h.width * h.alphaDepth, 8);

  if (!(indexed && h.colorDepth === 0) && !colorLayer) fail('missing RGB_LYR data');
  if (h.alphaDepth && !alphaLayer) fail('missing ALF_LYR data');

  const baseCtx = {
    width: h.width, height: h.height, colorModel: h.colorModel,
    colorFormat: h.colorFormat, alphaFormat: h.alphaFormat, jointPalette: h.jointPalette,
  };
  let colorData = new Uint8Array(0);
  let alphaData = new Uint8Array(0);
  if (!(indexed && h.colorDepth === 0)) {
    colorData = decodeLayerPipeline(colorLayer, h.colorScheme, h.compact,
      { ...baseCtx, layer: 0, depth: h.colorDepth, rowBytes: colorRowBytes }, warnings);
  }
  if (h.alphaDepth) {
    alphaData = decodeLayerPipeline(alphaLayer, h.alphaScheme, h.compact,
      { ...baseCtx, layer: 1, depth: h.alphaDepth, rowBytes: alphaRowBytes }, warnings);
  }

  const pixels = h.width * h.height;
  const rgba = new Uint8ClampedArray(pixels * 4);
  const colorVals = new Uint16Array(h.width * (indexed ? 1 : 3));
  const alphaVals = new Uint16Array(h.width);
  // Keep the decoded indices so callers can recolor a palette without
  // re-quantizing the image (designer palette editing).
  const colorIndices = indexed ? new Uint16Array(pixels) : null;
  const alphaIndices = h.alphaDepth ? new Uint16Array(pixels) : null;
  const colorMax = h.colorDepth ? (1 << h.colorDepth) - 1 : 0;
  const alphaMax = h.alphaDepth ? (1 << h.alphaDepth) - 1 : 0;
  const premultiplied = indexed && ((h.flags & 4) !== 0);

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
          if (c > colorMax) fail('color index bit range');
        }
        colorIndices[pixel] = c;
        if (!colorPalette || c >= colorPalette.length) fail('color index out of range');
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
        if (red > colorMax || green > colorMax || blue > colorMax) fail('DIRECT sample out of range');
        rgba[dst] = scaleUp(red, h.colorDepth);
        rgba[dst + 1] = scaleUp(green, h.colorDepth);
        rgba[dst + 2] = scaleUp(blue, h.colorDepth);
      }
      if (h.alphaDepth) {
        const a = alphaVals[x];
        if (a > alphaMax) fail('alpha index/sample bit range');
        alphaIndices[pixel] = a;
        if (indexed) {
          if (!alphaPalette || a >= alphaPalette.length) fail('alpha index out of range');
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
    colorLossy: (h.flags & 0x10) !== 0,
    colorIndices,
    alphaIndices,
    colorPalette,
    alphaPalette,
    warnings,
  };
}
