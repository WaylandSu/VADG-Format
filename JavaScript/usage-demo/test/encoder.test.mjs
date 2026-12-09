import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  encodeVadg, encodeImageData, countUniqueColors, extractColorPalette,
  extractAlphaPalette, sortPaletteByLocality, SCHEMES, PALETTE_METHODS,
} from '../../codec-lib/encode.js';
import { decodeVadg } from '../../codec-lib/index.js';
import { scaleDown, scaleUp } from '../../codec-lib/src/encoder.js';

function makeRgba(width, height, mode = 'few') {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const i = (y * width + x) * 4;
      if (mode === 'few') {
        rgba[i] = ((x % 4) * 64);
        rgba[i + 1] = ((y % 4) * 64);
        rgba[i + 2] = ((x + y) % 4) * 64;
        rgba[i + 3] = ((x + y) % 3) * 127;
      } else {
        rgba[i] = x * 4 % 256;
        rgba[i + 1] = y * 4 % 256;
        rgba[i + 2] = (x * 7 + y * 11) % 256;
        rgba[i + 3] = (x * 13 + y * 5) % 256;
      }
    }
  }
  return rgba;
}

function expectedDirect(rgba, colorDepth, alphaDepth) {
  const out = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    for (let c = 0; c < 3; ++c) out[i + c] = scaleUp(scaleDown(rgba[i + c], colorDepth), colorDepth);
    out[i + 3] = alphaDepth ? scaleUp(scaleDown(rgba[i + 3], alphaDepth), alphaDepth) : 255;
  }
  return out;
}

function assertPixels(actual, expected, label) {
  let first = -1, diff = 0;
  for (let i = 0; i < expected.length; ++i) {
    if (actual[i] !== expected[i]) { ++diff; if (first < 0) first = i; }
  }
  assert.equal(diff, 0, `${label}: ${diff} mismatches, first at ${first}`);
}

function readFilter(file, id) {
  let pos = (file[11] << 8) | file[12];
  while (pos + 9 <= file.length) {
    const len = (file[pos] << 24) | (file[pos + 1] << 16) | (file[pos + 2] << 8) | file[pos + 3];
    if (file[pos + 4] === id) return file[pos + 9 + (file[10] === 0 ? 6 : 0)];
    pos += 9 + len;
  }
  throw new Error(`layer chunk 0x${id.toString(16)} not found`);
}

test('DIRECT round-trip for every scheme', () => {
  const rgba = makeRgba(19, 13, 'few');
  for (const scheme of [SCHEMES.NONE]) {
    const file = encodeVadg({ width: 19, height: 13, rgba, colorModel: 1, colorDepth: 8, alphaDepth: 8, colorScheme: scheme, alphaScheme: scheme, });
    const image = decodeVadg(file);
    assert.equal(image.colorModel, 1);
    assert.equal(image.colorScheme, scheme);
    assertPixels(image.rgba, expectedDirect(rgba, 8, 8), `DIRECT scheme ${scheme}`);
  }
});

test('INDEXED round-trip with exact palette', () => {
  const rgba = makeRgba(19, 13, 'few');
  for (const scheme of [SCHEMES.NONE, SCHEMES.ALPHA_PLANE_CTX]) {
    const file = encodeVadg({ width: 19, height: 13, rgba, colorModel: 0, colorDepth: 8, alphaDepth: 4, colorScheme: scheme, alphaScheme: SCHEMES.ALPHA_PLANE_CTX, });
    const image = decodeVadg(file);
    assert.equal(image.colorModel, 0);
    const expected = new Uint8Array(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
      expected[i] = rgba[i]; expected[i + 1] = rgba[i + 1]; expected[i + 2] = rgba[i + 2];
      expected[i + 3] = scaleUp(scaleDown(rgba[i + 3], 4), 4);
    }
    assertPixels(image.rgba, expected, `INDEXED scheme ${scheme}`);
  }
  assert.throws(() => encodeVadg({ width: 2, height: 2, rgba: makeRgba(2, 2), colorModel: 0, colorScheme: 0x0A }), /unsupported scheme/);
  assert.throws(() => encodeVadg({ width: 2, height: 2, rgba: makeRgba(2, 2), colorModel: 0, colorScheme: 0x04 }), /unsupported scheme/);
});

