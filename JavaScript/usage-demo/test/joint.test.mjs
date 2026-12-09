import test from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeVadg, buildJointPalette, buildJointPaletteLimited, sortPaletteByLocality,
  sortJointPaletteByLocality, JOINT_PALETTE_METHODS,
} from '../../codec-lib/src/encoder.js';
import { crc32 } from '../../codec-lib/src/reader.js';
import { decodeVadg } from '../../codec-lib/index.js';
import { encodeVadgAutoDetailed } from '../../codec-lib/src/auto.js';

// UI/LOGO-like image: a few flat colors, each used with only one or two alpha
// levels (transparent backdrop, opaque interior, antialiased edges).
function uiImage(width = 48, height = 48) {
  const combos = [
    [220, 40, 40, 0], [220, 40, 40, 255],
    [40, 90, 220, 32], [40, 90, 220, 224],
    [250, 220, 60, 64], [250, 220, 60, 192],
    [30, 30, 30, 96], [30, 30, 30, 160],
  ];
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const i = (y * width + x) * 4;
      const c = combos[(x + y) % combos.length];
      rgba[i] = c[0]; rgba[i + 1] = c[1]; rgba[i + 2] = c[2]; rgba[i + 3] = c[3];
    }
  }
  return rgba;
}

function options(rgba, width, height) {
  return {
    width, height, rgba, colorModel: 0, colorDepth: 3, alphaDepth: 4,
    colorScheme: 8, alphaScheme: 8,
  };
}

function patchHeader(file, changes) {
  const out = Uint8Array.from(file);
  for (const [offset, value] of Object.entries(changes)) out[Number(offset)] = value;
  const crc = crc32(out, 0, 32) >>> 0;
  for (let i = 0; i < 4; ++i) out[32 + i] = (crc >>> (24 - 8 * i)) & 0xFF;
  return out;
}

function chunkIds(file) {
  const ids = [];
  let pos = 36;
  while (pos + 9 <= file.length) {
    const length = (file[pos] << 24) | (file[pos + 1] << 16) | (file[pos + 2] << 8) | file[pos + 3];
    ids.push(file[pos + 4]);
    pos += 9 + length;
  }
  return ids;
}

function assertSamePixels(actual, expected, label) {
  let diff = 0;
  for (let i = 0; i < expected.length; ++i) if (actual[i] !== expected[i]) ++diff;
  assert.equal(diff, 0, `${label}: ${diff} pixel bytes differ`);
}

test('joint palette: flag, chunks and pixel-identical decode', () => {
  const width = 48, height = 48, rgba = uiImage(width, height);
  const dual = encodeVadg({ ...options(rgba, width, height), jointPalette: false });
  const joint = encodeVadg({ ...options(rgba, width, height), jointPalette: true });
  assert.equal(dual[19] & 0x20, 0, 'dual file has no bit5');
  assert.notEqual(joint[19] & 0x20, 0, 'joint file sets bit5');
  assert.equal(joint[15], 1, 'joint file uses RGBA8 palette entries');
  assert.equal(joint[14], 0, 'joint file has alpha_depth=0');
  assert.equal(joint[29], 0, 'joint file has alpha scheme S0');
  assert.ok(chunkIds(joint).includes(0x00), 'RGB_PLT present');
  assert.ok(chunkIds(joint).includes(0x01), 'RGB_LYR present');
  assert.ok(!chunkIds(joint).includes(0x02), 'no ALF_PLT');
  assert.ok(!chunkIds(joint).includes(0x03), 'no ALF_LYR');
  const d = decodeVadg(dual), j = decodeVadg(joint);
  assert.equal(j.jointPalette, true);
  assert.ok(j.colorPalette.length <= (1 << j.colorDepth));
  assertSamePixels(j.rgba, d.rgba, 'joint vs dual');
});

test('joint palette: auto mode keeps the smaller candidate', () => {
  const width = 48, height = 48, rgba = uiImage(width, height);
  const dual = encodeVadg({ ...options(rgba, width, height), jointPalette: false });
  const auto = encodeVadg({ ...options(rgba, width, height), jointPalette: 'auto' });
  assert.notEqual(auto[19] & 0x20, 0, 'UI image selects the joint palette');
  assert.ok(auto.length < dual.length, `auto ${auto.length} < dual ${dual.length}`);
  assertSamePixels(decodeVadg(auto).rgba, decodeVadg(dual).rgba, 'auto vs dual');

  const result = encodeVadgAutoDetailed({ width, height, rgba });
  assert.equal(result.analysis.jointPalette, true);
  assert.equal(result.bytes.length, Math.min(...result.candidates.map((c) => c.size)));
});

test('joint palette: caller-supplied RGBA entries round-trip exactly', () => {
  const width = 32, height = 32, rgba = uiImage(width, height);
  const built = buildJointPalette(rgba, width, height, { colorDepth: 3, alphaDepth: 4 });
  assert.ok(built.entries.length >= 1);
  assert.equal(built.indices.length, width * height);
  assert.ok(built.entries.every((entry) => entry.length === 4));
  // Simulate the viewer editing one slot's RGB and Alpha.
  const edited = built.entries.map((entry) => [...entry]);
  edited[0] = [12, 34, 56, 77];
  const file = encodeVadg({
    ...options(rgba, width, height), jointPalette: true,
    jointColorPalette: edited, jointIndices: built.indices,
  });
  assert.notEqual(file[19] & 0x20, 0, 'bit5 set');
  const image = decodeVadg(file);
  assert.deepEqual(image.colorPalette[0], edited[0], 'edited RGBA slot preserved');
  assert.equal(image.colorPalette.length, edited.length);
  assert.ok(image.colorPalette.some(([, , , a]) => a > 0 && a < 255), 'semi-transparent entry survives');
});

