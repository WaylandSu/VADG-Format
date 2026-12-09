import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeVadg, render, renderAll, VadgError } from '../../codec-lib/index.js';
import { crc32 } from '../../codec-lib/src/reader.js';
import { encodeFixture, scaleDown, scaleUp } from './encode-fixtures.js';

const PALETTE = [
  [255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255],
  [0, 0, 0], [255, 255, 0], [255, 0, 255], [0, 255, 255],
  [128, 64, 32], [32, 64, 128], [200, 100, 50], [10, 20, 30],
  [90, 180, 70], [70, 90, 180], [180, 70, 90], [240, 240, 120],
];

function makeImage(width, height, pattern) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const p = (y * width + x) * 4;
      if (pattern === 'limited') {
        const c = PALETTE[(x * 3 + y * 5) % PALETTE.length];
        rgba[p] = c[0]; rgba[p + 1] = c[1]; rgba[p + 2] = c[2];
        rgba[p + 3] = ((x + y * 2) % 7 === 0) ? 64 : (((x + y) % 5 === 0) ? 128 : 255);
      } else if (pattern === 'gradient') {
        rgba[p] = Math.floor(x * 255 / (width - 1));
        rgba[p + 1] = Math.floor(y * 255 / (height - 1));
        rgba[p + 2] = Math.floor((x + y) * 255 / (width + height - 2));
        rgba[p + 3] = (x * 13 + y * 7) % 256;
      } else {
        rgba[p] = ((Math.floor(x / 4) * 37) % 256);
        rgba[p + 1] = ((Math.floor(y / 3) * 53) % 256);
        rgba[p + 2] = ((Math.floor(x / 4) + Math.floor(y / 3)) * 19) % 256;
        rgba[p + 3] = (x % 6 < 3) ? 0 : 255;
      }
    }
  }
  return rgba;
}

function expectedPixels(rgba, options) {
  const { colorModel = 0, colorDepth = 8, alphaDepth = 8 } = options;
  const out = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    if (colorModel === 1) {
      out[i] = scaleUp(scaleDown(rgba[i], colorDepth), colorDepth);
      out[i + 1] = scaleUp(scaleDown(rgba[i + 1], colorDepth), colorDepth);
      out[i + 2] = scaleUp(scaleDown(rgba[i + 2], colorDepth), colorDepth);
    } else {
      out[i] = rgba[i]; out[i + 1] = rgba[i + 1]; out[i + 2] = rgba[i + 2];
    }
    if (alphaDepth === 0) out[i + 3] = 255;
    else if (colorModel === 1) out[i + 3] = scaleUp(scaleDown(rgba[i + 3], alphaDepth), alphaDepth);
    else out[i + 3] = scaleUp(scaleDown(rgba[i + 3], alphaDepth), alphaDepth);
  }
  return out;
}

function assertPixels(actual, expected, label) {
  let diff = 0;
  let first = -1;
  for (let i = 0; i < expected.length; ++i) {
    if (actual[i] !== expected[i]) { ++diff; if (first < 0) first = i; }
  }
  assert.equal(diff, 0, `${label}: ${diff} byte mismatches, first at ${first}`);
}

test('S10 / algorithm 0x0A is rejected (removed from reference implementation)', () => {
  const bytes = encodeFixture({
    width: 2, height: 2, rgba: makeImage(2, 2, 'gradient'),
    colorModel: 1, colorDepth: 8, alphaDepth: 0,
    colorScheme: 0x00, alphaScheme: 0x00,
  });
  const patched = Uint8Array.from(bytes);
  patched[28] = 0x0A; // color_scheme_id
  const crc = crc32(patched, 0, 32);
  patched[32] = (crc >>> 24) & 0xFF;
  patched[33] = (crc >>> 16) & 0xFF;
  patched[34] = (crc >>> 8) & 0xFF;
  patched[35] = crc & 0xFF;
  assert.throws(() => decodeVadg(patched), /unsupported scheme id/);
});