test('INDEXED RGB layer round-trips with S0 / S8', () => {
  const width = 19, height = 13;
  const rgba = makeRgba(width, height, 'few');
  const expected = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    expected[i] = rgba[i]; expected[i + 1] = rgba[i + 1]; expected[i + 2] = rgba[i + 2];
    expected[i + 3] = 255;
  }
  for (const scheme of [SCHEMES.NONE, SCHEMES.ALPHA_PLANE_CTX]) {
    const file = encodeVadg({
      width, height, rgba, colorModel: 0, colorDepth: 8, alphaDepth: 0,
      colorScheme: scheme, alphaScheme: SCHEMES.NONE,
    });
    assert.equal(file[28], scheme, 'header color_scheme_id');
    if (scheme === SCHEMES.ALPHA_PLANE_CTX) assert.equal(readFilter(file, 0x01), 0, 'S8 requires filter 0');
    const image = decodeVadg(file);
    assert.equal(image.colorScheme, scheme);
    assertPixels(image.rgba, expected, `INDEXED RGB scheme ${scheme}`);
  }

  // Non-power-of-two palette (3 entries -> 2-bit indices) is also valid with S8.
  const small = new Uint8Array([
    255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 0, 0, 255,
  ]);
  const file = encodeVadg({
    width: 4, height: 1, rgba: small, colorModel: 0, colorDepth: 2, alphaDepth: 0,
    colorScheme: SCHEMES.ALPHA_PLANE_CTX,
  });
  assert.equal(file[13], 2, '3 palette entries derive 2-bit indices');
  assertPixels(decodeVadg(file).rgba, small, 'INDEXED RGB S8 with 3 entries');
});

test('S8 is rejected outside INDEXED models', () => {
  const rgba = makeRgba(4, 4, 'few');
  assert.throws(() => encodeVadg({
    width: 4, height: 4, rgba, colorModel: 1, colorDepth: 8, alphaDepth: 0,
    colorScheme: SCHEMES.ALPHA_PLANE_CTX,
  }), /S8 is INDEXED only/);
});

test('all palette methods produce exact-size palettes and decodable files', () => {
  const rgba = makeRgba(48, 32, 'many');
  const methods = [PALETTE_METHODS.ADAPTIVE, PALETTE_METHODS.SELECTIVE, PALETTE_METHODS.PERCEPTUAL, PALETTE_METHODS.DITHER];
  for (const method of methods) {
    const colorPalette = extractColorPalette(rgba, 48, 32, 4, method);
    const alphaPalette = extractAlphaPalette(rgba, 48, 32, 4, method);
    assert.equal(colorPalette.length, 16, `color palette size for method ${method}`);
    assert.equal(alphaPalette.length, 16, `alpha palette size for method ${method}`);
    const file = encodeVadg({
      width: 48, height: 32, rgba, colorModel: 0, colorDepth: 4, alphaDepth: 4,
      colorScheme: SCHEMES.ALPHA_PLANE_CTX, alphaScheme: SCHEMES.ALPHA_PLANE_CTX,
      colorPaletteMethod: method, alphaPaletteMethod: method,
    });
    const image = decodeVadg(file);
    assert.equal(image.width, 48);
    assert.ok(countUniqueColors(image.rgba) <= 16, `color count for method ${method}`);
  }
});

test('color palettes are ordered so similar colors are adjacent', () => {
  const rgba = makeRgba(48, 32, 'many');
  for (const method of [PALETTE_METHODS.ADAPTIVE, PALETTE_METHODS.SELECTIVE, PALETTE_METHODS.PERCEPTUAL, PALETTE_METHODS.DITHER]) {
    const palette = extractColorPalette(rgba, 48, 32, 6, method);
    assert.equal(palette.length, 64);
    assert.deepEqual(palette, sortPaletteByLocality(palette), `locality order for method ${method}`);
  }
});

