// VADG v1.0 encoder. Pure JavaScript, no external dependencies.
// Produces files that the bundled decoder and the C++ reference decoder can read.
import { crc32, packRow, unpackRow, ceilDiv, fail } from './reader.js';

const SIGNATURE = [0xA5, 0x56, 0x41, 0x44, 0x47, 0x0D, 0x0A, 0x1A, 0x0A];
const ID_RGB_PLT = 0x00;
const ID_RGB_LYR = 0x01;
const ID_ALF_PLT = 0x02;
const ID_ALF_LYR = 0x03;
const ID_IEND = 0x04;

/* flags.bit5: the single RGB_PLT carries per-entry alpha; no alpha layer. */
export const FLAG_JOINT_PALETTE = 0x20;
const CF_RGBA8 = 1;

export const SCHEMES = Object.freeze({
  NONE: 0x00,
  ALPHA_PLANE_CTX: 0x08,
});

// Adobe-style palette selection methods, aligned with the C++ viewers.
export const PALETTE_METHODS = Object.freeze({
  ADAPTIVE: 0,    // median cut
  SELECTIVE: 1,   // frequency first (most used colors)
  PERCEPTUAL: 2,  // perceptual-weighted median cut (0.30/0.59/0.11)
  DITHER: 3,      // adaptive palette + Floyd-Steinberg dithering
});

/* Joint table adds its own dedicated "current algorithm" choice. The four
 * standard values share PALETTE_METHODS so both palette dropdowns can use
 * one numbering, while 4 selects the joint-specific three-way budget +
 * alpha-histogram + dedup medoid pipeline. */
export const JOINT_PALETTE_METHODS = Object.freeze({
  CUSTOM: 4,
  ADAPTIVE: PALETTE_METHODS.ADAPTIVE,
  SELECTIVE: PALETTE_METHODS.SELECTIVE,
  PERCEPTUAL: PALETTE_METHODS.PERCEPTUAL,
  DITHER: PALETTE_METHODS.DITHER,
});

// Default joint semi budget: one extra slot per doubling of N starting at 8.
// f(N) = max(0, floor(log2(N / BASE_N))). Change BASE_N to shift the whole
// curve by a doubling step (4 advances it, 16 delays it); no fractional
// coefficient to tune.
const DEFAULT_SEMI_SLOT_BASE_N = 8;

export function scaleDown(value, depth) {
  const max = (1 << depth) - 1;
  return Math.floor((value * max + 127) / 255);
}

export function scaleUp(value, depth) {
  const max = (1 << depth) - 1;
  return Math.floor((value * 255 + Math.floor(max / 2)) / max);
}

class ByteWriter {
  constructor() { this.bytes = []; }
  u8(v) { this.bytes.push(v & 0xFF); }
  u16(v) { this.u8(v >>> 8); this.u8(v); }
  u32(v) { this.u8(v >>> 24); this.u8(v >>> 16); this.u8(v >>> 8); this.u8(v); }
  u64(v) {
    if (!Number.isSafeInteger(v) || v < 0) fail('u64 out of range');
    this.u32(Math.floor(v / 0x100000000));
    this.u32(v % 0x100000000);
  }
  raw(bytes) { for (let i = 0; i < bytes.length; ++i) this.bytes.push(bytes[i]); }
  result() { return Uint8Array.from(this.bytes); }
}

class BinaryModel {
  constructor() { this.n0 = 1; this.n1 = 1; }
  prob0() {
    const p = Math.floor((this.n0 * 65536) / (this.n0 + this.n1));
    return Math.max(1, Math.min(65535, p));
  }
  update(bit) {
    if (bit) ++this.n1; else ++this.n0;
    if (this.n0 + this.n1 > 65536) {
      this.n0 = ((this.n0 >>> 1) | 1) >>> 0;
      this.n1 = ((this.n1 >>> 1) | 1) >>> 0;
    }
  }
}

class BitWriter {
  constructor() { this.out = []; this.bitCount = 0; }
  put(bit) {
    if ((this.bitCount & 7) === 0) this.out.push(0);
    this.out[this.out.length - 1] |= (bit & 1) << (7 - (this.bitCount & 7));
    ++this.bitCount;
  }
  bits(value, count) {
    for (let i = count - 1; i >= 0; --i) this.put((value >>> i) & 1);
  }
}

class RangeEncoder {
  constructor() {
    this.out = [];
    this.low = 0;
    this.high = 0xFFFFFFFF;
    this.pending = 0;
    this.bitCount = 0;
  }
  putRawBit(bit) {
    if ((this.bitCount & 7) === 0) this.out.push(0);
    this.out[this.out.length - 1] |= (bit & 1) << (7 - (this.bitCount & 7));
    ++this.bitCount;
  }
  emitBit(bit) {
    this.putRawBit(bit);
    while (this.pending) { this.putRawBit(bit ^ 1); --this.pending; }
  }
  encode(model, bit) {
    const range = this.high - this.low + 1;
    const split = Math.floor((range * model.prob0()) / 65536);
    if (bit === 0) this.high = (this.low + split - 1) >>> 0;
    else this.low = (this.low + split) >>> 0;
    for (;;) {
      if (this.high < 0x80000000) this.emitBit(0);
      else if (this.low >= 0x80000000) {
        this.emitBit(1);
        this.low = (this.low - 0x80000000) >>> 0;
        this.high = (this.high - 0x80000000) >>> 0;
      } else if (this.low >= 0x40000000 && this.high < 0xC0000000) {
        ++this.pending;
        this.low = (this.low - 0x40000000) >>> 0;
        this.high = (this.high - 0x40000000) >>> 0;
      } else break;
      this.low = (this.low << 1) >>> 0;
      this.high = ((this.high << 1) | 1) >>> 0;
    }
    model.update(bit);
  }
  finish() {
    this.emitBit(this.low < 0x40000000 ? 0 : 1);
    this.emitBit(1);
    for (let i = 0; i < 64; ++i) this.putRawBit(0);
    while (this.out.length < 4) this.out.push(0);
    return Uint8Array.from(this.out);
  }
}

function makeModels(n) {
  return Array.from({ length: n }, () => new BinaryModel());
}

function contextId(radius, plane, higher2, leftBit, topBit, dl, dr) {
  if (radius === 0) return plane * 32 + higher2 * 4 + (leftBit | (topBit << 1));
  return plane * 32 + higher2 * 4 + (leftBit | (topBit << 1) | (dl << 2) | (dr << 3));
}

function encodeAlphaPlane(input, ctx, radius = 1) {
  const { width, height, depth } = ctx;
  const rows = new Uint16Array(width * height);
  const rowBytes = ceilDiv(width * depth, 8);
  for (let y = 0; y < height; ++y)
    unpackRow(input.subarray(y * rowBytes, (y + 1) * rowBytes), width, depth, rows.subarray(y * width, (y + 1) * width));

  const enc = new RangeEncoder();
  const models = makeModels(depth * 32);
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
        enc.encode(models[contextId(radius, plane, higher2, leftBit, topBit, dl, dr)], (v >>> shift) & 1);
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
      const upperLeft = (prev >= 0 && x) ? raw[prev + x - 1] : 0;
      let pred = 0;
      if (method === 1) pred = left;
      else if (method === 2) pred = above;
      else if (method === 3) pred = (left + above) >> 1;
      else if (method === 4) {
        const p = left + above - upperLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - above), pc = Math.abs(p - upperLeft);
        pred = (pa <= pb && pa <= pc) ? left : (pb <= pc ? above : upperLeft);
      }
      out[base + x] = (raw[base + x] - pred) & 0xFF;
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
    pushStage(0x08, [1, 0, 0, 0], encodeAlphaPlane(blob, ctx));
  } else if (scheme !== SCHEMES.NONE) {
    fail(`unsupported scheme 0x${scheme.toString(16)}`);
  }
  // v1.1 compact LayerData: u32 raw_size + filter_method + final_blob.
  // Official schemes derive their stages from the header, so no Stage
  // descriptors or compression_ratio are written.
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

// Collect distinct RGB samples with frequency counts (sampled for large images).
function collectSamples(rgba, width, height) {
  const pixels = width * height;
  const step = Math.max(1, Math.floor(pixels / 200000));
  const counts = new Map();
  const entries = [];
  for (let i = 0; i < pixels; i += step) {
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    const key = (r << 16) | (g << 8) | b;
    let e = counts.get(key);
    if (!e) {
      e = { key, r: 0, g: 0, b: 0, count: 0 };
      counts.set(key, e);
      entries.push(e);
    }
    e.r += r; e.g += g; e.b += b; ++e.count;
  }
  return entries;
}

function fillRemainder(out, n) {
  if (!out.length) return out;
  const base = out.slice();
  while (out.length < n) out.push(base[out.length % base.length]);
  return out;
}

// Interleave RGB bytes into a 24-bit Morton (Z-order) key so that colors
// close in RGB space get close palette indices, which measurably improves
// compression of the arithmetic-coded index stream.
function spreadBits(v) {
  v = (v | (v << 16)) & 0x030000FF;
  v = (v | (v << 8)) & 0x0300F00F;
  v = (v | (v << 4)) & 0x030C30C3;
  v = (v | (v << 2)) & 0x09249249;
  return v;
}

function paletteLocalityKey(key) {
  return (spreadBits((key >>> 16) & 0xFF) << 0)
    | (spreadBits((key >>> 8) & 0xFF) << 1)
    | (spreadBits(key & 0xFF) << 2);
}

/** Return palette keys ordered so neighboring entries are neighboring colors. */
export function sortPaletteByLocality(keys) {
  return keys
    .map((key) => ({ key, order: paletteLocalityKey(key) }))
    .sort((a, b) => a.order - b.order)
    .map((entry) => entry.key);
}

