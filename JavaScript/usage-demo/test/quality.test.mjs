import test from 'node:test';
import assert from 'node:assert/strict';
import {
  scoreRgbaQuality, scoreRgbaQualityDetailed, encodeVadgOneClick,
} from '../../codec-lib/encode.js';
import { decodeVadg } from '../../codec-lib/index.js';
import * as decodeApi from '../../codec-lib/index.js';

function filled(w, h, r, g, b, a = 255) {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; ++i) {
    rgba[i * 4] = r; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = b; rgba[i * 4 + 3] = a;
  }
  return rgba;
}

test('scoreRgbaQuality: identical pixels score 1 with zero error', () => {
  const original = filled(8, 8, 40, 90, 200);
  const detailed = scoreRgbaQualityDetailed(original, original.slice(), 8, 8);
  assert.equal(detailed.quality, 1);
  assert.equal(detailed.mae, 0);
  assert.equal(detailed.maxError, 0);
  assert.equal(detailed.totalPixels, 64);
  assert.equal(scoreRgbaQuality(original, original.slice(), 8, 8), 1);
});

test('scoreRgbaQuality: a large colour shift is penalised much harder than MAE', () => {
  const original = filled(4, 4, 100, 100, 100, 255);
  const shifted = filled(4, 4, 151, 151, 151, 204); // +51 on every channel
  const tiny = filled(4, 4, 102, 100, 100, 255);
  const detailed = scoreRgbaQualityDetailed(original, shifted, 4, 4);
  assert.equal(detailed.mae, 51, 'raw MAE stays available as a diagnostic');
  const score = scoreRgbaQuality(original, shifted, 4, 4);
  assert.ok(score < 0.5, `a clearly different colour must not score near 1 (got ${score})`);
  assert.ok(scoreRgbaQuality(original, tiny, 4, 4) > 0.95,
    'a barely visible difference should stay close to perfect');
});

test('scoreRgbaQuality: fully transparent RGB is invisible, only alpha counts', () => {
  const original = new Uint8Array(4 * 4 * 4);
  const reconstructed = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; ++i) {
    original[i * 4 + 3] = 0;
    reconstructed[i * 4] = 255;
    reconstructed[i * 4 + 1] = 7;
    reconstructed[i * 4 + 2] = 3;
    reconstructed[i * 4 + 3] = 0;
  }
  assert.equal(scoreRgbaQuality(original, reconstructed, 4, 4), 1);
  for (let i = 0; i < 16; ++i) reconstructed[i * 4 + 3] = 10;
  assert.ok(scoreRgbaQuality(original, reconstructed, 4, 4) > 0.85);
});

test('scoreRgbaQuality: accepts image-like objects and rejects mismatched sizes', () => {
  const rgba = filled(4, 4, 1, 2, 3);
  assert.equal(scoreRgbaQuality({ data: rgba, width: 4, height: 4 }, { rgba, width: 4, height: 4 }), 1);
  assert.throws(() => scoreRgbaQuality(rgba, filled(8, 8, 1, 2, 3), null, null), TypeError);
  assert.throws(() => scoreRgbaQuality(rgba, rgba, 4, 5), TypeError);
});

test('decoder entry restores RGBA only and exports no quality scorer', () => {
  for (const name of [
    'scoreRgbaQuality', 'scoreRgbaQualityDetailed',
    'scoreVadgQuality', 'scoreVadgQualityDetailed',
  ]) {
    assert.equal(decodeApi[name], undefined, `${name} must not be exported by the decoder`);
  }
});

test('a decoded image can still be scored with the encoder-side scorer', () => {
  const w = 16, h = 16;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; ++i) {
    rgba[i * 4] = (i % w) * 16;
    rgba[i * 4 + 1] = ((i / w) | 0) * 16;
    rgba[i * 4 + 2] = 128;
    rgba[i * 4 + 3] = 255;
  }
  const source = { width: w, height: h, rgba };
  const bytes = encodeVadgOneClick(source);
  const image = decodeVadg(bytes);
  assert.equal(image.width, w);
  assert.equal(image.height, h);
  assert.equal(image.rgba.length, rgba.length);
  const expected = scoreRgbaQuality(source, image);
  assert.ok(expected > 0 && expected <= 1);
});

test('encoder-side detailed scorer reports sampling details for decoded pixels', () => {
  const source = { width: 8, height: 8, rgba: filled(8, 8, 10, 20, 30) };
  const bytes = encodeVadgOneClick(source);
  const detailed = scoreRgbaQualityDetailed(source, decodeVadg(bytes));
  assert.equal(detailed.totalPixels, 64);
  assert.ok(detailed.samples > 0 && detailed.samples <= 64);
  assert.ok(detailed.maxError >= detailed.mae);
});