test('INDEXED round-trips at every bit depth from 1 to 16', () => {
  const rgba = makeRgba(13, 9, 'many');
  for (let depth = 1; depth <= 16; ++depth) {
    const file = encodeVadg({
      width: 13, height: 9, rgba, colorModel: 0, colorDepth: depth, alphaDepth: 8,
      colorScheme: SCHEMES.ALPHA_PLANE_CTX,
      alphaScheme: SCHEMES.ALPHA_PLANE_CTX,
      colorPaletteMethod: PALETTE_METHODS.ADAPTIVE,
    });
    const image = decodeVadg(file);
    assert.equal(image.width, 13, `width at depth ${depth}`);
    assert.equal(image.height, 9, `height at depth ${depth}`);
    assert.ok(countUniqueColors(image.rgba, 65537) <= (1 << depth), `color count at depth ${depth}`);
  }
  const auto = encodeVadg({ width: 13, height: 9, rgba, colorModel: 0, colorDepth: 16, alphaDepth: 0 });
  assert.equal(decodeVadg(auto).colorScheme, SCHEMES.ALPHA_PLANE_CTX);
});

test('DIRECT depths 1/4/12/16 and alphaDepth=0', () => {
  const rgba = makeRgba(17, 11);
  for (const depth of [1, 4, 12, 16]) {
    const file = encodeVadg({ width: 17, height: 11, rgba, colorModel: 1, colorDepth: depth, alphaDepth: 0, colorScheme: SCHEMES.NONE, });
    const image = decodeVadg(file);
    assertPixels(image.rgba, expectedDirect(rgba, depth, 0), `depth ${depth}`);
  }
});

test('palette quantization never exceeds the configured color count', () => {
  const rgba = makeRgba(64, 64, 'many');
  const file = encodeVadg({ width: 64, height: 64, rgba, colorModel: 0, colorDepth: 8, alphaDepth: 8, colorScheme: SCHEMES.ALPHA_PLANE_CTX, alphaScheme: SCHEMES.ALPHA_PLANE_CTX });
  const image = decodeVadg(file);
  assert.equal(image.width, 64);
  assert.equal(image.height, 64);
  assert.ok(countUniqueColors(image.rgba) <= 256);
});

test('DIRECT S0 round-trip for payloads over 128 KiB', () => {
  const width = 512, height = 512;
  const rgba = makeRgba(width, height);
  const file = encodeVadg({ width, height, rgba, colorModel: 1, colorDepth: 8, alphaDepth: 8, colorScheme: SCHEMES.NONE, alphaScheme: SCHEMES.NONE });
  const image = decodeVadg(file);
  assertPixels(image.rgba, expectedDirect(rgba, 8, 8), 'large DIRECT S0');
});

test('encodeImageData picks the right model automatically', () => {
  const few = makeRgba(16, 16, 'few');
  const many = makeRgba(32, 32, 'many');
  assert.equal(decodeVadg(encodeImageData({ width: 16, height: 16, data: few })).colorModel, 0);
  assert.equal(decodeVadg(encodeImageData({ width: 32, height: 32, data: many })).colorModel, 1);
});

test('countUniqueColors respects its cap and rejects invalid options', () => {
  const rgba = makeRgba(32, 32, 'many');
  assert.equal(countUniqueColors(rgba, 10), 10);
  assert.throws(() => encodeVadg({ width: 4, height: 4, rgba, colorModel: 1, colorDepth: 32 }), /invalid colorDepth/);
  assert.throws(() => encodeVadg({ width: 4, height: 4, rgba, colorScheme: 0x09 }), /unsupported scheme/);
  assert.throws(() => encodeVadg({ width: 4, height: 4 }), /rgba buffer too short/);
});


