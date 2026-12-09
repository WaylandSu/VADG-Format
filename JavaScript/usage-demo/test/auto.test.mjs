import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeVadgAuto, encodeVadgAutoDetailed, analyzeAutoOptions,
  encodeVadgOneClick, encodeVadgOneClickDetailed,
  depthForCount, countRgbColors, countAlphaLevels,
  scoreRgbaQuality,
} from '../../codec-lib/encode.js';
import { decodeVadg } from '../../codec-lib/index.js';

function solid(w, h, r, g, b, a = 255) {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; ++i) {
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = a;
  }
  return rgba;
}

test('depthForCount picks the smallest bit depth', () => {
  assert.equal(depthForCount(1, 16), 0);
  assert.equal(depthForCount(2, 16), 1);
  assert.equal(depthForCount(216, 16), 8);
  assert.equal(depthForCount(256, 16), 8);
  assert.equal(depthForCount(257, 16), 9);
  assert.equal(depthForCount(70000, 16), 16); // capped
});

test('counts distinct RGB and alpha exactly', () => {
  const rgba = solid(4, 4, 10, 20, 30, 255);
  assert.equal(countRgbColors(rgba, 4, 4), 1);
  assert.equal(countAlphaLevels(rgba, 4, 4), 1);
  rgba[3] = 0;
  assert.equal(countRgbColors(rgba, 4, 4), 1); // transparent pixel ignored
  assert.equal(countAlphaLevels(rgba, 4, 4), 2);
});

test('fully opaque single color drops the alpha layer', () => {
  const rgba = solid(32, 32, 200, 30, 40);
  const r = encodeVadgAutoDetailed({ width: 32, height: 32, rgba });
  assert.equal(r.analysis.colorDepth, 0);
  assert.equal(r.analysis.alphaDepth, 0);
  const img = decodeVadg(r.bytes);
  assert.equal(img.width, 32);
  assert.equal(img.alphaDepth, 0);
  for (let i = 0; i < img.rgba.length; i += 4) {
    assert.equal(img.rgba[i], 200);
    assert.equal(img.rgba[i + 1], 30);
    assert.equal(img.rgba[i + 2], 40);
    assert.equal(img.rgba[i + 3], 255);
  }
});

test('216 colors select an 8-bit palette', () => {
  const rgba = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; ++y) for (let x = 0; x < 64; ++x) {
    const i = (y * 64 + x) * 4;
    rgba[i] = Math.floor(x / 64 * 6) * 42;
    rgba[i + 1] = Math.floor(y / 64 * 6) * 42;
    rgba[i + 2] = ((x * 6 + y) % 6) * 42;
    rgba[i + 3] = 255;
  }
  const a = analyzeAutoOptions({ width: 64, height: 64, rgba });
  assert.equal(a.analysis.rawColors, 216);
  assert.equal(a.colorDepth, 8);
  const img = decodeVadg(encodeVadgAuto({ width: 64, height: 64, rgba }));
  assert.equal(img.width, 64);
  assert.equal(img.warnings.length, 0);
});

test('near-identical colors are clustered into a smaller palette', () => {
  const rgba = new Uint8Array(48 * 48 * 4);
  for (let y = 0; y < 48; ++y) for (let x = 0; x < 48; ++x) {
    const i = (y * 48 + x) * 4;
    const base = (x + y) % 9;
    rgba[i] = 100 + base;
    rgba[i + 1] = 150 + (base % 3);
    rgba[i + 2] = 200 + (base % 2);
    rgba[i + 3] = 255;
  }
  const a = analyzeAutoOptions({ width: 48, height: 48, rgba });
  assert.equal(a.analysis.rawColors, 9);
  assert.ok(a.analysis.clusteredColors < a.analysis.rawColors,
    'clustering should merge very close colors');
});