/** Same locality ordering for joint RGBA entries, alpha breaking RGB ties. */
export function sortJointPaletteByLocality(entries) {
  return entries
    .map((e) => ({
      e,
      order: paletteLocalityKey((e[0] << 16) | (e[1] << 8) | e[2]),
      alpha: e[3],
    }))
    .sort((a, b) => a.order - b.order || a.alpha - b.alpha)
    .map((x) => x.e);
}

// Median cut with optional perceptual weighting and frequency-weighted splitting.
function medianCutKeys(entries, maxColors, perceptual) {
  if (!entries.length) return [0];
  const target = Math.min(maxColors, 4096);
  const wr = perceptual ? 0.30 : 1, wg = perceptual ? 0.59 : 1, wb = perceptual ? 0.11 : 1;
  const makeBox = (ids) => {
    const box = { ids, weight: 0, rmin: 255, rmax: 0, gmin: 255, gmax: 0, bmin: 255, bmax: 0 };
    for (const id of ids) {
      const e = entries[id];
      box.weight += e.count;
      const r = e.r / e.count, g = e.g / e.count, b = e.b / e.count;
      if (r < box.rmin) box.rmin = r; if (r > box.rmax) box.rmax = r;
      if (g < box.gmin) box.gmin = g; if (g > box.gmax) box.gmax = g;
      if (b < box.bmin) box.bmin = b; if (b > box.bmax) box.bmax = b;
    }
    return box;
  };
  let boxes = [makeBox(entries.map((_, i) => i))];
  while (boxes.length < target) {
    let best = -1, bestScore = -1;
    for (let i = 0; i < boxes.length; ++i) {
      const box = boxes[i];
      if (box.ids.length < 2) continue;
      const score = Math.max((box.rmax - box.rmin) * wr, (box.gmax - box.gmin) * wg, (box.bmax - box.bmin) * wb) * box.weight;
      if (score > bestScore) { bestScore = score; best = i; }
    }
    if (best < 0) break;
    const box = boxes[best];
    const rr = (box.rmax - box.rmin) * wr, gg = (box.gmax - box.gmin) * wg, bb = (box.bmax - box.bmin) * wb;
    const channel = rr >= gg && rr >= bb ? 'r' : (gg >= bb ? 'g' : 'b');
    box.ids.sort((a, b) => (entries[a][channel] / entries[a].count) - (entries[b][channel] / entries[b].count));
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
    for (const id of box.ids) { r += entries[id].r; g += entries[id].g; b += entries[id].b; }
    return ((Math.round(r / box.weight) << 16) | (Math.round(g / box.weight) << 8) | Math.round(b / box.weight)) & 0xFFFFFF;
  });
  return keys;
}

/*
 * Median cut for joint RGBA medoids: same weighted box split as the RGB-only
 * helper, with alpha as a fourth weighted axis and a medoid (an existing
 * combo) emitted per box instead of an averaged colour. Used by the standard
 * ADAPTIVE / PERCEPTUAL / DITHER joint palette methods; the three-way alpha
 * budget is enforced by the caller, not here.
 */
function medianCutJointCombos(entries, maxColors, perceptual) {
  if (!entries.length) return [];
  const target = Math.min(maxColors, entries.length);
  const wr = perceptual ? 0.30 : 1, wg = perceptual ? 0.59 : 1, wb = perceptual ? 0.11 : 1;
  const wa = 3; // matches the nearest-entry RGB² + 3·alpha² metric
  const rOf = (e) => (e.key >>> 16) & 0xFF;
  const gOf = (e) => (e.key >>> 8) & 0xFF;
  const bOf = (e) => e.key & 0xFF;
  const makeBox = (ids) => {
    const box = { ids, weight: 0, rmin: 255, rmax: 0, gmin: 255, gmax: 0, bmin: 255, bmax: 0, amin: 255, amax: 0 };
    for (const id of ids) {
      const e = entries[id];
      box.weight += e.count;
      const r = rOf(e), g = gOf(e), b = bOf(e), a = e.a;
      if (r < box.rmin) box.rmin = r; if (r > box.rmax) box.rmax = r;
      if (g < box.gmin) box.gmin = g; if (g > box.gmax) box.gmax = g;
      if (b < box.bmin) box.bmin = b; if (b > box.bmax) box.bmax = b;
      if (a < box.amin) box.amin = a; if (a > box.amax) box.amax = a;
    }
    return box;
  };
  let boxes = [makeBox(entries.map((_, i) => i))];
  while (boxes.length < target) {
    let best = -1, bestScore = -1;
    for (let i = 0; i < boxes.length; ++i) {
      const box = boxes[i];
      if (box.ids.length < 2) continue;
      const score = Math.max(
        (box.rmax - box.rmin) * wr,
        (box.gmax - box.gmin) * wg,
        (box.bmax - box.bmin) * wb,
        (box.amax - box.amin) * wa,
      ) * box.weight;
      if (score > bestScore) { bestScore = score; best = i; }
    }
    if (best < 0) break;
    const box = boxes[best];
    const ranges = [
      (box.rmax - box.rmin) * wr,
      (box.gmax - box.gmin) * wg,
      (box.bmax - box.bmin) * wb,
      (box.amax - box.amin) * wa,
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
      r += rOf(e) * e.count; g += gOf(e) * e.count;
      b += bOf(e) * e.count; a += e.a * e.count;
    }
    const w = box.weight || 1;
    const centerKey = ((Math.round(r / w) << 16) | (Math.round(g / w) << 8) | Math.round(b / w)) & 0xFFFFFF;
    const centerA = Math.round(a / w);
    let best = entries[box.ids[0]], bestDist = Infinity;
    for (const id of box.ids) {
      const e = entries[id];
      const d = perceptualRgbDist2(e.key, centerKey) + wa * (e.a - centerA) * (e.a - centerA);
      if (d < bestDist) { bestDist = d; best = e; }
    }
    return best;
  });
}

/* Collect palette keys without padding to a power-of-two count. */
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

/* Drop unused slots and remap indices so palette count is the actual size. */
function clampByte(value) {
  return Math.max(0, Math.min(255, Math.round(Number(value) || 0)));
}

/**
 * Derive the sparse joint RGBA palette from independently quantized layers.
 * `colorPalette` is an array of [r,g,b] triples, `alphaPalette` an array of
 * 0..255 levels; the two index arrays are per-pixel indices into them.
 * Returns RGBA entries and per-pixel joint indices. No second quantization.
 */
function combineToJointPalette(colorPalette, colorIndices, alphaPalette, alphaIndices) {
  const pixels = colorIndices.length;
  const combos = new Map();
  for (let i = 0; i < pixels; ++i) {
    const key = (colorIndices[i] << 8) | alphaIndices[i];
    combos.set(key, (combos.get(key) || 0) + 1);
  }
  const rgbKeyOf = (c) => {
    const entry = colorPalette[c];
    return (entry[0] << 16) | (entry[1] << 8) | entry[2];
  };
  const ordered = Array.from(combos.keys())
    .map((key) => ({ key, c: key >>> 8, a: key & 0xFF }))
    .sort((x, y) => paletteLocalityKey(rgbKeyOf(x.c)) - paletteLocalityKey(rgbKeyOf(y.c)) || x.a - y.a);
  const palette = ordered.map((e) => [rgbKeyOf(e.c) >>> 16 & 0xFF, rgbKeyOf(e.c) >>> 8 & 0xFF, rgbKeyOf(e.c) & 0xFF, alphaPalette[e.a]]);
  const indexMap = new Map(ordered.map((e, i) => [e.key, i]));
  const indices = new Uint16Array(pixels);
  for (let i = 0; i < pixels; ++i) indices[i] = indexMap.get((colorIndices[i] << 8) | alphaIndices[i]);
  return { palette, indices };
}

/**
 * Preview/build a joint RGBA palette from raw pixels, using the same independent
 * RGB and alpha quantization as the encoder. Exported for viewer palette UI;
 * editing the returned entries and passing them back as `jointColorPalette`
 * together with `jointIndices` preserves exact slot values.
 */
export function buildJointPalette(rgba, width, height, options = {}) {
  const colorDepth = options.colorDepth === undefined ? 8 : options.colorDepth;
  const alphaDepth = options.alphaDepth === undefined ? 8 : options.alphaDepth;
  const colorMethod = options.colorPaletteMethod === undefined ? PALETTE_METHODS.ADAPTIVE : options.colorPaletteMethod;
  const alphaMethod = options.alphaPaletteMethod === undefined ? PALETTE_METHODS.ADAPTIVE : options.alphaPaletteMethod;
  const cpal = extractColorPalette(rgba, width, height, colorDepth, colorMethod);
  const cidx = quantizeToPalette(rgba, width, height, cpal, colorMethod);
  const apal = extractAlphaPalette(rgba, width, height, alphaDepth, alphaMethod);
  const aidx = quantizeAlphaToPalette(rgba, width, height, apal);
  const colorCompact = compactPaletteByUsage(cpal, cidx)
    .map((key) => [(key >>> 16) & 0xFF, (key >>> 8) & 0xFF, key & 0xFF]);
  const alphaCompact = compactPaletteByUsage(apal, aidx);
  const combined = combineToJointPalette(colorCompact, cidx, alphaCompact, aidx);
  return { entries: combined.palette, indices: combined.indices };
}

/**
 * Pick `k` representative alpha values from a weight-ranked histogram of the
 * ACTUAL alpha values in the image (1-D weighted k-means++ + Lloyd).
 *
 * The previous version used equidistant bins (e.g. 9/58/107/157/206). On a
 * single-colour icon the edge pixels usually live around 12..80, so most
 * bins never matched a real pixel and their palette slots were wasted.
 * Here every centre is placed where real pixels are, which is what preserves
 * anti-aliased edges when the palette is capped at N entries.
 */