test('joint palette: rejected invalid header combinations', () => {
  const width = 48, height = 48, rgba = uiImage(width, height);
  const joint = encodeVadg({ ...options(rgba, width, height), jointPalette: true });
  const dual = encodeVadg({ ...options(rgba, width, height), jointPalette: false });

  assert.throws(() => decodeVadg(patchHeader(joint, { 14: 2 })),
    /JOINT_PALETTE requires alpha_depth=0/);
  assert.throws(() => decodeVadg(patchHeader(dual, { 19: dual[19] | 0x20 })),
    /JOINT_PALETTE requires alpha_depth=0/);
  assert.throws(() => decodeVadg(patchHeader(joint, { 15: 0 })),
    /JOINT_PALETTE requires an alpha-bearing color_format/);
  assert.throws(() => decodeVadg(patchHeader(joint, { 29: 4 })),
    /JOINT_PALETTE requires alpha scheme S0/);
  // S8 is now legal on a normal dual-palette color layer as well.
  const dualS8 = encodeVadg({
    ...options(rgba, width, height), colorScheme: 8, jointPalette: false,
  });
  assert.equal(dualS8[28], 8, 'dual color layer keeps S8 in the header');
  assert.deepEqual(decodeVadg(dualS8).rgba, decodeVadg(dual).rgba,
    'dual S8 decodes to the same pixels as S0');
});

test('joint palette: single-color image keeps S8 on the joint layer', () => {
  // A flat icon: one RGB color (black) with many alpha levels. Palette
  // clustering collapses the dual color layer to depth=0, which must force S0
  // only on the dual layer. The joint layer still has its own 8-bit index
  // matrix and must honor S8; otherwise it falls back to raw S0 and balloons
  // (e.g. 512x512: ~263 KB instead of ~2.8 KB).
  const width = 64, height = 64;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; ++i) rgba[i * 4 + 3] = (i * 7) & 0xFF;
  const dual = encodeVadg({ ...options(rgba, width, height), colorDepth: 8, alphaDepth: 8, jointPalette: false });
  const joint = encodeVadg({ ...options(rgba, width, height), colorDepth: 8, alphaDepth: 8, colorScheme: 8, jointPalette: true });
  assert.equal(dual[13], 0, 'dual color layer collapses to depth 0');
  assert.equal(dual[28], 0, 'dual color scheme forced to S0');
  assert.ok(joint[13] > 0, 'joint layer keeps its own index depth');
  assert.equal(joint[28], 8, 'joint layer keeps S8 (not overwritten by dual S0)');
  assert.ok(joint.length < 8000, `joint ${joint.length} stays compact with S8`);
  assertSamePixels(decodeVadg(joint).rgba, decodeVadg(dual).rgba, 'single-color joint vs dual');
});

test('joint palette: color layer accepts S0 / S8 with identical pixels', () => {
  const width = 48, height = 48, rgba = uiImage(width, height);
  const dualPixels = decodeVadg(encodeVadg({ ...options(rgba, width, height), jointPalette: false })).rgba;
  for (const scheme of [0, 8]) {
    const file = encodeVadg({ ...options(rgba, width, height), colorScheme: scheme, jointPalette: true });
    assert.notEqual(file[19] & 0x20, 0, `scheme ${scheme}: bit5 set`);
    assert.equal(file[28], scheme, `scheme ${scheme}: header colorScheme`);
    const image = decodeVadg(file);
    assert.equal(image.jointPalette, true);
    assertSamePixels(image.rgba, dualPixels, `scheme ${scheme} vs dual`);
  }
});

test('limited joint palette: N cap, transparent collapse and derived depth', () => {
  const width = 40, height = 40;
  const rgba = new Uint8Array(width * height * 4);
  // One visible color, many alpha levels, plus a fully transparent block.
  for (let i = 0; i < width * height; ++i) {
    rgba[i * 4] = 210; rgba[i * 4 + 1] = 60; rgba[i * 4 + 2] = 60;
    rgba[i * 4 + 3] = i < 300 ? 0 : (i * 9) & 0xFF;
  }
  let prevErrors = Infinity;
  for (const N of [2, 4, 8, 16]) {
    const built = buildJointPaletteLimited(rgba, width, height, { maxColors: N, alphaLevels: 6 });
    assert.ok(built.entries.length >= 1 && built.entries.length <= N,
      `N=${N}: palette ${built.entries.length} within cap`);
    assert.equal(built.indices.length, width * height);
    // Transparent pixels collapse into exactly one alpha=0 entry.
    assert.equal(built.entries.filter((e) => e[3] === 0).length, 1);
    // A monochrome image has no RGB variety to spend slots on, so its spare
    // slots become extra data-driven alpha levels (capped by N), otherwise
    // the 4..8 alphaLevels cap applies.
    const nonZero = new Set(built.entries.map((e) => e[3]).filter((a) => a !== 0));
    assert.ok(nonZero.size <= Math.max(8, N - 1), `N=${N}: alpha levels <= max(8, N-1)`);

    const file = encodeVadg({
      width, height, rgba, colorModel: 0, colorDepth: 8, alphaDepth: 8,
      colorScheme: 8, alphaScheme: 8, jointMaxColors: N, jointAlphaLevels: 6,
    });
    assert.notEqual(file[19] & 0x20, 0, `N=${N}: bit5 set`);
    const img = decodeVadg(file);
    assert.equal(img.colorPalette.length, built.entries.length);
    const expectedDepth = built.entries.length <= 1 ? 0
      : Math.ceil(Math.log2(built.entries.length));
    assert.equal(img.colorDepth, expectedDepth, `N=${N}: header depth from actual count`);

    // Fidelity improves monotonically as N grows.
    let err = 0;
    for (let i = 0; i < width * height; ++i) {
      err += Math.abs(rgba[i * 4 + 3] - img.rgba[i * 4 + 3]);
    }
    assert.ok(err <= prevErrors, `N=${N}: error ${err} <= previous ${prevErrors}`);
    prevErrors = err;
  }
});