test('S4 / algorithm 0x05 is rejected after removal from the format', () => {
  const bytes = encodeFixture({
    width: 2, height: 2, rgba: makeImage(2, 2, 'gradient'),
    colorModel: 0, colorDepth: 8, alphaDepth: 0,
    colorScheme: 0x08, alphaScheme: 0x00,
  });
  const patched = Uint8Array.from(bytes);
  patched[28] = 0x04; // color_scheme_id
  const crc = crc32(patched, 0, 32);
  patched[32] = (crc >>> 24) & 0xFF;
  patched[33] = (crc >>> 16) & 0xFF;
  patched[34] = (crc >>> 8) & 0xFF;
  patched[35] = crc & 0xFF;
  assert.throws(() => decodeVadg(patched), /unsupported scheme id/);
});

for (const scheme of [0x00]) {
  test(`DIRECT scheme 0x${scheme.toString(16).padStart(2, '0')} round-trip`, () => {
    const rgba = makeImage(17, 11, 'gradient');
    const options = {
      width: 17, height: 11, rgba, colorModel: 1,
      colorDepth: 8, alphaDepth: 8, colorScheme: scheme, alphaScheme: scheme,
      };
    const image = decodeVadg(encodeFixture(options));
    assertPixels(image.rgba, expectedPixels(rgba, options), `DIRECT 0x${scheme}`);
  });
}

for (const depth of [1, 4, 12, 16]) {
  test(`DIRECT depth ${depth} S0`, () => {
    const rgba = makeImage(17, 11, 'gradient');
    const options = {
      width: 17, height: 11, rgba, colorModel: 1,
      colorDepth: depth, alphaDepth: depth, colorScheme: 0x00, alphaScheme: 0x00,
      };
    const image = decodeVadg(encodeFixture(options));
    assertPixels(image.rgba, expectedPixels(rgba, options), `DIRECT depth ${depth}`);
  });
}

test('DIRECT with alpha_depth=0', () => {
  const rgba = makeImage(17, 11, 'gradient');
  const options = {
    width: 17, height: 11, rgba, colorModel: 1,
    colorDepth: 8, alphaDepth: 0, colorScheme: 0x00, };
  const image = decodeVadg(encodeFixture(options));
  assertPixels(image.rgba, expectedPixels(rgba, options), 'no alpha');
});

for (const scheme of [0x00, 0x08]) {
  test(`INDEXED color scheme 0x${scheme.toString(16).padStart(2, '0')}`, () => {
    const rgba = makeImage(17, 11, 'limited');
    const options = {
      width: 17, height: 11, rgba, colorModel: 0,
      colorDepth: 8, alphaDepth: 3, colorScheme: scheme, alphaScheme: 0x08,
      };
    const image = decodeVadg(encodeFixture(options));
    assertPixels(image.rgba, expectedPixels(rgba, options), `INDEXED color 0x${scheme}`);
  });
}

for (const scheme of [0x00, 0x08]) {
  test(`INDEXED alpha scheme 0x${scheme.toString(16).padStart(2, '0')}`, () => {
    const rgba = makeImage(17, 11, 'limited');
    const options = {
      width: 17, height: 11, rgba, colorModel: 0,
      colorDepth: 4, alphaDepth: 3, colorScheme: 0x08, alphaScheme: scheme,
      };
    const image = decodeVadg(encodeFixture(options));
    assertPixels(image.rgba, expectedPixels(rgba, options), `INDEXED alpha 0x${scheme}`);
  });
}

test('RGB S8 + alpha S8 combined (default UI combination)', () => {
  const rgba = makeImage(17, 11, 'limited');
  const options = {
    width: 17, height: 11, rgba, colorModel: 0,
    colorDepth: 8, alphaDepth: 3, colorScheme: 0x08, alphaScheme: 0x08,
    };
  const image = decodeVadg(encodeFixture(options));
  assertPixels(image.rgba, expectedPixels(rgba, options), 'S8+S8');
});

