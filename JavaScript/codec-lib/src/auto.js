// Automatic, "one knob" encoder: callers supply only decoded RGBA8888 pixels.
//
// Decision rules (shared verbatim with the C++ reference in vadg_codec.cpp):
//   1. Count distinct RGB colors and distinct alpha levels over the whole image.
//   2. Pick the smallest index bit depth that can hold those counts. Very close
//      levels are merged first (clustering), so e.g. 216 colors -> 8 bits.
//   3. Palette method is ADAPTIVE for both layers.
//   4. Try every legal color/alpha scheme combination and keep the smallest
//      complete .vadg file.
//
// The returned `analysis` lets viewers/reporting show what was chosen.

import {
  encodeVadg, buildJointPaletteLimited,
  extractColorPalette, quantizeToPalette,
  SCHEMES, PALETTE_METHODS, JOINT_PALETTE_METHODS,
} from './encoder.js';
import { scoreQualitySampled } from './quality.js';

const COLOR_DEPTH_LIMIT = 16;
const ALPHA_DEPTH_LIMIT = 16;
const CLUSTER_EPS_RGB = 2;   // merge colors within +/-2 per channel
const CLUSTER_EPS_ALPHA = 2; // merge alpha levels within +/-2

/* One-click joint-palette search constants. The quality target uses the shared
 * perceptual score in quality.js (Lab colour difference mapped to [0,1]). */
const ONE_CLICK_QUALITY = 0.925;
const ONE_CLICK_MAX_COLORS = 4096;
const ONE_CLICK_TRANSPARENT_MAX = 8;
// A colour region covering at least 3% of the image is "dominant": the auto
// search must not pick a palette smaller than the number of such regions.
const ONE_CLICK_DOMINANT_MIN_SHARE = 0.03;
// Large photographs can otherwise spend minutes probing every palette size.
// Keep the UI responsive by settling for the best candidate found in this time.
const ONE_CLICK_TIME_BUDGET_MS = 8000;
// Candidate palettes are built from at most this many strided pixels; the
// winning candidate is rebuilt on the full image afterwards.
const ONE_CLICK_SEARCH_SAMPLES = 8192;

/** Smallest depth d (0..limit) with (1 << d) >= count. */
export function depthForCount(count, limit) {
  if (count <= 1) return 0;
  let d = 0;
  while (d < limit && (1 << d) < count) ++d;
  return d;
}

/** Count distinct 24-bit RGB keys, ignoring fully transparent pixels. */
export function countRgbColors(rgba, width, height, transparencyCutoff = 0) {
  const seen = new Set();
  const pixels = width * height;
  for (let i = 0; i < pixels; ++i) {
    const a = rgba[i * 4 + 3];
    if (a <= transparencyCutoff) continue;
    seen.add((rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2]);
  }
  return seen.size;
}

/** Count distinct alpha byte values. */
export function countAlphaLevels(rgba, width, height) {
  const seen = new Set();
  const pixels = width * height;
  for (let i = 0; i < pixels; ++i) seen.add(rgba[i * 4 + 3]);
  return seen.size;
}

/**
 * Cluster colors/alpha that are within a small tolerance of each other.
 * Uses the topmost bits of each channel as the bucket key, so C++ can
 * reproduce the exact same bucket with an integer shift.
 */
function clusterDistinctRgb(rgba, width, height, shift, transparencyCutoff) {
  const seen = new Set();
  const pixels = width * height;
  for (let i = 0; i < pixels; ++i) {
    const a = rgba[i * 4 + 3];
    if (a <= transparencyCutoff) continue;
    seen.add(((rgba[i * 4] >> shift) << 16)
      | ((rgba[i * 4 + 1] >> shift) << 8)
      | (rgba[i * 4 + 2] >> shift));
  }
  return seen.size;
}

function clusterDistinctAlpha(rgba, width, height, shift) {
  const seen = new Set();
  const pixels = width * height;
  for (let i = 0; i < pixels; ++i) seen.add(rgba[i * 4 + 3] >> shift);
  return seen.size;
}

function bitsForEpsilon(eps) {
  let shift = 0;
  while ((1 << (shift + 1)) <= eps) ++shift;
  return shift;
}

/**
 * Decide all encode options automatically from the pixels alone.
 * @returns {{width,height,rgba,colorModel,colorDepth,alphaDepth,colorScheme,
 *            alphaScheme,colorPaletteMethod,alphaPaletteMethod,
 *            analysis:object}}
 */