test('compact LayerData uses None filter and no Stage descriptors', () => {
  const rgba = makeRgba(19, 13, 'few');
  for (const scheme of [SCHEMES.NONE]) {
    const file = encodeVadg({ width: 19, height: 13, rgba, colorModel: 1,
      colorDepth: 8, alphaDepth: 8, colorScheme: scheme, alphaScheme: scheme });
    assert.equal(file[10], 1, 'encoder writes v1.1');
    assert.equal(readFilter(file, 0x01), 0, `scheme ${scheme} color layer uses None`);
    assert.equal(readFilter(file, 0x03), 0, `scheme ${scheme} alpha layer uses None`);
    // No all-zero cspc chunk should be emitted.
    let pos = 36;
    while (pos + 9 <= file.length) {
      const len = (file[pos] << 24) | (file[pos + 1] << 16) | (file[pos + 2] << 8) | file[pos + 3];
      assert.notEqual(file[pos + 4], 0x80, 'default cspc chunk is omitted');
      pos += 9 + len;
    }
  }
  const indexed = encodeVadg({ width: 19, height: 13, rgba, colorModel: 0, colorDepth: 8,
    alphaDepth: 4, colorScheme: SCHEMES.ALPHA_PLANE_CTX, alphaScheme: SCHEMES.ALPHA_PLANE_CTX });
  assert.equal(readFilter(indexed, 0x01), 0);
  assert.equal(readFilter(indexed, 0x03), 0);
});


test('alphaDepth=0 removes the alpha layer in both models', () => {
  const rgba = makeRgba(19, 13, 'few');
  const chunks = (file) => {
    const ids = [];
    let pos = (file[11] << 8) | file[12];
    while (pos + 9 <= file.length) {
      const len = (file[pos] << 24) | (file[pos + 1] << 16) | (file[pos + 2] << 8) | file[pos + 3];
      ids.push(file[pos + 4]);
      pos += 9 + len;
    }
    return ids;
  };
  for (const colorModel of [0, 1]) {
    const scheme = colorModel ? SCHEMES.NONE : SCHEMES.ALPHA_PLANE_CTX;
    const withAlpha = encodeVadg({ width: 19, height: 13, rgba, colorModel, colorDepth: 8, alphaDepth: 8, colorScheme: scheme, alphaScheme: scheme });
    const noAlpha = encodeVadg({ width: 19, height: 13, rgba, colorModel, colorDepth: 8, alphaDepth: 0, colorScheme: scheme, alphaScheme: 0 });
    assert.equal(noAlpha[14], 0, `header alpha_depth=0 in model ${colorModel}`);
    assert.ok(!chunks(noAlpha).includes(0x02), `no ALF_PLT in model ${colorModel}`);
    assert.ok(!chunks(noAlpha).includes(0x03), `no ALF_LYR in model ${colorModel}`);
    assert.ok(chunks(withAlpha).includes(0x03), `alpha layer still written in model ${colorModel}`);
    assert.ok(noAlpha.length < withAlpha.length, `smaller file in model ${colorModel}`);
    const image = decodeVadg(noAlpha);
    assert.equal(image.alphaDepth, 0);
    assert.ok(image.rgba.every((v, i) => i % 4 !== 3 || v === 255), 'pixels are opaque without alpha layer');
  }
});