test('alpha-first layer order', () => {
  const rgba = makeImage(17, 11, 'limited');
  const options = {
    width: 17, height: 11, rgba, colorModel: 0,
    colorDepth: 4, alphaDepth: 8, colorScheme: 0x08, alphaScheme: 0x08,
    layerOrder: 1,
  };
  const image = decodeVadg(encodeFixture(options));
  assertPixels(image.rgba, expectedPixels(rgba, options), 'alpha-first');
});

test('rejects malformed inputs', () => {
  const valid = encodeFixture({
    width: 8, height: 8, rgba: makeImage(8, 8, 'gradient'), colorModel: 1,
    colorDepth: 8, alphaDepth: 8, colorScheme: 0x00, alphaScheme: 0x00,
  });
  assert.throws(() => decodeVadg(valid.subarray(0, 20)), /shorter than 36-byte header/);
  const badSignature = Uint8Array.from(valid);
  badSignature[0] ^= 0xFF;
  assert.throws(() => decodeVadg(badSignature), /bad signature/);
  const badCrc = Uint8Array.from(valid);
  badCrc[20] ^= 1;
  assert.throws(() => decodeVadg(badCrc), /header CRC mismatch/);
});

// --- one-call render(canvas, url) API -------------------------------------

function expectedSample() {
  const rgba = new Uint8Array(16 * 16 * 4);
  for (let i = 0; i < 256; ++i) {
    rgba[i * 4] = i % 251;
    rgba[i * 4 + 1] = Math.floor(i / 7) % 233;
    rgba[i * 4 + 2] = (i * 3) % 199;
    rgba[i * 4 + 3] = i < 128 ? 0 : 255;
  }
  return rgba;
}

// Build the render-API sample in-memory with S0 (DIRECT has no S4/S8) so the
// suite stays self-contained after the obsolete schemes were removed.
const SAMPLE_BYTES = encodeFixture({
  width: 16, height: 16, rgba: expectedSample(),
  colorModel: 1, colorDepth: 8, alphaDepth: 8,
  colorScheme: 0x00, alphaScheme: 0x00,
});
const SAMPLE_URL = `data:application/octet-stream;base64,${Buffer.from(SAMPLE_BYTES).toString('base64')}`;

function makeCanvas() {
  const canvas = {
    width: 0,
    height: 0,
    drawn: null,
    getContext(kind) {
      if (kind !== '2d') return null;
      return {
        clearRect() {},
        putImageData(data, x, y) { canvas.drawn = { data, x, y }; },
      };
    },
  };
  return canvas;
}

async function withFakeDom(run) {
  const prevImageData = globalThis.ImageData;
  const prevDocument = globalThis.document;
  globalThis.ImageData = class ImageData {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height; }
  };
  try {
    return await run();
  } finally {
    if (prevImageData === undefined) delete globalThis.ImageData;
    else globalThis.ImageData = prevImageData;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
}

test('render(canvas, url) fetches, decodes and draws in one call', async () => {
  await withFakeDom(async () => {
    const canvas = makeCanvas();
    const image = await render(canvas, SAMPLE_URL);
    assert.equal(image.width, 16);
    assert.equal(image.height, 16);
    assertPixels(image.rgba, expectedSample(), 'render');
    assert.equal(canvas.width, 16);
    assert.equal(canvas.height, 16);
    assert.equal(canvas.drawn.x, 0);
    assert.equal(canvas.drawn.y, 0);
    assertPixels(canvas.drawn.data.data, expectedSample(), 'rendered ImageData');
  });
});

test('render accepts a CSS selector and byte input', async () => {
  await withFakeDom(async () => {
    const canvas = makeCanvas();
    globalThis.document = { querySelector: (selector) => selector === '#view' ? canvas : null };
    const image = await render('#view', SAMPLE_BYTES);
    assertPixels(image.rgba, expectedSample(), 'selector render');
    assert.equal(canvas.drawn.data.width, 16);
    await assert.rejects(() => render('#missing', SAMPLE_URL), VadgError);
  });
});