test('limited joint palette: monochrome icon uses every slot on real edge alphas', () => {
  // A red icon on transparency: 2128 opaque pixels plus a thin antialiased
  // rim. The old equidistant bins (9/58/107/157/206) never matched the real
  // edge distribution around 12..80 and produced only 7 entries at N=9.
  const width = 64, height = 64;
  const rgba = new Uint8Array(width * height * 4);
  const edgeAlphas = new Set();
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const i = (y * width + x) * 4;
      const dx = x - 31.5, dy = y - 31.5;
      const r = Math.sqrt(dx * dx + dy * dy);
      rgba[i] = 220; rgba[i + 1] = 40; rgba[i + 2] = 40;
      rgba[i + 3] = r < 26 ? 255 : (r < 29 ? Math.round(255 * (29 - r) / 3) : 0);
      if (rgba[i + 3] > 0) edgeAlphas.add(rgba[i + 3]);
    }
  }
  for (const N of [4, 9]) {
    const built = buildJointPaletteLimited(rgba, width, height, { maxColors: N, alphaLevels: 6 });
    assert.equal(built.entries.length, N, `N=${N}: all slots used`);
    // Every entry is either transparent or the SAME foreground RGB (no
    // phantom colours), but the alpha levels must be spread over the range
    // that actually occurs instead of being a fixed equidistant ramp.
    const visible = built.entries.filter((e) => e[3] > 0);
    assert.ok(visible.every((e) => e[0] === 220 && e[1] === 40 && e[2] === 40));
    const alphas = visible.map((e) => e[3]).sort((a, b) => a - b);
    assert.ok(alphas.includes(255), 'opaque foreground kept');
    assert.ok(new Set(alphas).size === alphas.length, 'no duplicate RGBA slots');
    assert.ok(alphas.some((a) => a < 100), `N=${N}: low edge alphas represented (${alphas})`);
    // Reconstructed alpha error stays small on the antialiased rim.
    let err = 0, rim = 0;
    for (let i = 0; i < width * height; ++i) {
      const a = rgba[i * 4 + 3];
      if (a === 0 || a === 255) continue;
      ++rim;
      const e = built.entries[built.indices[i]];
      err += Math.abs(a - e[3]);
    }
    assert.ok(rim > 0 && err / rim < 30, `N=${N}: mean rim alpha error ${(err / rim).toFixed(1)}`);
  }
});

test('limited joint palette: many candidates still fill every slot', () => {
  // Regression: k-means++ seeding initialized minDist to Infinity for all but
  // the first candidate, so the selection loop broke immediately and returned
  // a single entry whenever candidate count exceeded N.
  const width = 128, height = 128;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const i = (y * width + x) * 4;
      rgba[i] = x; rgba[i + 1] = y; rgba[i + 2] = (x * y) & 0xFF;
      rgba[i + 3] = ((x + y) & 127) + 128;
    }
  }
  const built = buildJointPaletteLimited(rgba, width, height, { maxColors: 8, alphaLevels: 6 });
  assert.equal(built.entries.length, 8, 'all eight slots filled');
  assert.equal(new Set(built.entries.map((e) => e.join(','))).size, 8, 'all entries distinct');
});

test('limited joint palette: near-identical colours merge and rare edges survive', () => {
  // Two visually identical reds dominate (600 + 550 px); three 80 px blocks
  // carry the actual detail. Pure frequency ranking wastes slots on both
  // reds; perceptual merging + k-means++ diversity must keep all three.
  const width = 40, height = 40;
  const regions = [
    [220, 40, 40, 255, 600], [222, 42, 42, 255, 550],
    [40, 90, 220, 128, 80], [250, 220, 60, 64, 80], [30, 180, 90, 255, 80],
    [0, 0, 0, 0, 10],
  ];
  const rgba = new Uint8Array(width * height * 4);
  let p = 0;
  for (const [r, g, b, a, n] of regions) {
    for (let k = 0; k < n && p < width * height; ++k, ++p) {
      rgba[p * 4] = r; rgba[p * 4 + 1] = g; rgba[p * 4 + 2] = b; rgba[p * 4 + 3] = a;
    }
  }
  const hasColor = (entries, r, g, b) => entries.some(
    (e) => Math.abs(e[0] - r) + Math.abs(e[1] - g) + Math.abs(e[2] - b) < 12,
  );
  for (const N of [4, 6, 8]) {
    // The logarithmic default reserves 0 semi slots below N=32; pin an
    // explicit two-slot budget so this test keeps measuring merge/diversity,
    // not the budget rule.
    const options = { maxColors: N, alphaLevels: 6, semiColorCount: 2 };
    const built = buildJointPaletteLimited(rgba, width, height, options);
    assert.ok(built.entries.length <= N, `N=${N}: within cap`);
    assert.ok(hasColor(built.entries, 220, 40, 40), `N=${N}: dominant red kept`);
    const rareKept = [
      hasColor(built.entries, 40, 90, 220),
      hasColor(built.entries, 250, 220, 60),
      hasColor(built.entries, 30, 180, 90),
    ].filter(Boolean).length;
    // N=4 has only three visible slots for four distinct colours; even then
    // diversity must reserve at least two for the 80 px details. With N>=6
    // there is room for all of them once the duplicate red is merged.
    assert.ok(rareKept >= (N === 4 ? 2 : 3), `N=${N}: ${rareKept}/3 rare colours kept`);
    // Only one of the two indistinguishable reds may occupy a slot.
    const reds = built.entries.filter((e) => hasColor([e], 220, 40, 40));
    assert.equal(reds.length, 1, `N=${N}: near-duplicate reds collapsed`);
  }
  // Opt-out: threshold 0 restores the old behaviour for callers that need
  // every exact RGB value preserved.
  const raw = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 8, alphaLevels: 6, colorMergeEpsilon: 0,
  });
  assert.ok(raw.entries.some((e) => e[0] === 220), 'raw mode keeps first red');
  assert.ok(raw.entries.some((e) => e[0] === 222), 'raw mode keeps second red');
});