test('custom palettes can keep the order chosen in the viewer', () => {
  const rgba = new Uint8Array([255, 0, 0, 255]);
  const readChunk = (file, wantedId) => {
    let pos = (file[11] << 8) | file[12];
    while (pos + 9 <= file.length) {
      const len = (file[pos] << 24) | (file[pos + 1] << 16) | (file[pos + 2] << 8) | file[pos + 3];
      if (file[pos + 4] === wantedId) return Array.from(file.subarray(pos + 5, pos + 5 + len));
      pos += 9 + len;
    }
    throw new Error(`chunk 0x${wantedId.toString(16)} not found`);
  };
  const options = {
    width: 1, height: 1, rgba, colorModel: 0, colorDepth: 1, alphaDepth: 0,
    colorScheme: SCHEMES.NONE, colorPalette: [0x00FF00, 0xFF0000],
  };
  const preserved = readChunk(encodeVadg({ ...options, preservePaletteOrder: true }), 0x00);
  assert.deepEqual(preserved, [0, 255, 0, 255, 0, 0], 'RGB_PLT keeps caller order');
  const sorted = readChunk(encodeVadg(options), 0x00);
  assert.notDeepEqual(sorted, preserved, 'RGB_PLT is still locality-sorted by default');
  assert.deepEqual(Array.from(decodeVadg(encodeVadg({ ...options, preservePaletteOrder: true })).rgba.slice(0, 4)),
    [255, 0, 0, 255]);

  const alphaOptions = {
    width: 1, height: 1, rgba: new Uint8Array([10, 20, 30, 250]),
    colorModel: 0, colorDepth: 1, alphaDepth: 1,
    colorScheme: SCHEMES.NONE, alphaScheme: SCHEMES.ALPHA_PLANE_CTX,
    alphaPalette: [0, 255],
  };
  const alphaPlt = readChunk(encodeVadg(alphaOptions), 0x02);
  assert.deepEqual(alphaPlt, [0, 255], 'ALF_PLT uses the supplied gray levels');
  assert.deepEqual(Array.from(decodeVadg(encodeVadg(alphaOptions)).rgba.slice(0, 4)),
    [10, 20, 30, 255]);
});

test('viewer defaults independent palettes to Adaptive and offers RGB S8', () => {
  const html = readFileSync(new URL('../viewer/viewer.html', import.meta.url), 'utf8');
  const selectBlock = (id) => {
    const match = html.match(new RegExp(`<select id="${id}"[\\s\\S]*?</select>`));
    assert.ok(match, `viewer.html has #${id}`);
    return match[0];
  };
  for (const id of ['color-palette-method', 'alpha-palette-method']) {
    const block = selectBlock(id);
    assert.match(block, /<option value="0"[^>]*selected/, `${id} defaults to Adaptive`);
    assert.doesNotMatch(block, /<option value="1"[^>]*selected/, `${id} no longer defaults to Selective`);
  }
  assert.match(selectBlock('color-scheme'), /<option value="8">S8 位平面上下文<\/option>/);
  assert.doesNotMatch(selectBlock('color-scheme'), /<option value="4"/, 'S4 option removed from RGB scheme dropdown');

  const entry = readFileSync(new URL('../viewer/viewer-entry.js', import.meta.url), 'utf8');
  assert.doesNotMatch(entry, /useJoint \? 8 : 4/, 'viewer no longer falls back to S4');
});

test('editing one palette entry changes decoded pixels using that entry', () => {
  const base = {
    width: 1, height: 1, rgba: new Uint8Array([0, 0, 255, 255]),
    colorModel: 0, colorDepth: 2, alphaDepth: 0,
    colorScheme: SCHEMES.NONE, preservePaletteOrder: true,
  };
  const original = [0xFF0000, 0x00FF00, 0x0000FF, 0xFFFFFF];
  const decoded = decodeVadg(encodeVadg({ ...base, colorPalette: original }));
  assert.deepEqual(Array.from(decoded.rgba.slice(0, 3)), [0, 0, 255], 'source pixel uses the blue entry');
  assert.equal(decoded.colorIndices[0], 2, 'decoder exposes the palette index');
  const edited = original.slice();
  edited[2] = 0xFFFF00; // blue -> yellow, same slot
  const after = decodeVadg(encodeVadg({
    ...base, colorPalette: edited, colorIndices: decoded.colorIndices,
  }));
  assert.deepEqual(Array.from(after.rgba.slice(0, 3)), [255, 255, 0], 'edited slot is applied to the image');
});
