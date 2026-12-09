// Public browser-facing API for the VADG JavaScript decoder.
// Decoding only restores pixels; quality scoring belongs to the encoder side.
import { decodeVadgCore } from './src/decoder.js';
import { VadgError } from './src/reader.js';

export { VadgError };

/**
 * Decode .vadg file bytes into raw RGBA pixels.
 * @param {ArrayBuffer|Uint8Array} input
 * @returns {{width:number,height:number,rgba:Uint8ClampedArray,colorModel:number,
 *            colorDepth:number,alphaDepth:number,colorScheme:number,alphaScheme:number,
 *            colorLossy:boolean,warnings:string[]}}
 */
export function decodeVadg(input) {
  return decodeVadgCore(input);
}

/** Decode a File / Blob selected by the user. */
export async function decodeVadgFile(file) {
  if (!file || typeof file.arrayBuffer !== 'function') throw new TypeError('expected a Blob or File');
  return decodeVadg(await file.arrayBuffer());
}

function resolveCanvas(target) {
  let canvas = target;
  if (typeof canvas === 'string') {
    if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
      throw new VadgError('a DOM document is required to resolve a canvas selector');
    }
    canvas = document.querySelector(canvas);
    if (!canvas) throw new VadgError(`canvas not found: ${target}`);
  }
  if (!canvas || typeof canvas.getContext !== 'function') {
    throw new VadgError('expected a <canvas> element or a CSS selector');
  }
  return canvas;
}

function paint(canvas, image) {
  if (typeof ImageData === 'undefined') {
    throw new VadgError('ImageData is not available in this environment');
  }
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d');
  if (!context) throw new VadgError('2D canvas context is not available');
  context.clearRect(0, 0, image.width, image.height);
  context.putImageData(new ImageData(image.rgba, image.width, image.height), 0, 0);
}

async function readSource(source, options) {
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return source;
  if (source && typeof source.arrayBuffer === 'function') return source.arrayBuffer();
  if (typeof source === 'string' || (typeof URL !== 'undefined' && source instanceof URL)) {
    const fetchImpl = options.fetch || (typeof fetch === 'function' ? fetch : null);
    if (!fetchImpl) throw new VadgError('fetch is not available; pass bytes instead of a URL');
    const response = await fetchImpl(source, options.fetchOptions);
    if (!response.ok) {
      throw new VadgError(`fetch failed: HTTP ${response.status} for ${source}`);
    }
    return response.arrayBuffer();
  }
  throw new VadgError('expected a URL string, Blob/File, ArrayBuffer or Uint8Array');
}

/**
 * One-call convenience API: fetch a .vadg URL, decode it and draw it into a canvas.
 * @param {HTMLCanvasElement|string} canvas  Canvas element or CSS selector such as '#view'.
 * @param {string|URL|Blob|ArrayBuffer|Uint8Array} url  URL or bytes of the .vadg file.
 * @param {{fetch?:Function, fetchOptions?:object}} [options]
 * @returns {Promise<object>} decoded image information (width, height, rgba, ...)
 */
export async function render(canvas, url, options = {}) {
  const target = resolveCanvas(canvas);
  const bytes = await readSource(url, options);
  const image = decodeVadg(bytes);
  paint(target, image);
  return image;
}

/**
 * Render every <canvas data-vadg-src="..."> inside root (document by default).
 * @returns {Promise<object[]>} decoded image information in document order
 */
export async function renderAll(root = typeof document !== 'undefined' ? document : undefined) {
  if (!root || typeof root.querySelectorAll !== 'function') {
    throw new VadgError('renderAll requires a DOM root');
  }
  const nodes = Array.from(root.querySelectorAll('canvas[data-vadg-src]'));
  return Promise.all(nodes.map((node) => render(node, node.dataset.vadgSrc)));
}

/** Decode into an ImageData object (browser only). */
export function decodeVadgToImageData(input) {
  const image = decodeVadg(input);
  if (typeof ImageData === 'undefined') throw new Error('ImageData is not available in this environment');
  return new ImageData(image.rgba, image.width, image.height);
}

/** Draw decoded pixels onto a canvas and return the canvas (browser only). */
export function drawVadgToCanvas(input, canvas) {
  let target = canvas;
  if (target == null) {
    if (typeof document === 'undefined' || typeof document.createElement !== 'function') {
      throw new VadgError('no canvas provided and document is not available');
    }
    target = document.createElement('canvas');
  } else {
    target = resolveCanvas(target);
  }
  const image = decodeVadg(input);
  paint(target, image);
  return target;
}

/** Convert .vadg bytes to a PNG Blob, for use with <img src=URL.createObjectURL(blob)>. */
export async function vadgToPngBlob(input) {
  const canvas = document.createElement('canvas');
  drawVadgToCanvas(input, canvas);
  if (typeof canvas.convertToBlob === 'function') return canvas.convertToBlob({ type: 'image/png' });
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png');
  });
}