export function analyzeAutoOptions(options) {
  const width = options.width, height = options.height;
  const rgba = options.rgba;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1)
    throw new TypeError('invalid image dimensions');
  if (!rgba || rgba.length < width * height * 4) throw new TypeError('rgba buffer too short');

  const cutoff = options.transparencyCutoff === undefined ? 0 : options.transparencyCutoff;
  const rgbShift = bitsForEpsilon(
    options.colorClusterEpsilon === undefined ? CLUSTER_EPS_RGB : options.colorClusterEpsilon);
  const alphaShift = bitsForEpsilon(
    options.alphaClusterEpsilon === undefined ? CLUSTER_EPS_ALPHA : options.alphaClusterEpsilon);

  const rawColors = countRgbColors(rgba, width, height, cutoff);
  const clusteredColors = clusterDistinctRgb(rgba, width, height, rgbShift, cutoff);
  const rawAlpha = countAlphaLevels(rgba, width, height);
  const clusteredAlpha = clusterDistinctAlpha(rgba, width, height, alphaShift);

  // Fully opaque images do not need an alpha layer at all.
  let opaque = true;
  const pixels = width * height;
  for (let i = 0; i < pixels; ++i) {
    if (rgba[i * 4 + 3] !== 255) { opaque = false; break; }
  }

  let colorDepth;
  if (clusteredColors === 0) colorDepth = 0;
  else colorDepth = depthForCount(clusteredColors, COLOR_DEPTH_LIMIT);
  if (rawColors > 1 && colorDepth === 0) colorDepth = 1;
  const alphaDepth = opaque || clusteredAlpha <= 1 ? 0 : depthForCount(clusteredAlpha, ALPHA_DEPTH_LIMIT);

  // Candidate schemes for each layer. colorDepth=0 (single color) forces S0;
  // S8 compresses any INDEXED index matrix, including the dual RGB layer.
  const colorSchemes = [SCHEMES.NONE];
  if (colorDepth > 0) {
    colorSchemes.push(SCHEMES.ALPHA_PLANE_CTX);
  }
  const alphaSchemes = alphaDepth
    ? [SCHEMES.NONE, SCHEMES.ALPHA_PLANE_CTX]
    : [SCHEMES.NONE];

  return {
    width, height, rgba,
    colorModel: 0, // INDEXED
    colorDepth, alphaDepth,
    colorScheme: colorSchemes[0], alphaScheme: alphaSchemes[0],
    colorPaletteMethod: PALETTE_METHODS.ADAPTIVE,
    alphaPaletteMethod: PALETTE_METHODS.ADAPTIVE,
    analysis: {
      rawColors, clusteredColors, rawAlpha, clusteredAlpha, opaque,
      colorClusterShift: rgbShift, alphaClusterShift: alphaShift,
      colorSchemes, alphaSchemes,
    },
  };
}

/**
 * Encode with all options chosen automatically and pick the smallest scheme
 * combination by actually encoding every candidate.
 * @returns {{bytes:Uint8Array, options:object, analysis:object, candidates:Array}}
 */
export function encodeVadgAutoDetailed(options) {
  const auto = analyzeAutoOptions(options);
  const candidates = [];
  let bestBytes = null;
  let bestOptions = null;

  for (const colorScheme of auto.analysis.colorSchemes) {
    for (const alphaScheme of auto.analysis.alphaSchemes) {
      const trial = {
        width: auto.width, height: auto.height, rgba: auto.rgba,
        colorModel: auto.colorModel,
        colorDepth: auto.colorDepth, alphaDepth: auto.alphaDepth,
        colorScheme, alphaScheme,
        colorPaletteMethod: auto.colorPaletteMethod,
        alphaPaletteMethod: auto.alphaPaletteMethod,
        colorFormat: options.colorFormat === undefined ? 0 : options.colorFormat,
        alphaFormat: options.alphaFormat === undefined ? 1 : options.alphaFormat,
        layerOrder: options.layerOrder ? 1 : 0,
        /* Advanced path: the dual-palette file is built first, then a joint
         * RGBA candidate is derived from the same indices; the smaller wins. */
        jointPalette: 1,
      };
      const bytes = encodeVadg(trial);
      candidates.push({ colorScheme, alphaScheme, size: bytes.length });
      if (bytes[19] & 0x20) candidates.push({ colorScheme: bytes[28], alphaScheme: 0, joint: true, size: bytes.length });
      if (!bestBytes || bytes.length < bestBytes.length) {
        bestBytes = bytes;
        bestOptions = trial;
      }
      // Force an explicit joint+S8 trial so it can win on index-heavy images,
      // independent of whichever dual-layer colorScheme this round is testing.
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
      jointPalette: (bestBytes[19] & 0x20) !== 0,
      finalSize: bestBytes.length,
    },
    candidates,
  };
}

