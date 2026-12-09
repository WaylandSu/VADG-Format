// Independent reconstruction-quality scoring.
//
// A plain mean absolute RGB error is too forgiving for palette images: collapsing
// four large colour blocks into two greens still scores >0.9. The score here is
// a perceptual retained-fidelity measure: every sampled pixel is mapped to
// [0,1] from its CIE Lab colour difference (with alpha coverage taken into
// account), and the score is the average. A chunky wrong colour therefore
// contributes ~0 instead of being averaged away by nearby correct pixels.
//
// The same core is used by the one-click encoder's palette search, so the
// number shown in the viewer is exactly the number the search optimised.

const DEFAULT_TRANSPARENT_MAX = 8;
const DEFAULT_MAX_SAMPLES = 65536;
const DEFAULT_TOLERANCE = 32; // Lab ΔE at which a pixel counts as fully wrong
const DE_SCALE = 100 / 255;   // put an 8-bit alpha difference on the Lab scale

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
    throw new TypeError('expected ImageData-like object, RGBA typed array or ArrayBuffer');
  }
  if (!Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1)
    throw new TypeError('invalid image dimensions');
  if (!bytes || bytes.length < w * h * 4) throw new TypeError('RGBA buffer too short');
  return { width: w, height: h, rgba: bytes };
}

const XN = 0.95047, YN = 1, ZN = 1.08883;
const srgbToLinear = (v) => {
  const u = v / 255;
  return u <= 0.04045 ? u / 12.92 : Math.pow((u + 0.055) / 1.055, 2.4);
};
const labPivot = (v) => (v > 0.008856 ? Math.cbrt(v) : 7.787 * v + 16 / 116);

function rgbToLab(r, g, b, out) {
  const lr = srgbToLinear(r), lg = srgbToLinear(g), lb = srgbToLinear(b);
  const x = labPivot((lr * 0.4124 + lg * 0.3576 + lb * 0.1805) / XN);
  const y = labPivot((lr * 0.2126 + lg * 0.7152 + lb * 0.0722) / YN);
  const z = labPivot((lr * 0.0193 + lg * 0.1192 + lb * 0.9505) / ZN);
  out[0] = 116 * y - 16;
  out[1] = 500 * (x - y);
  out[2] = 200 * (y - z);
}

/**
 * Score against a reconstructed pixel supplied by `reconstructedAt(index, out)`.
 * The callback writes [r,g,b,a] into `out` (a reusable 4-byte scratch buffer),
 * which lets the palette search score candidates without allocating full images.
 */
export function scoreQualitySampled(original, reconstructedAt, width, height, options = {}) {
  const a = normalizePixels(original, width, height);
  if (typeof reconstructedAt !== 'function') throw new TypeError('expected a reconstruction callback');
  const cutoff = options.transparentCutoff === undefined
    ? DEFAULT_TRANSPARENT_MAX : options.transparentCutoff;
  const tolerance = options.tolerance === undefined
    ? DEFAULT_TOLERANCE : Math.max(1, Number(options.tolerance) || DEFAULT_TOLERANCE);
  const maxSamples = Math.max(1, options.maxSamples === undefined
    ? DEFAULT_MAX_SAMPLES : Math.floor(options.maxSamples));
  const pixels = a.width * a.height;
  // An explicit stride lets the auto encoder score against exactly the same
  // sampled pixels it used to build a candidate palette.
  const step = options.step === undefined
    ? Math.max(1, Math.floor(pixels / maxSamples))
    : Math.max(1, Math.floor(options.step));
  const scratch = new Uint8Array(4);
  const labA = new Float64Array(3), labB = new Float64Array(3);
  let fidelitySum = 0, errorSum = 0, count = 0, maxError = 0, samples = 0;

  for (let i = 0; i < pixels; i += step) {
    reconstructedAt(i, scratch);
    const srcAlpha = a.rgba[i * 4 + 3];
    let delta;
    if (srcAlpha <= cutoff) {
      // Fully transparent RGB is invisible; only the alpha mismatch counts.
      delta = Math.abs(srcAlpha - scratch[3]) * DE_SCALE;
      errorSum += Math.abs(srcAlpha - scratch[3]);
      ++count;
    } else {
      rgbToLab(a.rgba[i * 4], a.rgba[i * 4 + 1], a.rgba[i * 4 + 2], labA);
      rgbToLab(scratch[0], scratch[1], scratch[2], labB);
      const colourDelta = Math.hypot(
        labA[0] - labB[0], labA[1] - labB[1], labA[2] - labB[2]) * (srcAlpha / 255);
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
    totalPixels: pixels,
  };
}

/** Score in [0, 1]: 1 means every sampled pixel is perceptually identical. */
export function scoreRgbaQuality(original, reconstructed, width, height, options = {}) {
  const a = normalizePixels(original, width, height);
  const b = normalizePixels(reconstructed, width, height);
  if (a.width !== b.width || a.height !== b.height)
    throw new TypeError('original and reconstructed images have different dimensions');
  return scoreQualitySampled(a, (i, out) => {
    out[0] = b.rgba[i * 4];
    out[1] = b.rgba[i * 4 + 1];
    out[2] = b.rgba[i * 4 + 2];
    out[3] = b.rgba[i * 4 + 3];
  }, a.width, a.height, options).quality;
}

/** Same score plus raw mean/max error and sampling details. */
export function scoreRgbaQualityDetailed(original, reconstructed, width, height, options = {}) {
  const a = normalizePixels(original, width, height);
  const b = normalizePixels(reconstructed, width, height);
  if (a.width !== b.width || a.height !== b.height)
    throw new TypeError('original and reconstructed images have different dimensions');
  return scoreQualitySampled(a, (i, out) => {
    out[0] = b.rgba[i * 4];
    out[1] = b.rgba[i * 4 + 1];
    out[2] = b.rgba[i * 4 + 2];
    out[3] = b.rgba[i * 4 + 3];
  }, a.width, a.height, options);
}