function pickAlphaCenters(entries, k, transparentMax) {
  if (!entries.length || k <= 0) return [];
  if (entries.length <= k) return entries.map(([a]) => a);
  const total = entries.reduce((s, [, c]) => s + c, 0) || 1;
  // Seed with the weighted median so the first centre is never an outlier.
  let acc = 0, first = entries[0][0];
  for (const [a, c] of entries) { acc += c; if (acc >= total / 2) { first = a; break; } }
  const centers = [first];
  while (centers.length < k) {
    let best = -1, bestScore = 0;
    for (const [a, c] of entries) {
      let minDist = Infinity;
      for (const center of centers) { const d = Math.abs(a - center); if (d < minDist) minDist = d; }
      // Frequency AND separation: a frequent alpha already covered by a
      // centre scores 0, so the next centre lands on a different edge level.
      const score = c * minDist * minDist;
      if (score > bestScore) { bestScore = score; best = a; }
    }
    if (best < 0) break;
    centers.push(best);
  }
  // Lloyd refinement: move each centre to the frequency-weighted mean of the
  // samples it owns, clamped to the semi-transparent range.
  for (let iter = 0; iter < 4; ++iter) {
    const sums = centers.map(() => ({ s: 0, w: 0 }));
    for (const [a, c] of entries) {
      let bi = 0, bd = Infinity;
      for (let j = 0; j < centers.length; ++j) {
        const d = Math.abs(a - centers[j]);
        if (d < bd) { bd = d; bi = j; }
      }
      sums[bi].s += a * c; sums[bi].w += c;
    }
    for (let j = 0; j < centers.length; ++j) {
      if (sums[j].w) centers[j] = Math.max(transparentMax + 1, Math.min(254, Math.round(sums[j].s / sums[j].w)));
    }
  }
  // Lloyd can collapse two centres onto the same value; backfill with the
  // most significant unused alpha so no slot is lost.
  const out = Array.from(new Set(centers));
  while (out.length < k) {
    let best = -1, bestScore = 0;
    for (const [a, c] of entries) {
      if (out.includes(a)) continue;
      let minDist = Infinity;
      for (const center of out) { const d = Math.abs(a - center); if (d < minDist) minDist = d; }
      const score = c * minDist;
      if (score > bestScore) { bestScore = score; best = a; }
    }
    if (best < 0) break;
    out.push(best);
  }
  return out.slice(0, k).sort((a, b) => a - b);
}

/** Perceptual squared RGB distance (Rec.601 luma weights) on 0..255 channels. */
function perceptualRgbDist2(a, b) {
  const dr = ((a >>> 16) & 0xFF) - ((b >>> 16) & 0xFF);
  const dg = ((a >>> 8) & 0xFF) - ((b >>> 8) & 0xFF);
  const db = (a & 0xFF) - (b & 0xFF);
  return 0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db;
}

/**
 * Merge visually indistinguishable colours into their most frequent member.
 * The representative is an EXISTING colour (medoid), never a fabricated
 * average, because UI icons need exact brand colours. Sorting by frequency
 * first makes the dominant block an anchor, so near-duplicates collapse into
 * it instead of consuming their own palette slots. When `assign` is given it
 * receives inputKey -> medoidKey, so callers can group other RGBA combos by
 * the same perceptual colour without re-running the merge.
 */