test('limited joint palette: outline-first when top N covers most pixels', () => {
  const width = 40, height = 40;
  const fill = (regions) => {
    const rgba = new Uint8Array(width * height * 4);
    let p = 0;
    for (const [r, g, b, a, n] of regions) {
      for (let k = 0; k < n; ++k, ++p) {
        rgba[p * 4] = r; rgba[p * 4 + 1] = g; rgba[p * 4 + 2] = b; rgba[p * 4 + 3] = a;
      }
    }
    return rgba;
  };
  const has = (entries, r, g, b, a) => entries.some((e) => e[0] === r && e[1] === g && e[2] === b && e[3] === a);

  // Pin an explicit semi budget: the logarithmic default is 0 at N=4, but
  // this case is about the per-pool outline rule, not the default budget.
  const outline = fill([[220, 40, 40, 255, 600], [220, 40, 40, 230, 500],
    [40, 90, 220, 255, 150], [30, 180, 90, 255, 150]]);
  const kept = buildJointPaletteLimited(outline, width, height, {
    maxColors: 4, semiColorCount: 1,
  });
  assert.equal(kept.entries.length, 4);
  assert.ok(has(kept.entries, 220, 40, 40, 255), 'opaque silhouette kept');
  assert.ok(has(kept.entries, 220, 40, 40, 230), 'reserved semi slot keeps dominant edge');
  assert.ok(has(kept.entries, 30, 180, 90, 255), 'opaque pool keeps a far colour');

  // Per-pool outline rule: opaque-only image, top 2 cover 850/1000 = 85% > 80%
  // so the second frequent colour wins; threshold 1 hands it to diversity.
  const spread = fill([[220, 40, 40, 255, 650], [40, 90, 220, 255, 200],
    [30, 180, 90, 255, 100], [250, 220, 60, 255, 50]]);
  const normal = buildJointPaletteLimited(spread, width, height, {
    maxColors: 3, colorMergeEpsilon: 0,
  });
  assert.ok(has(normal.entries, 40, 90, 220, 255), 'per-pool outline keeps frequent blue');
  const diverse = buildJointPaletteLimited(spread, width, height, {
    maxColors: 3, colorMergeEpsilon: 0, outlineCoverageThreshold: 1,
  });
  assert.ok(!has(diverse.entries, 40, 90, 220, 255), 'shortcut disabled at threshold 1');
  assert.ok(has(diverse.entries, 30, 180, 90, 255), 'far green competes again');
  const forced = buildJointPaletteLimited(spread, width, height, {
    maxColors: 3, colorMergeEpsilon: 0, outlineCoverageThreshold: 0,
  });
  assert.ok(has(forced.entries, 40, 90, 220, 255), 'threshold 0 takes pure frequency order');

  // The encode API forwards the option to the palette builder.
  const file = encodeVadg({
    width, height, rgba: spread, colorModel: 0, colorDepth: 8, alphaDepth: 8,
    colorScheme: 8, jointMaxColors: 3, jointOutlineCoverage: 1, jointColorMergeEpsilon: 0,
  });
  const decoded = decodeVadg(file);
  assert.ok(!has(decoded.colorPalette, 40, 90, 220, 255), 'jointOutlineCoverage reaches encoder');
});

test('limited joint palette: multiple colors share slots by frequency', () => {
  const width = 32, height = 32;
  const combos = [
    [220, 40, 40, 0], [220, 40, 40, 255], [220, 40, 40, 72],
    [40, 90, 220, 255], [40, 90, 220, 150], [250, 220, 60, 255],
  ];
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; ++i) {
    const c = combos[i % combos.length];
    rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = c[3];
  }
  const built = buildJointPaletteLimited(rgba, width, height, { maxColors: 4, alphaLevels: 4 });
  assert.ok(built.entries.length <= 4);
  // Transparent + at least one opaque color must survive even at N=4.
  assert.ok(built.entries.some((e) => e[3] === 0), 'transparent entry kept');
  assert.ok(built.entries.some((e) => e[3] === 255), 'opaque entry kept');
  const file = encodeVadg({
    width, height, rgba, colorModel: 0, colorDepth: 8, alphaDepth: 8,
    colorScheme: 8, jointMaxColors: 4, jointAlphaLevels: 4,
  });
  const img = decodeVadg(file);
  assert.equal(img.colorPalette.length, built.entries.length);
});

test('limited joint palette: median-cut methods keep real colors at N=4', () => {
  const width = 48, height = 48;
  const combos = [
    [220, 40, 40, 255], [40, 90, 220, 255], [250, 220, 60, 255],
    [30, 180, 90, 128], [180, 60, 200, 64], [0, 0, 0, 0],
  ];
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; ++i) {
    const c = combos[i % combos.length];
    rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2]; rgba[i * 4 + 3] = c[3];
  }
  for (const method of [0, 1, 2, 3]) {
    const built = buildJointPaletteLimited(rgba, width, height, {
      maxColors: 4, alphaLevels: 6, colorPaletteMethod: method,
    });
    const visible = built.entries.filter((e) => e[3] > 0);
    assert.ok(visible.length > 0, `method ${method}: visible entries exist`);
    assert.ok(visible.some((e) => e[0] + e[1] + e[2] > 120),
      `method ${method}: N=4 entries are not all black (got ${JSON.stringify(built.entries)})`);
  }
});