test('auto output is deterministic and is the smallest candidate', () => {
  const rgba = solid(32, 32, 0, 0, 0, 255);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = (i / 4) % 256;
    rgba[i + 1] = ((i / 4) * 3) % 256;
    rgba[i + 2] = 128;
  }
  const a = encodeVadgAutoDetailed({ width: 32, height: 32, rgba });
  const b = encodeVadgAutoDetailed({ width: 32, height: 32, rgba });
  assert.deepEqual(a.bytes, b.bytes, 'auto encoding must be deterministic');
  const smallest = Math.min(...a.candidates.map((c) => c.size));
  assert.equal(a.bytes.length, smallest, 'auto must pick the smallest scheme');
});

test('binary alpha is encoded with a 1-bit alpha layer', () => {
  const rgba = new Uint8Array(32 * 32 * 4);
  for (let i = 0; i < 32 * 32; ++i) {
    rgba[i * 4] = (i % 3) * 90;
    rgba[i * 4 + 1] = 40;
    rgba[i * 4 + 2] = 200;
    rgba[i * 4 + 3] = i % 5 === 0 ? 0 : 255;
  }
  const r = encodeVadgAutoDetailed({ width: 32, height: 32, rgba });
  assert.equal(r.analysis.alphaDepth, 1);
  const img = decodeVadg(r.bytes);
  assert.equal(img.width, 32);
});

test('one-click transcode picks an RGB palette for opaque images', () => {
  const rgba = solid(16, 16, 12, 34, 56);
  const detailed = encodeVadgOneClickDetailed({ data: rgba, width: 16, height: 16 });
  assert.equal(detailed.analysis.paletteType, 'RGB');
  assert.equal(detailed.analysis.joint, false);
  assert.equal(detailed.bytes[19] & 0x20, 0, 'no joint-palette flag');
  assert.ok(detailed.analysis.quality >= 0.8);
  assert.deepEqual(encodeVadgOneClick({ data: rgba, width: 16, height: 16 }), detailed.bytes,
    'the convenience wrapper returns the same bytes');
  const img = decodeVadg(detailed.bytes);
  assert.equal(img.alphaDepth, 0);
  assert.equal(img.rgba[0], 12);
});

test('one-click transcode picks a joint RGBA palette and keeps 92.5% quality', () => {
  const width = 32, height = 32;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; ++i) {
    const x = i % width, y = Math.floor(i / width);
    rgba[i * 4] = (x * 8) & 255;
    rgba[i * 4 + 1] = (y * 8) & 255;
    rgba[i * 4 + 2] = ((x + y) * 4) & 255;
    rgba[i * 4 + 3] = i % 7 === 0 ? 128 : 255;
  }
  const r = encodeVadgOneClickDetailed({ width, height, rgba });
  assert.equal(r.analysis.paletteType, 'RGBA');
  assert.equal(r.analysis.joint, true);
  assert.ok(r.bytes[19] & 0x20, 'joint-palette flag set');
  assert.equal(r.analysis.targetQuality, 0.925, 'default target is 92.5%');
  assert.ok(r.analysis.quality >= 0.925, `quality was ${r.analysis.quality}`);
  assert.ok(r.analysis.maxColors >= 2 && r.analysis.maxColors <= 4096);
  assert.equal(r.analysis.maxColors & (r.analysis.maxColors - 1), 0, 'N is a power of two');
  const relaxed = encodeVadgOneClickDetailed({ width, height, rgba }, undefined, undefined, { quality: 0.8 });
  assert.ok(relaxed.analysis.maxColors < r.analysis.maxColors,
    'the higher default target must not pick a smaller palette');
  const img = decodeVadg(r.bytes);
  assert.equal(img.width, width);
  assert.equal(img.height, height);
  assert.equal(img.alphaDepth, 0);
  assert.deepEqual(encodeVadgOneClickDetailed({ width, height, rgba }).bytes, r.bytes,
    'one-click encoding is deterministic');
});