/** Convenience: only the encoded bytes. */
export function encodeVadgAuto(options) {
  return encodeVadgAutoDetailed(options).bytes;
}

/* ------------------------------------------------------------------------ *
 * One-click transcode: pixels in, smallest reasonable .vadg out.
 *
 * Existing `encodeVadgAuto` brute-forces scheme pairs on a dual-palette file
 * and derives its joint candidate from those indices. The one-click path
 * instead targets a reconstruction quality (default: 92.5% retained), searches
 * the joint palette directly with the three-way picker, and only then encodes.
 * ------------------------------------------------------------------------ */

/** Accept ImageData-like objects, RGB/RGBA typed arrays or ArrayBuffers. */
function normalizeOneClickInput(input, width, height) {
  let w = width, h = height, bytes;
  if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (input && (input.data || input.rgba)) {
    bytes = input.data || input.rgba;
    w = input.width; h = input.height;
  } else {
    throw new TypeError('expected ImageData-like object, RGB(A) typed array or ArrayBuffer');
  }
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
    throw new TypeError('invalid image dimensions');
  const pixels = w * h;
  if (!bytes || bytes.length < pixels * 3) throw new TypeError('pixel buffer too short');
  let rgba = bytes;
  if (bytes.length < pixels * 4) {
    // 3-byte RGB input: every pixel becomes fully opaque RGBA.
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

/** Perceptual score of an RGB palette, using the shared quality definition. */
function oneClickRgbQuality(rgba, width, height, palette, indices) {
  return scoreQualitySampled({ width, height, rgba }, (i, out) => {
    const key = palette[indices[i]];
    out[0] = (key >>> 16) & 0xFF;
    out[1] = (key >>> 8) & 0xFF;
    out[2] = key & 0xFF;
    out[3] = 255;
  }, width, height).quality;
}

/** Strided view used to choose an RGB depth without quantizing every pixel. */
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

/**
 * Smallest RGB palette reaching the perceptual target. Palette construction
 * and scoring use a strided sample; the final full-image pass happens once in
 * `oneClickEncodeRgb`. This replaces the old full-depth (up to 16-bit) dual
 * palette that made large JPEGs freeze the viewer for minutes.
 */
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
      sampled.rgba, sampled.width, 1, depth, PALETTE_METHODS.SELECTIVE);
    const indices = quantizeToPalette(
      sampled.rgba, sampled.width, 1, palette, PALETTE_METHODS.SELECTIVE);
    const quality = scoreQualitySampled({ width, height, rgba }, (i, out) => {
      const key = palette[indices[i / sampled.step]];
      out[0] = (key >>> 16) & 0xFF;
      out[1] = (key >>> 8) & 0xFF;
      out[2] = key & 0xFF;
      out[3] = 255;
    }, width, height, { step: sampled.step }).quality;
    candidates.push({ maxColors: n, quality });
    const candidate = { depth, quality };
    if (!best || quality > best.quality) best = candidate;
    if (quality >= targetQuality) break;
  }
  return { candidate: best, candidates, dominantColorFloor };
}

/** Final full-image RGB encode, trying both legal schemes for smallest size. */
function oneClickEncodeRgbAtDepth(rgba, width, height, depth) {
  const palette = extractColorPalette(
    rgba, width, height, depth, PALETTE_METHODS.SELECTIVE);
  const indices = quantizeToPalette(rgba, width, height, palette, PALETTE_METHODS.SELECTIVE);
  const quality = oneClickRgbQuality(rgba, width, height, palette, indices);
  let best = null;
  for (const scheme of [SCHEMES.NONE, SCHEMES.ALPHA_PLANE_CTX]) {
    const bytes = encodeVadg({
      width, height, rgba,
      colorModel: 0,
      colorDepth: depth,
      alphaDepth: 0,
      colorScheme: scheme,
      alphaScheme: 0,
      colorPalette: palette,
      colorIndices: indices,
      preservePaletteOrder: true,
    });
    if (!best || bytes.length < best.bytes.length) best = { bytes, scheme };
  }
  return { ...best, quality, paletteEntries: palette.length, depth };
}