test('limited joint palette: locality ordering is lossless and shrinks S8', () => {
  const width = 128, height = 128;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const i = (y * width + x) * 4;
      rgba[i] = x * 2; rgba[i + 1] = y * 2; rgba[i + 2] = (x * y) & 0xFF;
      rgba[i + 3] = 255;
    }
  }
  const built = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 64, alphaLevels: 6, colorPaletteMethod: 1,
    // This test is about slot ORDER, so pin the icon-style merge behaviour;
    // otherwise a gradient image keeps every colour and the palette differs.
    colorMergeEpsilon: 16,
  });
  const entries = built.entries;
  const rgbKey = (e) => ((e[0] << 16) | (e[1] << 8) | e[2]);
  assert.deepEqual(
    entries.map(rgbKey),
    sortPaletteByLocality(entries.map(rgbKey)),
    'final slots follow Morton RGB locality order',
  );
  // Within one RGB, alpha is the secondary key.
  const byRgb = new Map();
  for (const e of entries) {
    const k = rgbKey(e);
    if (!byRgb.has(k)) byRgb.set(k, []);
    byRgb.get(k).push(e[3]);
  }
  for (const alphas of byRgb.values()) {
    assert.deepEqual(alphas, alphas.slice().sort((a, b) => a - b), 'alpha tie-break');
  }

  const identity = entries.map((_, i) => i);
  const numeric = identity.slice().sort((a, b) => rgbKey(entries[a]) - rgbKey(entries[b]));
  const encodeWith = (order, scheme) => {
    const remap = new Uint16Array(entries.length);
    order.forEach((old, i) => { remap[old] = i; });
    const remapped = new Uint16Array(built.indices.length);
    for (let i = 0; i < remapped.length; ++i) remapped[i] = remap[built.indices[i]];
    return encodeVadg({
      width, height, rgba, colorModel: 0, colorDepth: 8, alphaDepth: 8,
      colorScheme: scheme, jointPalette: 2,
      jointColorPalette: order.map((i) => entries[i]), jointIndices: remapped,
    });
  };

  const sortedS8 = encodeWith(identity, 8);
  const numericS8 = encodeWith(numeric, 8);
  assert.ok(sortedS8.length < numericS8.length - 200,
    `S8 locality order ${sortedS8.length}B < numeric order ${numericS8.length}B`);
  // S0 stores raw indices, so a permutation cannot change its size.
  assert.equal(encodeWith(identity, 0).length, encodeWith(numeric, 0).length, 'S0 unaffected');
  // Reordering is a pure permutation: both files decode to the same pixels.
  assertSamePixels(decodeVadg(sortedS8).rgba, decodeVadg(numericS8).rgba,
    'locality permutation is lossless');
});

test('limited joint palette: reserved semi slots never steal opaque slots', () => {
  const width = 40, height = 40;
  const rgba = new Uint8Array(width * height * 4);
  const opaqueColors = [
    [220, 40, 40], [40, 90, 220], [250, 220, 60], [30, 180, 90], [200, 200, 200],
  ];
  const semiAlphas = [24, 73, 131, 193];
  let p = 0;
  for (; p < 200; ++p) rgba[p * 4 + 3] = 0;
  for (let k = 0; p < 1000; ++k, ++p) {
    rgba[p * 4] = 220; rgba[p * 4 + 1] = 40; rgba[p * 4 + 2] = 40;
    rgba[p * 4 + 3] = semiAlphas[k % semiAlphas.length];
  }
  for (let k = 0; p < width * height; ++k, ++p) {
    const c = opaqueColors[k % opaqueColors.length];
    rgba[p * 4] = c[0]; rgba[p * 4 + 1] = c[1]; rgba[p * 4 + 2] = c[2];
    rgba[p * 4 + 3] = 255;
  }
  const groups = (entries) => ({
    semi: entries.filter((e) => e[3] > 0 && e[3] < 255).length,
    opaque: entries.filter((e) => e[3] === 255).length,
    transparent: entries.filter((e) => e[3] === 0).length,
  });
  // Default: the logarithmic rule reserves 0 semi slots at N=8, so all
  // visible slots go to opaque colours; transparent = 1.
  const auto = buildJointPaletteLimited(rgba, width, height, { maxColors: 8 });
  assert.deepEqual(groups(auto.entries), { semi: 0, opaque: 5, transparent: 1 });
  // Explicit count is still capped by the small-N outline guard: four semi
  // slots would leave only three of the five opaque blocks (60% coverage),
  // so the budget is trimmed to two semi / five opaque (100% coverage).
  const explicit = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 8, semiColorCount: 4,
  });
  assert.deepEqual(groups(explicit.entries), { semi: 2, opaque: 5, transparent: 1 });
  // Zero reserves nothing: all visible slots go to opaque colours (only five
  // distinct opaque combos exist, so no phantom duplicates are invented).
  const none = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 8, semiColorCount: 0,
  });
  assert.deepEqual(groups(none.entries), { semi: 0, opaque: 5, transparent: 1 });
  // The option is forwarded through encodeVadg as jointSemiColorCount.
  const file = encodeVadg({
    width, height, rgba, colorModel: 0, colorDepth: 8, alphaDepth: 8,
    colorScheme: 8, jointMaxColors: 8, jointSemiColorCount: 0,
  });
  assert.deepEqual(groups(decodeVadg(file).colorPalette),
    { semi: 0, opaque: 5, transparent: 1 });
});