test('one-click transcode expands 3-byte RGB input to opaque RGBA', () => {
  const width = 8, height = 8;
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0; i < width * height; ++i) {
    rgb[i * 3] = 180; rgb[i * 3 + 1] = 40; rgb[i * 3 + 2] = 90;
  }
  const r = encodeVadgOneClickDetailed(rgb, width, height);
  assert.equal(r.analysis.paletteType, 'RGB');
  const img = decodeVadg(r.bytes);
  assert.equal(img.rgba[3], 255);
  assert.equal(img.rgba[0], 180);
});

test('one-click quality target reserves semi slots when alpha detail matters', () => {
  const width = 32, height = 32;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; ++i) {
    rgba[i * 4] = 100; rgba[i * 4 + 1] = 150; rgba[i * 4 + 2] = 200;
    rgba[i * 4 + 3] = Math.floor((i % 256) * 255 / 255);
  }
  const modest = encodeVadgOneClickDetailed({ width, height, rgba }, undefined, undefined, { quality: 0.8 });
  const strict = encodeVadgOneClickDetailed({ width, height, rgba }, undefined, undefined, { quality: 0.99 });
  assert.ok(strict.analysis.maxColors >= modest.analysis.maxColors,
    'a stricter target must not use a smaller palette');
  assert.ok(strict.analysis.quality >= modest.analysis.quality);
  assert.ok(strict.analysis.actualSemiEntries > 0, 'alpha gradient needs semi entries');
});

test('one-click keeps dominant flat regions instead of collapsing to 2 colours', () => {
  const width = 64, height = 64;
  const rgba = new Uint8Array(width * height * 4);
  const greens = [[116, 216, 0, 255], [93, 173, 0, 255], [255, 255, 255, 255], [0, 0, 0, 0]];
  for (let i = 0; i < width * height; ++i) {
    const c = i < 1200 ? greens[0] : i < 2300 ? greens[1]
      : i < 2540 ? greens[2] : i < 3290 ? greens[3]
        : (i % 2 ? greens[0] : greens[1]);
    rgba.set(c, i * 4);
  }
  const source = { width, height, rgba };
  const r = encodeVadgOneClickDetailed(source);
  assert.equal(r.analysis.dominantColorFloor, 4);
  assert.ok(r.analysis.maxColors >= 4, `palette collapsed to N=${r.analysis.maxColors}`);
  assert.ok(r.analysis.quality >= 0.8);
  const decoded = decodeVadg(r.bytes);
  const keys = decoded.colorPalette.map(([red, g, b]) => `${red},${g},${b}`);
  assert.ok(keys.includes('116,216,0'), 'large green block preserved');
  assert.ok(keys.includes('93,173,0'), 'second large green block preserved');
  assert.ok(keys.includes('255,255,255'), 'white block preserved');
  assert.equal(scoreRgbaQuality(source, decoded), r.analysis.quality);
});

test('one-click stays responsive on a photo-sized opaque image', () => {
  const width = 480, height = 320;
  const rgba = new Uint8Array(width * height * 4);
  let seed = 12345;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed >>> 24; };
  for (let i = 0; i < width * height; ++i) {
    rgba[i * 4] = random(); rgba[i * 4 + 1] = random(); rgba[i * 4 + 2] = random();
    rgba[i * 4 + 3] = 255;
  }
  const started = Date.now();
  const r = encodeVadgOneClickDetailed({ width, height, rgba });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 20000, `one-click took ${elapsed}ms on a photo-sized image`);
  assert.equal(r.analysis.paletteType, 'RGB');
  assert.equal(r.analysis.maxColors, r.analysis.actualPaletteEntries);
  assert.ok(r.analysis.maxColors <= 4096);
  assert.equal(decodeVadg(r.bytes).width, width);
});

test('one-click planned quality agrees with the standalone scorer on lossless input', () => {
  const source = { width: 16, height: 16, rgba: solid(16, 16, 33, 77, 121) };
  const detailed = encodeVadgOneClickDetailed(source);
  assert.equal(detailed.analysis.quality, 1);
  assert.equal(scoreRgbaQuality(source, decodeVadg(detailed.bytes)), 1,
    'the viewer quality badge uses the same definition as the one-click target');
});