test('renderAll handles canvas[data-vadg-src]', async () => {
  await withFakeDom(async () => {
    const first = makeCanvas();
    const second = makeCanvas();
    first.dataset = { vadgSrc: SAMPLE_URL };
    second.dataset = { vadgSrc: SAMPLE_URL };
    const root = { querySelectorAll: () => [first, second] };
    const images = await renderAll(root);
    assert.equal(images.length, 2);
    assert.ok(first.drawn && second.drawn);
    assertPixels(second.drawn.data.data, expectedSample(), 'renderAll second canvas');
    await assert.rejects(() => renderAll(null), VadgError);
  });
});

test('render reports bad canvas, HTTP errors and invalid file content', async () => {
  const canvas = makeCanvas();
  await assert.rejects(() => render(null, SAMPLE_URL), /expected a <canvas>/);
  await assert.rejects(() => render(canvas, SAMPLE_URL, {
    fetch: async () => ({ ok: false, status: 404, statusText: 'Not Found' }),
  }), /HTTP 404/);
  await assert.rejects(() => render(canvas, 'data:text/plain,bad'), VadgError);
});


// --- non-power-of-two palettes / header layout --------------------------

function chunkBytes(file, wantedId) {
  const hs = (file[11] << 8) | file[12];
  let pos = hs;
  while (pos + 9 <= file.length) {
    const len = (file[pos] << 24) | (file[pos + 1] << 16) | (file[pos + 2] << 8) | file[pos + 3];
    if (file[pos + 4] === wantedId) return file.subarray(pos + 5, pos + 5 + len);
    pos += 9 + len;
  }
  return null;
}

test('header is 36 bytes with no palette-count fields', () => {
  const rgba = makeImage(8, 8, 'limited');
  const file = encodeFixture({
    width: 8, height: 8, rgba, colorModel: 0,
    colorDepth: 4, alphaDepth: 3, colorScheme: 0x08, alphaScheme: 0x08,
  });
  assert.equal((file[11] << 8) | file[12], 36);
  assert.equal(file.length > 36, true);
  const image = decodeVadg(file);
  assertPixels(image.rgba, expectedPixels(rgba, { colorDepth: 4, alphaDepth: 3 }), '36-byte header');
});

test('non-power-of-two color palette uses actual entry count', () => {
  const rgba = new Uint8Array(4 * 4 * 4);
  const colors = [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 0], [255, 0, 255]];
  for (let i = 0; i < 16; ++i) {
    const c = colors[i % 5];
    rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = 255;
  }
  const file = encodeFixture({
    width: 4, height: 4, rgba, colorModel: 0,
    colorDepth: 4, alphaDepth: 0, colorScheme: 0x08, alphaScheme: 0,
  });
  assert.equal(file[13], 3, 'color_depth = ceil(log2(5))');
  assert.equal(chunkBytes(file, 0x00).length, 5 * 3, 'RGB_PLT has 5 entries');
  const image = decodeVadg(file);
  assertPixels(image.rgba, expectedPixels(rgba, { colorDepth: 4, alphaDepth: 0 }), '5-color palette');
});

test('non-power-of-two alpha palette uses actual entry count', () => {
  const rgba = new Uint8Array(8 * 1 * 4);
  const levels = [0, 64, 128, 192, 255];
  for (let i = 0; i < 8; ++i) {
    rgba[i * 4] = (i % 3) * 60; rgba[i * 4 + 1] = 20; rgba[i * 4 + 2] = 30;
    rgba[i * 4 + 3] = levels[i % 5];
  }
  const file = encodeFixture({
    width: 8, height: 1, rgba, colorModel: 0,
    colorDepth: 2, alphaDepth: 4, colorScheme: 0x08, alphaScheme: 0x08,
  });
  assert.equal(file[14], 3, 'alpha_depth = ceil(log2(5))');
  assert.equal(chunkBytes(file, 0x02).length, 5, 'ALF_PLT has 5 entries');
  const image = decodeVadg(file);
  assert.equal(image.alphaDepth, 3);
});