test('limited joint palette: dense photo hist do not waste slots on black alphas', () => {
  // Mimics a 256x256 8-bit image with >4096 RGB colours (perceptual merge is
  // skipped, median-cut representatives are grouped instead) plus a dominant
  // black present at six alpha levels. The old picker gave black six slots.
  const width = 256, height = 256;
  const rgba = new Uint8Array(width * height * 4);
  const alphas = [255, 241, 193, 131, 73, 24];
  let p = 0;
  for (let k = 0; k < 1800; ++k, ++p) {
    rgba[p * 4] = 0; rgba[p * 4 + 1] = 0; rgba[p * 4 + 2] = 0;
    rgba[p * 4 + 3] = alphas[k % alphas.length];
  }
  for (; p < 16800; ++p) rgba[p * 4 + 3] = 0;
  for (; p < 18800; ++p) {
    rgba[p * 4] = 255; rgba[p * 4 + 1] = 255; rgba[p * 4 + 2] = 255; rgba[p * 4 + 3] = 255;
  }
  for (let i = 0; p < width * height; ++p, ++i) {
    rgba[p * 4] = i % 256;
    rgba[p * 4 + 1] = Math.floor(i / 256) % 256;
    rgba[p * 4 + 2] = (i * 7) & 255;
    rgba[p * 4 + 3] = 255;
  }
  const built = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 32, alphaLevels: 6, colorPaletteMethod: 1,
  });
  // With the three-way split the semi pool legitimately holds several black
  // alpha levels (they are reserved edge slots). A single opaque black is
  // legitimate here because it is a dominant real colour (300 pixels); the
  // regression is spending MANY opaque slots on duplicates of it.
  const opaque = built.entries.filter((e) => e[3] === 255);
  const opaqueBlack = opaque.filter((e) => !e[0] && !e[1] && !e[2]);
  assert.ok(opaqueBlack.length <= 1, `at most one opaque black, got ${JSON.stringify(opaqueBlack)}`);
  const distinctOpaque = new Set(opaque.map((e) => e.slice(0, 3).join(','))).size;
  assert.ok(distinctOpaque >= 22, `opaque slots go to real colours, got ${distinctOpaque}`);
  const semi = built.entries.filter((e) => e[3] > 0 && e[3] < 255);
  assert.ok(semi.length <= Math.round(32 * 0.25), `semi reserved slots capped, got ${semi.length}`);
  // A monochrome icon has a single colour group and must still spend spare
  // slots on alpha levels (phase 3 of the picker).
  const mono = new Uint8Array(32 * 32 * 4);
  for (let i = 0; i < 32 * 32; ++i) {
    mono[i * 4] = 220; mono[i * 4 + 1] = 40; mono[i * 4 + 2] = 40;
    mono[i * 4 + 3] = i % 64 === 0 ? 255 : 12 + (i % 180);
  }
  const monoBuilt = buildJointPaletteLimited(mono, 32, 32, {
    maxColors: 9, alphaLevels: 6, colorPaletteMethod: 1,
  });
  assert.ok(new Set(monoBuilt.entries.map((e) => e[3])).size >= 6,
    'monochrome icon still uses spare slots for alpha levels');
});

test('limited joint palette: standard methods keep the three-way budget and locality order', () => {
  const width = 40, height = 40;
  // 1 transparent + 4 semi + 5 opaque combos, N=9 → 3 semi slots / 5 opaque slots.
  const regions = [
    [220, 40, 40, 0, 100],
    [220, 40, 40, 255, 250],
    [40, 190, 90, 140, 120], [40, 190, 90, 255, 230],
    [60, 90, 220, 70, 100], [60, 90, 220, 255, 180],
    [250, 210, 60, 220, 80], [250, 210, 60, 255, 150],
    [190, 50, 180, 90, 60], [190, 50, 180, 255, 120],
    [20, 200, 200, 255, 90],
  ];
  const rgba = new Uint8Array(width * height * 4);
  let p = 0;
  for (const [r, g, b, a, count] of regions) {
    for (let i = 0; i < count && p < width * height; ++i, ++p) {
      rgba[p * 4] = r; rgba[p * 4 + 1] = g; rgba[p * 4 + 2] = b; rgba[p * 4 + 3] = a;
    }
  }
  for (; p < width * height; ++p) rgba[p * 4 + 3] = 0;

  for (const method of [0, 1, 2, 3, 4]) {
    const built = buildJointPaletteLimited(rgba, width, height, {
      maxColors: 9, semiColorCount: 3, jointPaletteMethod: method,
    });
    const semi = built.entries.filter((e) => e[3] > 0 && e[3] < 255).length;
    const opaque = built.entries.filter((e) => e[3] === 255).length;
    const transparent = built.entries.filter((e) => e[3] === 0).length;
    assert.equal(transparent, 1, `method ${method}: one transparent entry`);
    assert.ok(semi <= 3, `method ${method}: semi slots capped, got ${semi}`);
    assert.ok(opaque <= 5, `method ${method}: opaque slots capped, got ${opaque}`);
    assert.deepEqual(built.entries, sortJointPaletteByLocality(built.entries),
      `method ${method}: Morton alpha-tie locality order`);

    const file = encodeVadg({
      width, height, rgba, colorModel: 0, colorDepth: 8, alphaDepth: 8,
      colorScheme: 8, jointMaxColors: 9, jointSemiColorCount: 3,
      jointPaletteMethod: method,
    });
    assert.notEqual(file[19] & 0x20, 0, `method ${method}: bit5 set`);
    assert.equal(decodeVadg(file).colorPalette.length, built.entries.length);
  }
  assert.throws(() => buildJointPaletteLimited(rgba, width, height, {
    maxColors: 9, jointPaletteMethod: 9,
  }), /invalid joint palette method/);
});