function mergeSimilarColors(colorCounts, epsSq, assign) {
  const entries = Array.from(colorCounts, ([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || a.key - b.key);
  const reps = [];
  for (const e of entries) {
    let hit = -1, best = epsSq;
    for (let i = 0; i < reps.length; ++i) {
      const d = perceptualRgbDist2(e.key, reps[i].key);
      if (d < best) { best = d; hit = i; }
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

/** Squared distance in the joint perceptual RGBA space (or RGB-only). */
function jointSpaceDist2(c, center, alphaWeight, rgbOnly) {
  return perceptualRgbDist2(c.key, center.key)
    + (rgbOnly ? 0 : alphaWeight * (c.a - center.a) * (c.a - center.a));
}

/**
 * Select up to `k` RGBA medoids with k-means++ seeding on perceptual joint
 * distance. Score = count^power × minDist²: a dominant block still wins the
 * first slot, but a rare faraway edge can beat a second near-duplicate of
 * that block, which pure frequency ranking could never do.
 *
 * When `groupOf` is supplied, selection runs in up to three dedup levels:
 *  1. one slot per perceptual RGB group (a dominant dark colour cannot take
 *     six slots merely by having six alpha levels);
 *  2. one slot per distinct RGB inside those groups, scored by RGB distance
 *     only so a low-count near-black at alpha 24 cannot beat a large green
 *     merely through its alpha gap;
 *  3. only then, ordinary scoring may spend spare slots on extra alpha levels
 *     of colours already represented — which is exactly what a monochrome
 *     icon needs, since it has only one group and one RGB.
 */
function pickJointMedoids(combos, k, alphaWeight, frequencyPower, groupOf) {
  if (!combos.length) return [];
  if (combos.length <= k) return combos.slice();
  const centers = [combos[0]]; // input is frequency-ranked
  const totalKeys = new Set(combos.map((c) => c.key)).size;
  const totalGroups = groupOf ? new Set(combos.map(groupOf)).size : 0;
  const usedKeys = new Set([combos[0].key]);
  const usedGroups = groupOf ? new Set([groupOf(combos[0])]) : null;
  // 1 = distinct perceptual group, 2 = distinct exact colour, 3 = any combo.
  let phase = groupOf ? (totalGroups > 1 ? 1 : totalKeys > 1 ? 2 : 3) : 3;
  // Phase 2 rewards new RGB colours only: counting alpha distance there would
  // let a tiny near-black pixel at alpha 24 beat a large distinct green just
  // because its alpha is far from the already selected opaque black.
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
      if (score > bestScore) { bestScore = score; best = i; }
    }
    if (best < 0) break;
    const chosen = combos[best];
    centers.push(chosen);
    minDist[best] = 0;
    if (phase <= 2) usedKeys.add(chosen.key);
    if (phase === 1) usedGroups.add(groupOf(chosen));
    // Advance while the current level is exhausted, restoring true distances.
    let advanced = false;
    while (phase <= 2) {
      if (phase === 1 && usedGroups.size < totalGroups) break;
      if (phase === 2 && usedKeys.size < totalKeys) break;
      ++phase;
      advanced = true;
    }
    if (advanced) refresh();
    // Suppress ALL colours/groups already used at this level. After a phase
    // change refresh() restores true distances, so suppressing only `chosen`
    // would let a previously picked colour (e.g. black) win another slot.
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

/** Squared joint RGBA distance used to rank exactly-representable combos. */
function jointComboError(e, entries) {
  let best = Infinity;
  for (const en of entries) {
    if (en[3] === 0) continue; // transparent cannot represent a visible edge
    const dr = e.r - en[0], dg = e.g - en[1], db = e.b - en[2], da = e.a - en[3];
    const d = dr * dr + dg * dg + db * db + 3 * da * da;
    if (d < best) best = d;
  }
  return best;
}

/*
 * Map original pixels to the final joint entries. Standard DITHER uses
 * Floyd–Steinberg error diffusion on all four channels; every other method
 * uses the cached nearest-entry lookup. The transparent entry stays legal
 * only for near-transparent source pixels so diffusion cannot create halos.
 */
function mapJointPixels(rgba, width, height, entries, transparentMax, alphaWeight, dither) {
  const pixels = width * height;
  const indices = new Uint16Array(pixels);
  // Exact k-d trees: one with every entry, one without the transparent slot
  // for visible pixels (the same filter the linear scan applies). Ties keep
  // the lowest entry index, so encoded bytes stay identical.
  const weights = [1, 1, 1, alphaWeight];
  const allPoints = entries.length > 32
    ? entries.map((e, i) => [e[0], e[1], e[2], e[3], i]) : null;
  const allTree = allPoints && buildKdTree(allPoints, weights);
  const visibleTree = allPoints && buildKdTree(
    allPoints.filter((p) => p[3] !== 0), weights);
  const nearest = (r, g, b, a) => {
    if (allTree) {
      const tree = a > transparentMax && visibleTree ? visibleTree : allTree;
      const state = { index: 0, distance: Infinity };
      nearestByKdTree(tree, [r, g, b, a], weights, state);
      return state.index;
    }
    let best = 0, bestDist = Infinity;
    for (let j = 0; j < entries.length; ++j) {
      const e = entries[j];
      if (e[3] === 0 && a > transparentMax) continue;
      const dr = r - e[0], dg = g - e[1], db = b - e[2], da = a - e[3];
      const dist = dr * dr + dg * dg + db * db + alphaWeight * da * da;
      if (dist < bestDist) { bestDist = dist; best = j; }
    }
    return best;
  };
  const clampChannel = (v) => v < 0 ? 0 : v > 255 ? 255 : v;
  let maxError = 0;
  if (!dither) {
    const cache = new Map();
    for (let i = 0; i < pixels; ++i) {
      const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2], a = rgba[i * 4 + 3];
      const ckey = (r << 24) | (g << 16) | (b << 8) | a;
      let best = cache.get(ckey);
      if (best === undefined) { best = nearest(r, g, b, a); cache.set(ckey, best); }
      indices[i] = best;
      const e = entries[best];
      const err = Math.max(
        Math.abs(r - e[0]), Math.abs(g - e[1]), Math.abs(b - e[2]), Math.abs(a - e[3]),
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
        Math.abs(r0 - e[0]), Math.abs(g0 - e[1]), Math.abs(b0 - e[2]), Math.abs(a0 - e[3]),
      );
      if (err > maxError) maxError = err;
      const dr = r - e[0], dg = g - e[1], db = b - e[2], da = a - e[3];
      if (x + 1 < width) {
        const right = base + 4;
        error[right] += dr * 7 / 16; error[right + 1] += dg * 7 / 16;
        error[right + 2] += db * 7 / 16; error[right + 3] += da * 7 / 16;
      }
      if (y + 1 < height) {
        const below = base + width * 4;
        if (x > 0) {
          const left = below - 4;
          error[left] += dr * 3 / 16; error[left + 1] += dg * 3 / 16;
          error[left + 2] += db * 3 / 16; error[left + 3] += da * 3 / 16;
        }
        error[below] += dr * 5 / 16; error[below + 1] += dg * 5 / 16;
        error[below + 2] += db * 5 / 16; error[below + 3] += da * 5 / 16;
        if (x + 1 < width) {
          const right = below + 4;
          error[right] += dr / 16; error[right + 1] += dg / 16;
          error[right + 2] += db / 16; error[right + 3] += da / 16;
        }
      }
    }
  }
  return { indices, maxError };
}

/**
 * Build a joint RGBA palette limited to at most `maxColors` entries.
 *
 * 1. Fully / near transparent pixels collapse into ONE [0,0,0,0] entry.
 * 2. If the image has at most N distinct RGBA combos, use them verbatim
 *    (lossless fast path) instead of inventing duplicates.
 * 3. For UI-scale images (<256 distinct RGB colours) visually indistinguishable
 *    colours are merged into their most frequent member, so two near-identical
 *    brand colours never consume two slots. Photo / gradient images keep every
 *    distinct RGB: otherwise the merge caps the palette at a few hundred
 *    medoids and raising N can no longer sharpen the image. Pass an explicit
 *    `colorMergeEpsilon` to force the old threshold on any image.
 * 4. THREE-WAY BUDGET (all methods): alpha=0 takes one transparent slot;
 *    0<alpha<255 uses `semiColorCount` reserved slots (default
 *    max(0, floor(log2(N/8))): 0 until N=8, 1 at N=16..31, 2 at N=32..63,
 *    3 at N=64..127, 4 at N=128..255, 5 from N=256);
 *    alpha=255 gets the rest. A whole-image monochrome icon spends its spare
 *    slots on extra alpha levels instead of leaving them empty. For N<=32 the
 *    semi budget is trimmed until the top opaque combos still cover >80% of
 *    opaque pixels, so outline/colour blocks are never traded for edge slots.
 * 5. `jointPaletteMethod=4` (default, CUSTOM) picks semi alpha centres from
 *    the image's own HISTOGRAM via weighted 1-D k-means, then applies the
 *    per-pool OUTLINE-FIRST RULE (N<=32, top combos >80% coverage taken verbatim)
 *    and a three-phase dedup (perceptual group → exact RGB → extra alpha)
 *    scored by count^power × distance², so a distant edge can beat a
 *    near-duplicate of the dominant block.
 * 6. Methods 0..3 are the standard Adobe-style choices inside the same three
 *    pools: SELECTIVE keeps the most frequent combos; ADAPTIVE / PERCEPTUAL /
 *    DITHER median-cut the joint RGBA space (alpha weighted) and emit an
 *    existing combo per box; DITHER additionally applies Floyd–Steinberg
 *    diffusion when mapping pixels. Perceptual RGB merging from step 3 and
 *    the locality ordering from step 9 still apply to every method.
 * 7. Spare slots are filled from the SAME pool with exact combos that still
 *    reconstruct poorly, skipping perceptually redundant colours.
 * 8. Final slots are permuted into Morton RGB locality order (alpha breaks
 *    ties) and indices are mapped afterwards, so similar colours occupy
 *    adjacent index values. This is lossless and helps S8 differencing;
 *    caller-supplied jointColorPalette arrays are never reordered.
 *
 * @returns {{entries:number[][], indices:Uint16Array, alphaLevels:number[],
 *            transparentCount:number, maxError:number}}
 */
export function buildJointPaletteLimited(rgba, width, height, options = {}) {
  const pixels = width * height;
  if (!rgba || rgba.length < pixels * 4) fail('rgba buffer too short');
  let maxColors = options.maxColors === undefined ? 16 : Number(options.maxColors);
  if (!Number.isInteger(maxColors) || maxColors < 2 || maxColors > 65536) fail('invalid joint palette maxColors (2..65536)');
  // Reserved semi-transparent SLOTS (not alpha levels). Legacy `alphaLevels`
  // is accepted but ignored: semi/opaque no longer share one competition pool.
  const semiColorCount = options.semiColorCount === undefined
    ? null : Math.max(0, Math.floor(Number(options.semiColorCount) || 0));
  const transparentMax = options.transparentMax === undefined ? 8 : Math.max(0, Math.min(255, Number(options.transparentMax) || 0));
  // `jointPaletteMethod` is independent of the dual-layer colorPaletteMethod:
  // 0..3 are the standard Adobe-style methods, 4 is this joint-specific
  // three-way / alpha-histogram / dedup-medoid algorithm. Old callers passing
  // colorPaletteMethod keep their previous behaviour (custom at 4 default).
  const rawMethod = options.jointPaletteMethod === undefined
    ? JOINT_PALETTE_METHODS.CUSTOM : Number(options.jointPaletteMethod);
  const allowedMethods = Object.values(JOINT_PALETTE_METHODS);
  if (!allowedMethods.includes(rawMethod)) fail('invalid joint palette method (0..4)');
  const method = rawMethod;
  const isCustom = method === JOINT_PALETTE_METHODS.CUSTOM;
  const dither = method === JOINT_PALETTE_METHODS.DITHER;
  // Legacy colorPaletteMethod still biases the custom picker's frequency power.
  const colorMethod = options.colorPaletteMethod === undefined ? PALETTE_METHODS.ADAPTIVE : options.colorPaletteMethod;
  // Perceptual RGB merge threshold. ~16/255 in Rec.601-weighted space is
  // below the just-noticeable difference for UI icons. 0 disables merging.
  // Whether this was explicitly requested decides if photo-scale images are
  // allowed to override it (see the histogram-based adjustment below).
  const mergeEpsExplicit = options.colorMergeEpsilon !== undefined;
  let mergeEps = mergeEpsExplicit
    ? Math.max(0, Math.min(255, Number(options.colorMergeEpsilon) || 0)) : 16;
  // Outline-first coverage: 0.8 means the top N-1 joint combos must account
  // for >80% of visible pixels before they are taken verbatim. Set to 1 to
  // effectively disable the shortcut (no cumulative share can exceed 100%).
  let outlineCoverage = Number(options.outlineCoverageThreshold);
  if (!Number.isFinite(outlineCoverage)) outlineCoverage = 0.8;
  outlineCoverage = Math.max(0, Math.min(1, outlineCoverage));

  // --- 1. exact RGBA histogram (frequency-weighted, sampled if huge) ---
  const step = Math.max(1, Math.floor(pixels / 200000));
  const combos = new Map();      // RGBA key -> {ck, r, g, b, a, count}
  const alphaCounts = new Map(); // alpha -> weighted count (visible pixels)
  const colorCounts = new Map(); // rgb key -> weighted count
  let transparentCount = 0;
  for (let i = 0; i < pixels; i += step) {
    const a = rgba[i * 4 + 3];
    if (a <= transparentMax) { transparentCount += step; continue; }
    const r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
    const ck = (r << 16) | (g << 8) | b;
    const key = (((r << 24) | (g << 16) | (b << 8) | a) >>> 0);
    const e = combos.get(key);
    if (e) e.count += step;
    else combos.set(key, { ck, r, g, b, a, count: step });
    alphaCounts.set(a, (alphaCounts.get(a) || 0) + step);
    colorCounts.set(ck, (colorCounts.get(ck) || 0) + step);
  }
  const hasTransparent = transparentCount > 0;
  const budget = Math.max(1, maxColors - (hasTransparent ? 1 : 0));

  // The icon-oriented threshold merges gradations that are *not* redundant in
  // a photo: with >256 distinct RGB colours it caps every palette at a few
  // hundred medoids, so raising N stops improving quality and the banding
  // remains. Auto mode disables perceptual merging for such images; an
  // explicit `colorMergeEpsilon` still wins so old callers can opt back in.
  if (!mergeEpsExplicit && colorCounts.size > 256) mergeEps = 0;
  const mergeEpsSq = mergeEps * mergeEps;

  // Perceptual merge must run BEFORE the lossless fast path: near-duplicate
  // colours would otherwise survive simply because N happened to be large.
  // Greedy pairwise merging is O(colors²) and can chain through a dense
  // gradient until everything collapses into one entry, so it is limited to
  // UI-scale palettes. Photo-scale histograms fall back to capped median cut.
  const mergeable = colorCounts.size <= 4096;
  // `null` means identity representatives: every distinct RGB may reach the
  // palette, so a large N can actually recover a gradient's fidelity.
  let mergedColors = null;
  if (mergeEpsSq && !mergeable) {
    const entries = Array.from(colorCounts, ([key, count]) => ({
      key,
      r: ((key >>> 16) & 0xFF) * count,
      g: ((key >>> 8) & 0xFF) * count,
      b: (key & 0xFF) * count,
      count,
    }));
    mergedColors = medianCutKeys(entries, Math.min(512, budget * 4), false)
      .map((key) => ({ key, count: 0 }));
  } else if (mergeEpsSq) {
    mergedColors = mergeSimilarColors(colorCounts, mergeEpsSq);
  }
  const colorsRedundant = !!mergeEpsSq && mergeable && mergedColors.length < colorCounts.size;

  // --- 1b. three-way slot budget ---
  // alpha=0 -> one transparent slot; 0<alpha<255 -> `semiSlots` reserved
  // entries; alpha=255 -> the remaining `opaqueSlots`. Semi pixels never
  // compete with opaque colours for a slot. A whole-image monochrome icon is
  // the exception: with no RGB variety to spend on, all spare slots become
  // extra alpha levels instead of sitting empty.
  const hasOpaque = alphaCounts.has(255);
  const hasSemi = Array.from(alphaCounts.keys()).some((a) => a > transparentMax && a < 255);
  let semiSlots, opaqueSlots;
  if (!hasSemi) {
    semiSlots = 0; opaqueSlots = budget;
  } else if (!hasOpaque) {
    semiSlots = budget; opaqueSlots = 0;
  } else if ((mergedColors && mergedColors.length <= 1) || colorCounts.size <= 1) {
    semiSlots = Math.max(0, budget - 1); opaqueSlots = 1;
  } else {
    // Default adds one semi slot per doubling above BASE_N (one integer knob
    // makes the curve easy to shift): max(0, floor(log2(N/8))) gives 0 until
    // N=8, 1 at N=16..31, 2 at N=32..63, 5 from N=256. Explicit values win.
    semiSlots = Math.min(semiColorCount === null
      ? Math.max(0, Math.floor(Math.log2(maxColors / DEFAULT_SEMI_SLOT_BASE_N)))
      : semiColorCount,
    Math.max(0, budget - 1));
    opaqueSlots = budget - semiSlots;
  }
  // Small-N outline guard. With a tiny palette the picker degrades to
  // frequency-first: only the top few opaque combos survive. Reserving semi
  // slots for antialiased edges then displaces a whole colour block (e.g.
  // N=4 on a 64x64 icon gave T/S/O=1/1/2 and dropped the white block). Shrink
  // the semi budget until the top `opaqueSlots` opaque combos still cover the
  // outline threshold of opaque pixels. At N=4 this forces semi=0; at N>=6
  // the dominant blocks already fit, so edge slots stay.
  if (semiSlots > 0 && hasOpaque && maxColors <= 32) {
    const opaqueCounts = Array.from(combos.values())
      .filter((e) => e.a === 255)
      .map((e) => e.count)
      .sort((a, b) => b - a);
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

  // Map every source RGB to its perceptual representative once; both the
  // semi and opaque groups and the perceptual grouping below reuse it.
  const repCache = new Map();
  const repKeyOf = (ck) => {
    if (!mergedColors) return ck;
    let repKey = repCache.get(ck);
    if (repKey === undefined) {
      repKey = ck;
      let bestD = Infinity;
      for (const m of mergedColors) {
        const d = perceptualRgbDist2(ck, m.key);
        if (d < bestD) { bestD = d; repKey = m.key; }
      }
      repCache.set(ck, repKey);
    }
    return repKey;
  };

  // --- 2. lossless path: one slot per distinct combo when they fit ---
  const exactSemi = Array.from(combos.values()).filter((e) => e.a < 255).length;
  const exactOpaque = combos.size - exactSemi;
  if (step === 1 && combos.size <= budget && !colorsRedundant &&
      exactSemi <= semiSlots && exactOpaque <= opaqueSlots) {
    const ordered = Array.from(combos.values())
      .sort((x, y) => paletteLocalityKey(x.ck) - paletteLocalityKey(y.ck) || x.a - y.a);
    const entries = hasTransparent ? [[0, 0, 0, 0]] : [];
    for (const e of ordered) entries.push([e.r, e.g, e.b, e.a]);
    const indexMap = new Map(ordered.map((e, i) => [
      (((e.r << 24) | (e.g << 16) | (e.b << 8) | e.a) >>> 0), hasTransparent ? i + 1 : i,
    ]));
    const indices = new Uint16Array(pixels);
    for (let i = 0; i < pixels; ++i) {
      const a = rgba[i * 4 + 3];
      if (a <= transparentMax) { indices[i] = 0; continue; }
      const key = (((rgba[i * 4] << 24) | (rgba[i * 4 + 1] << 16) | (rgba[i * 4 + 2] << 8) | a) >>> 0);
      indices[i] = indexMap.get(key) || 0;
    }
    return {
      entries, indices,
      alphaLevels: Array.from(new Set(entries.map((e) => e[3]))).sort((a, b) => a - b),
      transparentCount, maxError: 0,
    };
  }

  const alphaWeight = 3;
  const entries = [];
  if (hasTransparent) entries.push([0, 0, 0, 0]);
  const seen = new Set();
  const add = (r, g, b, a) => {
    const dedupe = `${(r << 16) | (g << 8) | b}:${a}`;
    if (seen.has(dedupe)) return false;
    seen.add(dedupe);
    entries.push([r, g, b, a]);
    return true;
  };
  let semiSelected = [], opaqueSelected = [];

  if (isCustom) {
    // --- 3. alpha representatives from the actual histogram, per group ---
    const semiEntries = Array.from(alphaCounts.entries())
      .filter(([a]) => a > transparentMax && a < 255)
      .sort((x, y) => x[0] - y[0]);
    const semiReps = hasSemi ? pickAlphaCenters(semiEntries, semiSlots, transparentMax) : [];
    const opaqueReps = hasOpaque ? [255] : [];

    // --- 4. joint combos: semi and opaque stay in separate pools ---
    const buildJointCombos = (reps, accept) => {
      const map = new Map();
      const alphaCache = new Map();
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

    // Perceptual groups used by the medoid picker. When the full histogram was
    // small enough, mergedColors are already perceptual medoids. For photo-scale
    // histograms only the capped median-cut representatives are grouped (cheap,
    // and without the O(colors²) chain-collapse risk of merging the full image).
    let groupOf = null;
    if (colorCounts.size > 1) {
      if (!mergedColors || mergeable) {
        // Identity groups: still stop one exact RGB from claiming several
        // slots, while letting a gradient keep all its distinct colours.
        groupOf = (c) => c.key;
      } else {
        const repCounts = new Map();
        for (const e of combos.values()) {
          const key = repKeyOf(e.ck);
          repCounts.set(key, (repCounts.get(key) || 0) + e.count);
        }
        if (repCounts.size > 1) {
          const assign = new Map();
          mergeSimilarColors(repCounts, mergeEpsSq, assign);
          groupOf = (c) => assign.get(c.key) ?? c.key;
        }
      }
    }

    // --- 5. outline-first / diversity selection, independently per pool ---
    const frequencyPower = colorMethod === PALETTE_METHODS.SELECTIVE ? 1 : 0.5;
    const selectPool = (pool, slots) => {
      const rankedAll = Array.from(pool.values())
        .sort((a, b) => b.count - a.count || a.key - b.key || a.a - b.a);
      if (!rankedAll.length || slots <= 0) return [];
      const total = rankedAll.reduce((sum, c) => sum + c.count, 0);
      const top = rankedAll.slice(0, slots);
      const coverage = total ? top.reduce((sum, c) => sum + c.count, 0) / total : 0;
      // Only a SMALL palette needs the contour shortcut. With a large N the
      // top slots already cover most pixels, but taking them verbatim drops
      // rare dark/edge colours that the remaining slots were meant to keep —
      // increasing N would then make fidelity worse, not better.
      if (pool.size > slots && coverage > outlineCoverage && maxColors <= 32) return top;
      // k-means++ seeding is O(k × n); cap the candidate pool so photo-scale
      // histograms stay responsive. UI icons never reach this limit.
      return pickJointMedoids(rankedAll.slice(0, 4096), slots, alphaWeight, frequencyPower, groupOf);
    };
    semiSelected = selectPool(semiCombos, semiSlots);
    opaqueSelected = selectPool(opaqueCombos, opaqueSlots);
  } else {
    // --- 3. standard Adobe-style methods, still inside the three pools ---
    // No alpha k-means: SELECTIVE keeps the most frequent real combos;
    // ADAPTIVE / PERCEPTUAL / DITHER median-cut the joint RGBA space and emit
    // an existing combo (medoid) per box. Perceptual RGB merging above still
    // applies, so near-duplicate brands cannot occupy two slots.
    const buildStandardPool = (accept) => {
      const map = new Map();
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
      const ranked = Array.from(pool.values())
        .sort((a, b) => b.count - a.count || a.key - b.key || a.a - b.a);
      if (!ranked.length || slots <= 0) return [];
      if (ranked.length <= slots || method === JOINT_PALETTE_METHODS.SELECTIVE) return ranked.slice(0, slots);
      // Cap candidates for photo-scale histograms, as in the custom picker.
      return medianCutJointCombos(
        ranked.slice(0, 4096), slots, method === JOINT_PALETTE_METHODS.PERCEPTUAL,
      );
    };
    semiSelected = selectStandardPool(buildStandardPool((a) => a > transparentMax && a < 255), semiSlots);
    opaqueSelected = selectStandardPool(buildStandardPool((a) => a === 255), opaqueSlots);
  }

  for (const [candidates, cap] of [[semiSelected, semiSlots], [opaqueSelected, opaqueSlots]]) {
    let used = 0;
    for (const c of candidates) {
      if (used >= cap || entries.length >= maxColors) break;
      if (add((c.key >>> 16) & 0xFF, (c.key >>> 8) & 0xFF, c.key & 0xFF, c.a)) ++used;
    }
    if (candidates === semiSelected) semiAdded = used;
    else opaqueAdded = used;
  }
  // Spare slots stay inside their own pool: semi gaps never leak into opaque.
  const fillPool = (exactList, cap, used) => {
    if (used >= cap || !exactList.length || entries.length <= 1) return;
    // Compute each error ONCE: a comparator would recompute it O(n log n)
    // times on large images with hundreds of thousands of distinct combos.
    const extras = exactList
      .map((e) => ({ e, error: jointComboError(e, entries) }))
      .filter((x) => !mergeEpsSq || x.error >= mergeEpsSq)
      .sort((x, y) => y.error - x.error);
    for (const { e } of extras) {
      if (used >= cap || entries.length >= maxColors) break;
      if (add(e.r, e.g, e.b, e.a)) ++used;
    }
  };
  const allExact = Array.from(combos.values());
  fillPool(allExact.filter((e) => e.a > transparentMax && e.a < 255), semiSlots, semiAdded);
  fillPool(allExact.filter((e) => e.a === 255), opaqueSlots, opaqueAdded);

  // --- 7. locality ordering, then nearest-entry mapping ---
  // Neighbouring slot numbers should represent neighbouring colours: S8
  // compress the index stream with differencing / bit-plane context, so a
  // Morton RGB order (alpha as tie-breaker) measurably reduces file size.
  // Do this BEFORE mapping so indices directly reference the final slots.
  // S0 stores raw indices and is unaffected by the permutation.
  const localitySorted = sortJointPaletteByLocality(entries);
  for (let i = 0; i < entries.length; ++i) entries[i] = localitySorted[i];

  const mapped = mapJointPixels(rgba, width, height, entries, transparentMax, alphaWeight, dither);
  const indices = mapped.indices;
  const maxError = mapped.maxError;
  return {
    entries, indices,
    alphaLevels: Array.from(new Set(entries.map((e) => e[3]))).sort((a, b) => a - b),
    transparentCount, maxError,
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

/**
 * Extract a color palette of exactly (1 << depth) RGB keys using an
 * Adobe-style method. Exported so the viewer can preview the exact palette
 * that encoding will use.
 * @returns {number[]} 24-bit RGB keys (0xRRGGBB), length 1 << depth
 */
export function extractColorPalette(rgba, width, height, depth, method = PALETTE_METHODS.ADAPTIVE) {
  const maxColors = 1 << depth;
  if (!Number.isInteger(depth) || depth < 0 || depth > 16) fail('invalid palette depth');
  return fillRemainder(paletteKeys(rgba, width, height, depth, method), maxColors);
}

/** Map each pixel to the nearest entry of an explicit RGB palette. */
export function quantizeToPalette(rgba, width, height, palette, method = PALETTE_METHODS.ADAPTIVE) {
  const pixels = width * height;
  const out = new Uint16Array(pixels);
  const cache = new Map();
  const perceptual = method === PALETTE_METHODS.PERCEPTUAL;
  const tree = rgbPaletteTree(palette, perceptual);
  for (let i = 0; i < pixels; ++i) {
    const key = (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
    out[i] = nearestColor(key, palette, cache, perceptual, tree);
  }
  return out;
}

/** Map each alpha sample to the nearest entry of an explicit gray palette. */
export function quantizeAlphaToPalette(rgba, width, height, palette) {
  const pixels = width * height;
  const out = new Uint16Array(pixels);
  const cache = new Map();
  for (let i = 0; i < pixels; ++i) out[i] = nearestAlpha(rgba[i * 4 + 3], palette, cache);
  return out;
}

/**
 * Extract an alpha palette of exactly (1 << depth) 8-bit gray levels.
 * For >= 8 bits a straight 0..255 ramp; otherwise frequency-ranked or
 * cumulative-frequency quantiles.
 */
function alphaLevels(rgba, width, height, depth, method) {
  const n = 1 << depth;
  if (!depth) return [];
  // Adaptive keeps the exact scaleUp ladder so ADAPTIVE round-trips losslessly
  // like the original encoder; other methods derive levels from the histogram.
  if (method === PALETTE_METHODS.ADAPTIVE) {
    const ladder = [];
    for (let i = 0; i < n; ++i) ladder.push(scaleUp(i, depth));
    return ladder;
  }
  if (n >= 256) {
    const ramp = [];
    for (let v = 0; v < n; ++v) ramp.push(Math.round((v * 255) / (n - 1)));
    return ramp;
  }
  const pixels = width * height;
  const step = Math.max(1, Math.floor(pixels / 200000));
  const hist = new Uint32Array(256);
  let total = 0;
  for (let i = 0; i < pixels; i += step) { ++hist[rgba[i * 4 + 3]]; ++total; }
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
      const target = Math.floor((total * k) / n);
      while (v < 255 && acc < target) { acc += hist[v]; ++v; }
      values.push(v);
    }
  }
  return values.sort((a, b) => a - b);
}

export function extractAlphaPalette(rgba, width, height, depth, method = PALETTE_METHODS.ADAPTIVE) {
  return fillRemainder(alphaLevels(rgba, width, height, depth, method), 1 << depth);
}

/*
 * Exact nearest-neighbour acceleration for palette mapping. The original
 * linear scan was O(pixels x entries): a 640x443 photo with a 16-bit palette
 * took over three minutes in the one-click path. A k-d tree with axis-aligned
 * bounding boxes returns the SAME entry (ties still go to the lowest index),
 * but prunes most of the search space. It is only built for palettes large
 * enough to matter; small palettes keep the straightforward scan.
 */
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
      if (span > bestSpan) { bestSpan = span; axis = d; }
    }
    items.sort((a, b) => a[axis] - b[axis] || a[dims] - b[dims]);
    const mid = items.length >> 1;
    return {
      lo, hi, axis, point: items[mid],
      left: mid ? build(items.slice(0, mid)) : null,
      right: mid + 1 < items.length ? build(items.slice(mid + 1)) : null,
    };
  };
  return build(points.slice());
}

function nearestByKdTree(tree, query, weights, state) {
  if (!tree) return;
  let bound = 0;
  for (let d = 0; d < weights.length; ++d) {
    const v = query[d], lo = tree.lo[d], hi = tree.hi[d];
    const gap = v < lo ? lo - v : (v > hi ? v - hi : 0);
    bound += gap * gap * weights[d];
  }
  if (bound > state.distance) return;
  const p = tree.point;
  let distance = 0;
  for (let d = 0; d < weights.length; ++d) {
    const gap = query[d] - p[d];
    distance += gap * gap * weights[d];
  }
  if (distance < state.distance ||
      (distance === state.distance && p[weights.length] < state.index)) {
    state.distance = distance;
    state.index = p[weights.length];
  }
  // Visit the closer half first so the pruning bound tightens quickly.
  const split = query[tree.axis] <= p[tree.axis];
  if (split) {
    nearestByKdTree(tree.left, query, weights, state);
    nearestByKdTree(tree.right, query, weights, state);
  } else {
    nearestByKdTree(tree.right, query, weights, state);
    nearestByKdTree(tree.left, query, weights, state);
  }
}

/** Tree for an RGB palette; `null` when a linear scan is cheaper. */
function rgbPaletteTree(palette, perceptual) {
  if (palette.length <= 32) return null;
  const weights = perceptual ? [30, 59, 11] : [1, 1, 1];
  return buildKdTree(palette.map((p, i) => [
    (p >>> 16) & 0xFF, (p >>> 8) & 0xFF, p & 0xFF, i,
  ]), weights);
}

function nearestColor(key, palette, cache, perceptual = false, tree = null) {
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const r = (key >>> 16) & 0xFF, g = (key >>> 8) & 0xFF, b = key & 0xFF;
  let best = 0, bestDist = Infinity;
  if (tree) {
    const state = { index: 0, distance: Infinity };
    nearestByKdTree(tree, [r, g, b], perceptual ? [30, 59, 11] : [1, 1, 1], state);
    best = state.index;
    bestDist = state.distance;
  } else {
    for (let i = 0; i < palette.length; ++i) {
      const p = palette[i];
      const dr = r - ((p >>> 16) & 0xFF), dg = g - ((p >>> 8) & 0xFF), db = b - (p & 0xFF);
      const dist = perceptual ? dr * dr * 30 + dg * dg * 59 + db * db * 11 : dr * dr + dg * dg + db * db;
      if (dist < bestDist) { bestDist = dist; best = i; if (!dist) break; }
    }
  }
  cache.set(key, best);
  return best;
}

function nearestAlpha(value, palette, cache) {
  const cached = cache.get(value);
  if (cached !== undefined) return cached;
  let best = 0, bestDist = Infinity;
  for (let i = 0; i < palette.length; ++i) {
    const dist = Math.abs(value - palette[i]);
    if (dist < bestDist) { bestDist = dist; best = i; if (!dist) break; }
  }
  cache.set(value, best);
  return best;
}

// Floyd-Steinberg error diffusion for color channels (in-place error buffers).
function diffuse(errR, errG, errB, i, width, pixels, dr, dg, db) {
  const spread = (buf, at, weight, delta) => { if (at < pixels) buf[at] += (delta * weight) >> 4; };
  spread(errR, i + 1, 7, dr); spread(errG, i + 1, 7, dg); spread(errB, i + 1, 7, db);
  const x = i % width;
  if (x > 0) {
    spread(errR, i + width - 1, 3, dr); spread(errG, i + width - 1, 3, dg); spread(errB, i + width - 1, 3, db);
  }
  spread(errR, i + width, 5, dr); spread(errG, i + width, 5, dg); spread(errB, i + width, 5, db);
  if (x + 1 < width) {
    spread(errR, i + width + 1, 1, dr); spread(errG, i + width + 1, 1, dg); spread(errB, i + width + 1, 1, db);
  }
}

function diffuseAlpha(errA, i, width, pixels, delta) {
  const spread = (at, weight) => { if (at < pixels) errA[at] += (delta * weight) >> 4; };
  spread(i + 1, 7);
  if (i % width > 0) spread(i + width - 1, 3);
  spread(i + width, 5);
  if (i % width + 1 < width) spread(i + width + 1, 1);
}

function normalizeOptions(options) {
  const width = options.width, height = options.height;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) fail('invalid image dimensions');
  if (width * height > (1 << 30)) fail('image too large');
  const rgba = options.rgba;
  if (!rgba || rgba.length < width * height * 4) fail('rgba buffer too short');
  let colorModel = options.colorModel === undefined ? 1 : options.colorModel;
  if (colorModel === 'indexed') colorModel = 0;
  if (colorModel === 'direct') colorModel = 1;
  if (colorModel !== 0 && colorModel !== 1) fail('colorModel must be 0/indexed or 1/direct');
  const colorDepth = options.colorDepth === undefined ? 8 : options.colorDepth;
  const alphaDepth = options.alphaDepth === undefined ? 8 : options.alphaDepth;
  if (!Number.isInteger(colorDepth) || colorDepth < (colorModel === 1 ? 1 : 0) || colorDepth > 16) fail('invalid colorDepth');
  if (!Number.isInteger(alphaDepth) || alphaDepth < 0 || alphaDepth > 16) fail('invalid alphaDepth');
  const colorScheme = options.colorScheme === undefined
    ? (colorModel === 0 ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.NONE)
    : options.colorScheme;
  const alphaScheme = options.alphaScheme === undefined
    ? (colorModel === 0 ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.NONE)
    : options.alphaScheme;
  for (const s of [colorScheme, alphaScheme]) {
    if (![0x00, 0x08].includes(s)) fail(`unsupported scheme 0x${Number(s).toString(16)}`);
  }
  if (colorModel === 0 && colorDepth === 0 && colorScheme !== SCHEMES.NONE)
    fail('color_depth=0 requires color scheme S0');
  if (colorModel === 1 && (colorScheme === SCHEMES.ALPHA_PLANE_CTX || alphaScheme === SCHEMES.ALPHA_PLANE_CTX))
    fail('S8 is INDEXED only');
  // Reference encoder always uses filter 0; arithmetic schemes work directly on packed samples.
  const autoFilter = () => 0;
  return {
    width, height, rgba, colorModel, colorDepth, alphaDepth,
    colorScheme, alphaScheme,
    colorFilter: autoFilter(colorScheme), alphaFilter: autoFilter(alphaScheme),
    // Align with the C++ reference: RGB8 / U8 palette entries regardless of
    // index depth (the viewer does not expose a format selector).
    colorFormat: options.colorFormat === undefined ? 0 : options.colorFormat,
    alphaFormat: options.alphaFormat === undefined ? 1 : options.alphaFormat,
    colorPaletteMethod: options.colorPaletteMethod === undefined ? PALETTE_METHODS.ADAPTIVE : options.colorPaletteMethod,
    alphaPaletteMethod: options.alphaPaletteMethod === undefined ? PALETTE_METHODS.ADAPTIVE : options.alphaPaletteMethod,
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
      const value = options.jointPalette === undefined
        ? (options.jointMaxColors ? 2 : 0) // a palette cap implies joint mode
        : options.jointPalette;
      if (value === 'auto') return 1;
      if (value === true) return 2;
      if (value === false) return 0;
      if (value !== 0 && value !== 1 && value !== 2) fail('invalid jointPalette mode');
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
    jointPaletteMethod: options.jointPaletteMethod === undefined
      ? JOINT_PALETTE_METHODS.CUSTOM : options.jointPaletteMethod,
    jointColorMergeEpsilon: options.jointColorMergeEpsilon,
    jointOutlineCoverage: options.jointOutlineCoverage,
  };
}

/**
 * Encode RGBA pixels into a complete .vadg file.
 * @param {object} options width, height, rgba (Uint8Array/Uint8ClampedArray) and optional
 *        colorModel, colorDepth, alphaDepth, colorScheme, alphaScheme,
 *        colorFormat, alphaFormat, layerOrder, lossy. INDEXED callers may also
 *        pass colorPalette (0xRRGGBB keys or [r,g,b] arrays) and alphaPalette
 *        (0..255 values); preservePaletteOrder keeps a supplied RGB palette in
 *        the exact order given instead of sorting it by spatial locality.
 *        colorIndices / alphaIndices skip re-quantization and pack those
 *        indices directly with the supplied palettes (used by viewer palette
 *        editing so a slot recolor does not remap pixels to other slots).
 *        Scanline filtering is fixed to None (method 0).
 * @returns {Uint8Array} complete VADG file bytes
 */
function encodeVadgFile(options, jointPlan) {
  const o = normalizeOptions(options);
  const { width, height, rgba, colorModel } = o;
  let { colorDepth, alphaDepth } = o;
  const indexed = colorModel === 0;
  const w = new ByteWriter();
  const pixels = width * height;

  /* S8 works on every INDEXED color layer (dual RGB indices and joint RGBA
   * indices). Keep a separate variable so the single-color dual layer can
   * still force S0 without touching the scheme requested for a joint layer. */
  let dualColorScheme = o.colorScheme;

  let colorPacked;
  let alphaPacked;
  let colorPalette = [];
  let alphaPalette = [];
  let colorIndices = null;
  let alphaIndices = null;
  let colorQuantized = false;

  if (indexed) {
    const pixels = width * height;
    const maxColors = 1 << colorDepth;
    const colorMethod = o.colorPaletteMethod;
    const perceptual = colorMethod === PALETTE_METHODS.PERCEPTUAL;
    const ditherColor = colorMethod === PALETTE_METHODS.DITHER;
    colorQuantized = collectSamples(rgba, width, height).length > maxColors;
    if (o.colorPalette && o.colorPalette.length > maxColors) fail('custom color palette exceeds colorDepth');
    if (o.alphaPalette && o.alphaPalette.length > (1 << alphaDepth)) fail('custom alpha palette exceeds alphaDepth');
    const requestedPalette = o.colorPalette
      ? o.colorPalette.map((c) => (Array.isArray(c) ? ((c[0] << 16) | (c[1] << 8) | c[2]) : (c & 0xFFFFFF)))
      : null;
    const palette = requestedPalette
      ? (o.preservePaletteOrder ? requestedPalette : sortPaletteByLocality(requestedPalette))
      : paletteKeys(rgba, width, height, colorDepth, colorMethod);
    const cache = new Map();
    const paletteTree = rgbPaletteTree(palette, perceptual);
    colorIndices = new Uint16Array(pixels);
    const errR = ditherColor ? new Int32Array(pixels + width + 2) : null;
    const errG = ditherColor ? new Int32Array(pixels + width + 2) : null;
    const errB = ditherColor ? new Int32Array(pixels + width + 2) : null;
    if (o.colorIndices) {
      if (o.colorIndices.length < pixels) fail('colorIndices buffer too short');
      for (let i = 0; i < pixels; ++i) {
        const idx = o.colorIndices[i];
        if (!Number.isInteger(idx) || idx < 0 || idx >= palette.length) fail('color index out of range');
        colorIndices[i] = idx;
      }
    } else {
      for (let i = 0; i < pixels; ++i) {
        let r = rgba[i * 4], g = rgba[i * 4 + 1], b = rgba[i * 4 + 2];
        if (ditherColor) {
          r = Math.max(0, Math.min(255, r + errR[i]));
          g = Math.max(0, Math.min(255, g + errG[i]));
          b = Math.max(0, Math.min(255, b + errB[i]));
        }
        const key = (r << 16) | (g << 8) | b;
        const idx = nearestColor(key, palette, cache, perceptual, paletteTree);
        colorIndices[i] = idx;
        if (ditherColor) {
          const p = palette[idx];
          diffuse(errR, errG, errB, i, width, pixels, r - ((p >>> 16) & 0xFF), g - ((p >>> 8) & 0xFF), b - (p & 0xFF));
        }
      }
    }
    /* Caller-supplied palettes keep every slot (viewer palette editing relies
     * on stable indices); generated palettes drop slots no pixel references. */
    const compactPalette = o.colorPalette ? palette : compactPaletteByUsage(palette, colorIndices);
    let d = 0;
    while ((1 << d) < compactPalette.length && d < 16) ++d;
    colorDepth = compactPalette.length <= 1 ? 0 : d;
    /* Single-color dual layer -> no color layer at all -> S0. This must not
     * touch o.colorScheme: a joint layer is still built with its own depth and
     * may use S0/S8 for the RGBA index matrix. */
    if (colorDepth === 0) dualColorScheme = SCHEMES.NONE;
    colorQuantized = collectSamples(rgba, width, height).length > compactPalette.length;
    colorPalette = compactPalette.map((key) => [(key >>> 16) & 0xFF, (key >>> 8) & 0xFF, key & 0xFF]);

    const rowBytes = ceilDiv(width * colorDepth, 8);
    colorPacked = new Uint8Array(rowBytes * height);
    // colorDepth=0 means a single constant color: no color layer is emitted,
    // so skip packing (packRow rejects depth 0). Matches the C++ encoder.
    if (colorDepth > 0) {
      for (let y = 0; y < height; ++y)
        colorPacked.set(packRow(colorIndices.subarray(y * width, (y + 1) * width), colorDepth, rowBytes), y * rowBytes);
    }

    alphaIndices = new Uint16Array(pixels);
    if (alphaDepth) {
      const alphaMethod = o.alphaPaletteMethod;
      const ditherAlpha = alphaMethod === PALETTE_METHODS.DITHER;
      let aPalette = o.alphaPalette
        ? o.alphaPalette.map((v) => Math.max(0, Math.min(255, Math.round(v))))
        : alphaLevels(rgba, width, height, alphaDepth, alphaMethod);
      const aCache = new Map();
      const errA = ditherAlpha ? new Int32Array(pixels + width + 2) : null;
      if (o.alphaIndices) {
        if (o.alphaIndices.length < pixels) fail('alphaIndices buffer too short');
        for (let i = 0; i < pixels; ++i) {
          const idx = o.alphaIndices[i];
          if (!Number.isInteger(idx) || idx < 0 || idx >= aPalette.length) fail('alpha index out of range');
          alphaIndices[i] = idx;
        }
      } else {
        for (let i = 0; i < pixels; ++i) {
          let a = rgba[i * 4 + 3];
          if (ditherAlpha) a = Math.max(0, Math.min(255, a + errA[i]));
          const idx = nearestAlpha(a, aPalette, aCache);
          alphaIndices[i] = idx;
          if (ditherAlpha) diffuseAlpha(errA, i, width, pixels, a - aPalette[idx]);
        }
      }
      if (!o.alphaPalette) aPalette = compactPaletteByUsage(aPalette, alphaIndices);
      let ad = 0;
      while ((1 << ad) < aPalette.length && ad < 16) ++ad;
      alphaDepth = aPalette.length <= 1 ? 1 : ad;
      for (const a of aPalette) alphaPalette.push(scaleUp(a, 8));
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

  /* ---- optional joint RGBA palette, derived from the very same quantized
   * indices. No second quantization: both candidates decode identically. ---- */
  let joint = null;
  const customJoint = !!(o.jointColorPalette && o.jointIndices);
  const canJoint = jointPlan && indexed && alphaDepth > 0 &&
    (customJoint || (!o.colorPalette && !o.alphaPalette && !o.colorIndices && !o.alphaIndices)) &&
    o.colorScheme !== 0xFF && o.alphaScheme !== 0xFF;
  if (canJoint) {
    let palette;
    let indices;
    if (customJoint) {
      if (!Array.isArray(o.jointColorPalette) || o.jointColorPalette.length < 1 ||
          o.jointColorPalette.length > 65536) fail('invalid jointColorPalette');
      if (o.jointIndices.length < pixels) fail('jointIndices buffer too short');
      palette = o.jointColorPalette.map((entry) => {
        if (!Array.isArray(entry) || entry.length < 4) fail('jointColorPalette entries need [r,g,b,a]');
        return [clampByte(entry[0]), clampByte(entry[1]), clampByte(entry[2]), clampByte(entry[3])];
      });
      indices = new Uint16Array(pixels);
      for (let i = 0; i < pixels; ++i) {
        const idx = o.jointIndices[i];
        if (!Number.isInteger(idx) || idx < 0 || idx >= palette.length) fail('joint index out of range');
        indices[i] = idx;
      }
    } else if (o.jointMaxColors) {
      // User-driven capped palette: minimize the table to the requested N
      // while keeping the best possible fidelity (transparent collapse +
      // frequency-ranked alpha/color combos).
      const limited = buildJointPaletteLimited(rgba, width, height, {
        maxColors: o.jointMaxColors,
        semiColorCount: o.jointSemiColorCount,
        jointPaletteMethod: o.jointPaletteMethod,
        colorPaletteMethod: o.colorPaletteMethod,
        colorMergeEpsilon: o.jointColorMergeEpsilon,
        outlineCoverageThreshold: o.jointOutlineCoverage,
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
      while ((1 << d) < palette.length && d < 16) ++d;
      const depth = palette.length <= 1 ? 0 : d;
      // The joint RGBA color layer accepts S0/S8 (S8 is the bit-plane
      // specialist for indexed data). Honour the caller's colorScheme instead
      // of hard-coding S8, so the viewer / API can pick the smallest candidate.
      const scheme = depth === 0 ? SCHEMES.NONE : o.colorScheme;
      const rowBytes = depth ? ceilDiv(width * depth, 8) : 0;
      const packed = depth ? new Uint8Array(rowBytes * height) : new Uint8Array(0);
      if (depth) {
        for (let y = 0; y < height; ++y)
          packed.set(packRow(indices.subarray(y * width, (y + 1) * width), depth, rowBytes), y * rowBytes);
      }
      const layer = depth ? buildLayer(packed, {
        width, height, colorModel, layer: 0, depth, rowBytes, jointPalette: true,
      }, scheme, 0) : null;
      joint = { palette, indices, depth, scheme, packed, layer };
    }
  }

  const colorFormat = o.colorFormat;
  const alphaFormat = o.alphaFormat;
  if (indexed && ![0, 1, 2, 3, 4, 5, 6, 7].includes(colorFormat)) fail('invalid colorFormat');
  if (indexed && alphaDepth && ![0, 1, 2, 3].includes(alphaFormat)) fail('invalid alphaFormat');

  const colorLayer = (indexed && colorDepth === 0) ? null : buildLayer(colorPacked, {
    width, height, colorModel, layer: 0, depth: colorDepth,
    rowBytes: indexed ? ceilDiv(width * colorDepth, 8) : ceilDiv(width * 3 * colorDepth, 8),
  }, dualColorScheme, o.colorFilter);
  const alphaLayer = alphaDepth ? buildLayer(alphaPacked, {
    width, height, colorModel, layer: 1, depth: alphaDepth, rowBytes: ceilDiv(width * alphaDepth, 8),
  }, o.alphaScheme, o.alphaFilter) : null;

  const writeFile = (useJoint) => {
    const out = new ByteWriter();
    const outDepth = useJoint ? joint.depth : colorDepth;
    const outAlphaDepth = useJoint ? 0 : alphaDepth;
    const outColorFormat = useJoint ? CF_RGBA8 : colorFormat;
    const outAlphaFormat = useJoint ? 0 : alphaFormat;
    const outColorScheme = useJoint ? joint.scheme : dualColorScheme;
    const outAlphaScheme = useJoint ? 0 : (alphaDepth ? o.alphaScheme : 0);
    const flags = (outAlphaDepth || useJoint ? 2 : 0) | o.layerOrder |
      ((o.lossy || colorQuantized) ? 0x10 : 0) | (useJoint ? FLAG_JOINT_PALETTE : 0);

    out.raw(SIGNATURE);
    out.u8(1); out.u8(1); out.u16(36);
    out.u8(outDepth); out.u8(outAlphaDepth);
    out.u8(indexed ? outColorFormat : 0);
    out.u8(indexed && outAlphaDepth ? outAlphaFormat : 0);
    out.u8(0);
    out.u16(flags);
    out.u32(width); out.u32(height);
    out.u8(outColorScheme); out.u8(outAlphaScheme);
    out.u8(colorModel); out.u8(0);
    out.u32(crc32(Uint8Array.from(out.bytes), 0, 32));

    const layerColor = useJoint ? joint.layer : colorLayer;
    const layerAlpha = useJoint ? null : alphaLayer;
    const writeColor = () => {
      if (indexed) {
        const p = new ByteWriter();
        if (useJoint) {
          for (const [red, green, blue, a] of joint.palette) {
            p.u8(red); p.u8(green); p.u8(blue); p.u8(a);
          }
        } else {
          for (const [red, green, blue] of colorPalette) {
            if (colorFormat === 6 || colorFormat === 7) {
              p.u16(red * 257); p.u16(green * 257); p.u16(blue * 257);
              if (colorFormat === 7) p.u16(65535);
            } else {
              p.u8(red); p.u8(green); p.u8(blue);
              if (colorFormat === 1 || colorFormat === 3) p.u8(255);
            }
          }
        }
        writeChunk(out, ID_RGB_PLT, p.result());
      }
      if (layerColor) writeChunk(out, ID_RGB_LYR, layerColor);
    };
    const writeAlpha = () => {
      if (!layerAlpha) return;
      if (indexed) {
        const p = new ByteWriter();
        for (const a of alphaPalette) {
          if (alphaFormat === 0 || alphaFormat === 2) p.u16(a * 257);
          else p.u8(a);
        }
        writeChunk(out, ID_ALF_PLT, p.result());
      }
      writeChunk(out, ID_ALF_LYR, layerAlpha);
    };

    if (o.layerOrder === 0) { writeColor(); writeAlpha(); }
    else { writeAlpha(); writeColor(); }
    writeChunk(out, ID_IEND, new Uint8Array(0));
    return out.result();
  };

  const dualFile = writeFile(false);
  if (!joint) return dualFile;
  if (jointPlan === 2) return writeFile(true);
  const jointFile = writeFile(true);
  return jointFile.length < dualFile.length ? jointFile : dualFile;
}

/**
 * Encode RGBA pixels. `jointPalette` selects the palette layout: 0/false keeps
 * the two independent palettes, 'auto'/1 encodes both in memory and keeps the
 * smaller file, true/2 forces the joint RGBA palette (INDEXED with alpha only).
 */
export function encodeVadg(options) {
  return encodeVadgFile(options, normalizeOptions(options).jointPalette);
}

/** Convenience: encode an ImageData-like object with automatic model selection. */
export function encodeImageData(imageData, options = {}) {
  const rgba = imageData.data || imageData.rgba;
  const width = imageData.width, height = imageData.height;
  if (!rgba || !width || !height) fail('expected an ImageData-like object');
  const counts = new Map();
  const limit = 256;
  for (let i = 0; i < width * height && counts.size <= limit; ++i) {
    counts.set((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2], 1);
  }
  const autoIndexed = counts.size <= limit;
  return encodeVadg({
    width, height, rgba,
    colorModel: autoIndexed ? 'indexed' : 'direct',
    colorDepth: 8,
    alphaDepth: options.alphaDepth === undefined ? 8 : options.alphaDepth,
    colorScheme: options.colorScheme === undefined ? (autoIndexed ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.NONE) : options.colorScheme,
    alphaScheme: options.alphaScheme === undefined ? (autoIndexed ? SCHEMES.ALPHA_PLANE_CTX : SCHEMES.NONE) : options.alphaScheme,
    layerOrder: options.layerOrder,
    lossy: options.lossy,
  });
}