/**
 * The strided estimate can be optimistic on detailed photos, so verify on the
 * full image and grow the palette until the target is actually reached.
 */
function oneClickEncodeRgb(rgba, width, height, plan, targetQuality, maxColors) {
  const maxDepth = Math.min(12, Math.floor(Math.log2(maxColors)));
  let encoded = oneClickEncodeRgbAtDepth(rgba, width, height, plan.depth);
  for (let depth = plan.depth + 1;
    depth <= maxDepth && encoded.quality < targetQuality; ++depth) {
    encoded = oneClickEncodeRgbAtDepth(rgba, width, height, depth);
  }
  return encoded;
}

/** Perceptual score of a candidate joint palette, before encoding. */
function oneClickJointQuality(rgba, width, height, entries, indices) {
  return scoreQualitySampled({ width, height, rgba }, (i, out) => {
    const e = entries[indices[i]];
    out[0] = e[0]; out[1] = e[1]; out[2] = e[2]; out[3] = e[3];
  }, width, height).quality;
}

/**
 * Minimum useful palette size: one slot for the transparent pool (if any)
 * plus one per colour region covering >=3% of the image. Without this floor a
 * mean-error metric happily maps four big flat regions onto two greens.
 */
function oneClickDominantColorFloor(rgba, width, height) {
  const shift = 2; // bucket ≈4 levels per channel, merges antialiasing noise
  const counts = new Map();
  let transparent = false;
  const pixels = width * height;
  for (let i = 0; i < pixels; ++i) {
    const a = rgba[i * 4 + 3];
    if (a <= ONE_CLICK_TRANSPARENT_MAX) { transparent = true; continue; }
    const key = ((rgba[i * 4] >> shift) << 16)
      | ((rgba[i * 4 + 1] >> shift) << 8) | (rgba[i * 4 + 2] >> shift);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const threshold = Math.max(1, pixels * ONE_CLICK_DOMINANT_MIN_SHARE);
  let floor = transparent ? 1 : 0;
  for (const count of counts.values()) if (count >= threshold) ++floor;
  return Math.max(2, floor);
}

/**
 * Smallest joint palette (then fewest semi slots) whose reconstruction keeps
 * `targetQuality`. Candidates are powers of two and never smaller than the
 * dominant-colour floor; semi probes cover the default log2 rule plus a few
 * neighbours so the alpha budget is chosen, not guessed.
 */
function oneClickFindJoint(rgba, width, height, targetQuality, maxColors) {
  const dominantColorFloor = oneClickDominantColorFloor(rgba, width, height);
  // Palette search runs on a strided sample; the chosen size is rebuilt on the
  // full image once. Large images no longer re-quantize every candidate.
  const sampled = oneClickSampledView(rgba, width, height, true);
  const started = Date.now();
  const candidates = [];
  let best = null;
  let budgetExceeded = false;
  for (let n = 2; n <= maxColors; n *= 2) {
    if (n < dominantColorFloor) continue;
    const defaultSemi = Math.max(0, Math.floor(Math.log2(n / 8)));
    // Above 1024 entries the full probe grid is too expensive; the default
    // rule plus one neighbour is enough for the alpha budget at that scale.
    const probes = [...new Set(n >= 1024
      ? [defaultSemi, defaultSemi + 1]
      : [0, defaultSemi, defaultSemi + 1, defaultSemi + 2],
    )].filter((s) => s >= 0 && s < n).sort((a, b) => a - b);
    for (const semi of probes) {
      const built = buildJointPaletteLimited(sampled.rgba, sampled.width, sampled.height, {
        maxColors: Math.min(n, sampled.width * sampled.height),
        semiColorCount: semi,
        jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
        colorPaletteMethod: PALETTE_METHODS.SELECTIVE,
      });
      const quality = scoreQualitySampled({ width, height, rgba }, (i, out) => {
        const e = built.entries[built.indices[i / sampled.step]];
        out[0] = e[0]; out[1] = e[1]; out[2] = e[2]; out[3] = e[3];
      }, width, height, { step: sampled.step }).quality;
      candidates.push({ maxColors: n, semiColorCount: semi, quality });
      const candidate = { maxColors: n, semiColorCount: semi, quality };
      if (quality >= targetQuality) {
        return { candidate, candidates, dominantColorFloor, budgetExceeded };
      }
      if (!best || quality > best.quality ||
          (quality === best.quality && (n < best.maxColors ||
            (n === best.maxColors && semi < best.semiColorCount)))) best = candidate;
      if (Date.now() - started > ONE_CLICK_TIME_BUDGET_MS) { budgetExceeded = true; break; }
    }
    if (budgetExceeded) break;
  }
  return { candidate: best, candidates, dominantColorFloor, budgetExceeded };
}

function oneClickEncodeJoint(rgba, width, height, plan) {
  let best = null;
  // S8 is the joint-layer specialist; S0 can still win on tiny palettes.
  for (const scheme of [SCHEMES.ALPHA_PLANE_CTX, SCHEMES.NONE]) {
    const bytes = encodeVadg({
      width, height, rgba,
      colorModel: 0,
      colorDepth: 8,
      alphaDepth: 8,
      colorScheme: scheme,
      alphaScheme: 0,
      jointPalette: 2,
      jointColorPalette: plan.built.entries,
      jointIndices: plan.built.indices,
    });
    if (!best || bytes.length < best.bytes.length) best = { bytes, scheme };
  }
  return best;
}

/**
 * One-call transcode with a diagnostics object. No option is required; pass
 * `{quality, maxColors}` only when a different target is explicitly wanted.
 */
export function encodeVadgOneClickDetailed(input, width, height, options = {}) {
  const image = normalizeOneClickInput(input, width, height);
  const qualityTarget = options.quality === undefined
    ? ONE_CLICK_QUALITY
    : Math.max(0, Math.min(1, Number(options.quality) || 0));
  const maxColors = options.maxColors === undefined
    ? ONE_CLICK_MAX_COLORS
    : Math.max(2, Math.min(65536, Math.floor(Number(options.maxColors) || 2)));
  const stats = oneClickAlphaStats(image.rgba, image.width, image.height);

  if (stats.opaque) {
    // No alpha to carry: an RGB INDEXED palette is both smaller and sufficient.
    // Search its size against the same perceptual target used for joint palettes.
    const { candidate, candidates, dominantColorFloor } = oneClickFindRgb(
      image.rgba, image.width, image.height, qualityTarget, maxColors);
    const encoded = oneClickEncodeRgb(
      image.rgba, image.width, image.height, candidate, qualityTarget, maxColors);
    return {
      bytes: encoded.bytes,
      analysis: {
        paletteType: 'RGB', joint: false, opaque: true, hasSemi: false,
        targetQuality: qualityTarget,
        quality: encoded.quality,
        maxColors: encoded.paletteEntries,
        actualPaletteEntries: encoded.paletteEntries,
        dominantColorFloor,
        semiColorCount: 0,
        scheme: encoded.scheme,
        size: encoded.bytes.length,
      },
      candidates,
    };
  }

  const { candidate, candidates, dominantColorFloor, budgetExceeded } = oneClickFindJoint(
    image.rgba, image.width, image.height, qualityTarget, maxColors);
  // Rebuild on the full image. If the strided estimate was optimistic, grow
  // the palette on the full image until the target is really reached.
  let n = candidate.maxColors;
  let semi = candidate.semiColorCount;
  let built, quality, encoded;
  for (let attempt = 0; attempt < 4; ++attempt) {
    built = buildJointPaletteLimited(image.rgba, image.width, image.height, {
      maxColors: n,
      semiColorCount: semi,
      jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
      colorPaletteMethod: PALETTE_METHODS.SELECTIVE,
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
      paletteType: 'RGBA', joint: true, opaque: false, hasSemi: stats.semi,
      targetQuality: qualityTarget,
      quality,
      maxColors: n,
      dominantColorFloor,
      budgetExceeded,
      semiColorCount: semi,
      actualPaletteEntries: built.entries.length,
      // A monochrome image routes spare slots to alpha levels even when the
      // probe asks for zero, so report what the palette really contains.
      actualSemiEntries: built.entries
        .filter((e) => e[3] > ONE_CLICK_TRANSPARENT_MAX && e[3] < 255).length,
      maxError: built.maxError,
      scheme: encoded.scheme,
      size: encoded.bytes.length,
    },
    candidates,
  };
}

/** Convenience: just the encoded bytes. ImageData / RGBA arrays work directly. */
export function encodeVadgOneClick(input, width, height, options = {}) {
  return encodeVadgOneClickDetailed(input, width, height, options).bytes;
}