test('limited joint palette: standard SELECTIVE and ADAPTIVE make different picks', () => {
  const width = 32, height = 32;
  const regions = [
    [220, 40, 40, 255, 300], [222, 42, 42, 255, 260],
    [40, 90, 220, 255, 180], [30, 200, 90, 255, 140],
    [250, 220, 60, 255, 120], [120, 40, 200, 255, 100],
    [20, 180, 200, 255, 90],
  ];
  const rgba = new Uint8Array(width * height * 4);
  let p = 0;
  for (const [r, g, b, a, count] of regions) {
    for (let i = 0; i < count && p < width * height; ++i, ++p) {
      rgba[p * 4] = r; rgba[p * 4 + 1] = g; rgba[p * 4 + 2] = b; rgba[p * 4 + 3] = a;
    }
  }
  const hasGreen = (entries) => entries.some(
    (e) => e[0] === 30 && e[1] === 200 && e[2] === 90 && e[3] === 255,
  );
  const selective = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 4, jointPaletteMethod: JOINT_PALETTE_METHODS.SELECTIVE,
  });
  const adaptive = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 4, jointPaletteMethod: JOINT_PALETTE_METHODS.ADAPTIVE,
  });
  assert.ok(hasGreen(selective.entries), 'SELECTIVE takes the 4th most frequent colour');
  assert.ok(!hasGreen(adaptive.entries), 'ADAPTIVE median cut picks a different 4th colour');
  assert.notDeepEqual(selective.entries, adaptive.entries);
});

test('limited joint palette: DITHER diffuses quantization error into indices', () => {
  const width = 24, height = 24;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const p = (y * width + x) * 4;
      rgba[p] = Math.min(255, x * 11);
      rgba[p + 1] = Math.min(255, y * 11);
      rgba[p + 2] = Math.min(255, (x + y) * 6);
      rgba[p + 3] = 255;
    }
  }
  const adaptive = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 8, jointPaletteMethod: JOINT_PALETTE_METHODS.ADAPTIVE,
  });
  const dither = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 8, jointPaletteMethod: JOINT_PALETTE_METHODS.DITHER,
  });
  let changed = 0;
  for (let i = 0; i < adaptive.indices.length; ++i) {
    if (adaptive.indices[i] !== dither.indices[i]) ++changed;
  }
  assert.ok(changed > 20, `Floyd–Steinberg changed ${changed} indices`);
});

// A smooth photo / gradient has thousands of perceptually *different*
// colours. The UI-icon merge threshold used to collapse them into a few
// hundred medoids, so raising N stopped improving the decoded image.
function gradientImage(width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; ++y) {
    for (let x = 0; x < width; ++x) {
      const p = (y * width + x) * 4;
      rgba[p] = x * 255 / (width - 1);
      rgba[p + 1] = y * 255 / (height - 1);
      rgba[p + 2] = (x + y) * 255 / (2 * (width - 1));
      // A narrow semi-transparent band exercises the three-way budget too.
      rgba[p + 3] = x === 0 ? 0 : (x < 4 ? 40 + x * 40 : 255);
    }
  }
  return rgba;
}

function meanChannelError(rgba, built) {
  let sum = 0;
  for (let i = 0; i < built.indices.length; ++i) {
    const e = built.entries[built.indices[i]];
    for (let k = 0; k < 4; ++k) sum += Math.abs(rgba[i * 4 + k] - e[k]);
  }
  return sum / (built.indices.length * 4);
}

test('limited joint palette: photo gradients sharpen as N grows', () => {
  const width = 96, height = 96;
  const rgba = gradientImage(width, height);
  const errors = [];
  for (const n of [16, 32, 64, 128, 256]) {
    const built = buildJointPaletteLimited(rgba, width, height, { maxColors: n });
    assert.equal(built.entries.length, n, `N=${n}: no hidden palette cap`);
    errors.push(meanChannelError(rgba, built));
  }
  for (let i = 1; i < errors.length; ++i) {
    assert.ok(errors[i] < errors[i - 1],
      `N increase ${[16, 32, 64, 128, 256][i - 1]}→${[16, 32, 64, 128, 256][i]}: error ${errors[i - 1].toFixed(2)}→${errors[i].toFixed(2)}`);
  }
  assert.ok(errors[4] < errors[0] * 0.8,
    `N=256 error ${errors[4].toFixed(2)} well below N=16 ${errors[0].toFixed(2)}`);
});

test('limited joint palette: icon merge threshold does not cap photo palettes', () => {
  const width = 64, height = 64;
  const rgba = gradientImage(width, height);
  // Pin the semi budget so this test measures perceptual merging only; the
  // logarithmic default now gives just 2 edge slots at N=1024.
  const auto = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 1024, semiColorCount: 16,
  });
  // Explicitly asking for the old threshold keeps the previous behaviour.
  const forced = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 1024, semiColorCount: 16, colorMergeEpsilon: 16,
  });
  assert.ok(auto.entries.length > forced.entries.length * 2,
    `auto ${auto.entries.length} entries vs forced-merge ${forced.entries.length}`);
  assert.ok(meanChannelError(rgba, auto) < meanChannelError(rgba, forced) / 2,
    'auto mode reconstructs the gradient far better than forced merging');
});

