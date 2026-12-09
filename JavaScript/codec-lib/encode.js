// Public encoder-facing API for the VADG JavaScript tools.
// Browser-only helpers (image files/URLs -> VADG bytes) plus the pure encoder.
import { VadgError } from './src/reader.js';
import {
  encodeVadg, encodeImageData, extractColorPalette, extractAlphaPalette,
  quantizeToPalette, quantizeAlphaToPalette, buildJointPalette,
  buildJointPaletteLimited,
  sortPaletteByLocality, SCHEMES, PALETTE_METHODS, JOINT_PALETTE_METHODS,
} from './src/encoder.js';
import {
  encodeVadgAuto, encodeVadgAutoDetailed, analyzeAutoOptions,
  encodeVadgOneClick, encodeVadgOneClickDetailed,
  depthForCount, countRgbColors, countAlphaLevels,
} from './src/auto.js';

export {
  encodeVadg, encodeImageData, extractColorPalette, extractAlphaPalette,
  quantizeToPalette, quantizeAlphaToPalette, buildJointPalette,
  buildJointPaletteLimited,
  sortPaletteByLocality, SCHEMES, PALETTE_METHODS, JOINT_PALETTE_METHODS, VadgError,
  encodeVadgAuto, encodeVadgAutoDetailed, analyzeAutoOptions,
  encodeVadgOneClick, encodeVadgOneClickDetailed,
  depthForCount, countRgbColors, countAlphaLevels,
};

// Pure quality scoring lives on the encoder side: it is used to pick encoding
// parameters. The decoder entry point only restores RGBA and exports no scorer.
export { scoreRgbaQuality, scoreRgbaQualityDetailed } from './src/quality.js';

/** Count distinct RGB colors, stopping once limit is reached. */
export function countUniqueColors(rgba, limit = 257) {
  const seen = new Set();
  for (let i = 0; i + 2 < rgba.length && seen.size < limit; i += 4) {
    seen.add((rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2]);
  }
  return seen.size;
}

async function loadImageSource(source) {
  if (typeof ImageBitmap !== 'undefined' && source instanceof ImageBitmap) return source;
  if (typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement) return source;
  if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) return source;
  if (source && source.data && source.width && source.height) return source;

  let blob = null;
  if (typeof source === 'string' || (typeof URL !== 'undefined' && source instanceof URL)) {
    if (typeof fetch !== 'function') throw new VadgError('fetch is not available');
    const response = await fetch(source);
    if (!response.ok) throw new VadgError(`fetch failed: HTTP ${response.status}`);
    blob = await response.blob();
  } else if (typeof Blob !== 'undefined' && source instanceof Blob) {
    blob = source;
  } else {
    throw new VadgError('expected an image File/Blob, URL, <img>, <canvas> or ImageData');
  }

  if (typeof createImageBitmap === 'function') return createImageBitmap(blob);
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    throw new VadgError('this environment cannot decode image files');
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => { URL.revokeObjectURL(url); resolve(image); };
    image.onerror = () => { URL.revokeObjectURL(url); reject(new VadgError('image decode failed')); };
    image.src = url;
  });
}

/**
 * Turn any browser image source into {width, height, rgba}.
 * Images larger than maxSize on either axis are downscaled proportionally.
 */
export async function imageToRgba(source, options = {}) {
  if (source && source.data && source.width && source.height) {
    return { width: source.width, height: source.height, rgba: source.data };
  }
  const image = await loadImageSource(source);
  const naturalWidth = image.width || image.naturalWidth;
  const naturalHeight = image.height || image.naturalHeight;
  if (!naturalWidth || !naturalHeight) throw new VadgError('image has no dimensions');
  const maxSize = options.maxSize || 4096;
  const scale = Math.min(1, maxSize / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(1, Math.floor(naturalWidth * scale));
  const height = Math.max(1, Math.floor(naturalHeight * scale));

  let canvas;
  if (typeof OffscreenCanvas !== 'undefined') canvas = new OffscreenCanvas(width, height);
  else if (typeof document !== 'undefined' && document.createElement) canvas = document.createElement('canvas');
  else throw new VadgError('no canvas available for image conversion');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new VadgError('2D canvas context is not available');
  context.drawImage(image, 0, 0, width, height);
  if (typeof image.close === 'function') image.close();
  return { width, height, rgba: context.getImageData(0, 0, width, height).data };
}

/** One-call conversion: an image File/Blob/URL becomes .vadg bytes. */
export async function imageToVadg(source, options = {}) {
  const image = await imageToRgba(source, options);
  const bytes = encodeImageData(image, options);
  if (options.returnImage) return { bytes, image };
  return bytes;
}

/** Convenience alias for image files selected by the user. */
export function imageFileToVadg(file, options = {}) {
  return imageToVadg(file, options);
}

/** Wrap encoded bytes in a Blob with a VADG MIME type. */
export function vadgBlob(bytes) {
  return new Blob([bytes], { type: 'image/x-vadg' });
}

/** Trigger a browser download of encoded bytes. */
export function downloadVadg(bytes, filename = 'image.vadg') {
  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new VadgError('downloadVadg requires a browser');
  }
  const url = URL.createObjectURL(vadgBlob(bytes));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