test('limited joint palette: no alpha pixels never consume transparent/semi slots', () => {
  const width = 16, height = 16, pixels = width * height;
  const allOpaque = new Uint8Array(pixels * 4);
  for (let i = 0; i < pixels; ++i) {
    allOpaque[i * 4] = i % 256;
    allOpaque[i * 4 + 1] = (i * 3) & 255;
    allOpaque[i * 4 + 2] = (i * 7) & 255;
    allOpaque[i * 4 + 3] = 255;
  }
  const opaque = buildJointPaletteLimited(allOpaque, width, height, {
    maxColors: 16, semiColorCount: 4,
  });
  assert.equal(opaque.entries.filter((e) => e[3] === 0).length, 0,
    'all-opaque image has no transparent slot');
  assert.equal(opaque.entries.filter((e) => e[3] > 0 && e[3] < 255).length, 0,
    'all-opaque image has no semi slot even when requested');
  assert.equal(opaque.entries.length, 16);

  const allTransparent = new Uint8Array(pixels * 4);
  const transparent = buildJointPaletteLimited(allTransparent, width, height, {
    maxColors: 16, semiColorCount: 4,
  });
  assert.deepEqual(transparent.entries, [[0, 0, 0, 0]],
    'all-transparent image only needs the single merged entry');
});

test('limited joint palette: default semi budget is max(0, floor(log2(N/8)))', () => {
  const width = 32, height = 32;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; ++i) {
    const isSemi = i < 500;
    const k = (i % 40) + (isSemi ? 0 : 40);
    rgba[i * 4] = k * 3;
    rgba[i * 4 + 1] = (k * 13) & 255;
    rgba[i * 4 + 2] = (k * 29) & 255;
    rgba[i * 4 + 3] = i < 500 ? 128 : 255;
  }
  // Disable the small-N outline guard so this measures the raw budget rule;
  // with 40 evenly spread opaque combos the guard would trim edge slots away.
  const semiCount = (N, extra = {}) => buildJointPaletteLimited(rgba, width, height, {
    maxColors: N, colorMergeEpsilon: 0, outlineCoverageThreshold: 0, ...extra,
  }).entries.filter((e) => e[3] > 0 && e[3] < 255).length;
  // One slot per doubling above N=8, clamped at zero below it.
  assert.equal(semiCount(4), 0, 'N=4 default is 0 semi slots');
  assert.equal(semiCount(8), 0, 'N=8 default is 0 semi slots');
  assert.equal(semiCount(16), 1, 'N=16 default is 1 semi slot');
  assert.equal(semiCount(32), 2, 'N=32 default is 2 semi slots');
  assert.equal(semiCount(64), 3, 'N=64 default is 3 semi slots');
  assert.equal(semiCount(128), 4, 'N=128 default is 4 semi slots');
  assert.equal(semiCount(256), 5, 'N=256 default is 5 semi slots');
  // An explicit value still overrides the default.
  assert.equal(semiCount(32, { semiColorCount: 4 }), 4,
    'explicit semiColorCount wins over the logarithmic default');
});

test('limited joint palette: small-N outline guard drops semi instead of a colour block', () => {
  const width = 64, height = 64;
  const rgba = new Uint8Array(width * height * 4);
  let p = 0;
  // Transparent block.
  for (; p < 700; ++p) { rgba[p * 4 + 2] = 76; /* alpha stays 0 */ }
  // Antialiased edges of one colour, many alpha levels but only ~300 pixels.
  const semiAlphas = [18, 56, 100, 144, 206];
  for (let k = 0; p < 1000; ++k, ++p) {
    rgba[p * 4] = 93; rgba[p * 4 + 1] = 173;
    rgba[p * 4 + 3] = semiAlphas[k % semiAlphas.length];
  }
  // Three opaque colour blocks; the top two cover <80% of the opaque pixels.
  for (let k = 0; k < 1200; ++k, ++p) {
    rgba[p * 4] = 116; rgba[p * 4 + 1] = 216; rgba[p * 4 + 3] = 255;
  }
  for (let k = 0; k < 1100; ++k, ++p) {
    rgba[p * 4] = 93; rgba[p * 4 + 1] = 173; rgba[p * 4 + 3] = 255;
  }
  for (let k = 0; k < 250; ++k, ++p) {
    rgba[p * 4] = 255; rgba[p * 4 + 1] = 255; rgba[p * 4 + 2] = 255; rgba[p * 4 + 3] = 255;
  }
  for (; p < width * height; ++p) {
    rgba[p * 4] = 140 + (p % 80); rgba[p * 4 + 1] = 223; rgba[p * 4 + 2] = (p % 40);
    rgba[p * 4 + 3] = 255;
  }
  const groups = (entries) => ({
    t: entries.filter((e) => e[3] === 0).length,
    s: entries.filter((e) => e[3] > 0 && e[3] < 255).length,
    o: entries.filter((e) => e[3] === 255).length,
  });
  const tiny = buildJointPaletteLimited(rgba, width, height, { maxColors: 4 });
  assert.deepEqual(groups(tiny.entries), { t: 1, s: 0, o: 3 },
    'N=4 spends no slot on antialiasing when opaque blocks need them');
  assert.ok(tiny.entries.some((e) => e[0] === 93 && e[1] === 173 && e[2] === 0 && e[3] === 255) &&
    tiny.entries.some((e) => e[0] === 116 && e[1] === 216 && e[2] === 0 && e[3] === 255),
  'both dominant opaque colour blocks survive at N=4');
  // Under the sqrt rule the N=8 default is still 0. An explicit request
  // still overrides it once the opaque blocks fit.
  assert.equal(groups(buildJointPaletteLimited(rgba, width, height, { maxColors: 8 }).entries).s, 0,
    'N=8 default reserves no semi slots');
  const larger = buildJointPaletteLimited(rgba, width, height, {
    maxColors: 8, semiColorCount: 2,
  });
  assert.ok(groups(larger.entries).s > 0, 'explicit semi slots are honoured');
});
