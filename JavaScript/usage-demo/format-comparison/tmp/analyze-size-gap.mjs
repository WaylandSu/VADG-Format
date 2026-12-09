import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  buildJointPaletteLimited, JOINT_PALETTE_METHODS, PALETTE_METHODS,
} from '../../../codec-lib/src/encoder.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(root, 'vadg-decode.min.js'), 'utf8'), sandbox);

function norm(rgba) {
  const out = Uint8Array.from(rgba);
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] <= 8) { out[i] = 0; out[i + 1] = 0; out[i + 2] = 0; }
  }
  return out;
}
function stats(label, file, total, semi) {
  const rgba = norm(new Uint8Array(readFileSync(join(here, file))));
  const { entries, indices } = buildJointPaletteLimited(rgba, 64, 64, {
    maxColors: total, semiColorCount: semi,
    jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
    colorPaletteMethod: PALETTE_METHODS.SELECTIVE,
  });
  const alpha = new Map();
  let transparent = 0, semiPixels = 0, opaque = 0;
  for (let i = 0; i < 4096; i++) {
    const a = rgba[i * 4 + 3];
    alpha.set(a, (alpha.get(a) || 0) + 1);
    if (a <= 8) transparent++;
    else if (a < 255) semiPixels++;
    else opaque++;
  }
  const idxCounts = new Uint32Array(entries.length);
  for (const v of indices) idxCounts[v]++;
  const H = -idxCounts.reduce((s, c) => c ? s + (c / 4096) * Math.log2(c / 4096) : s, 0);
  // bit-plane stats for 3-bit indices (0..7)
  const bits = [];
  for (let b = 0; b < 3; b++) {
    let ones = 0, flips = 0, prev = -1;
    for (const v of indices) {
      const bit = (v >> b) & 1;
      if (bit) ones++;
      if (prev >= 0 && bit !== prev) flips++;
      prev = bit;
    }
    const p = ones / 4096;
    const h = -p * Math.log2(p || 1) - (1 - p) * Math.log2(1 - p || 1);
    bits.push({ b, ones, p: +p.toFixed(3), h: +h.toFixed(3), flips });
  }
  // alpha-level distribution among semi pixels AFTER mapping to palette entries
  const semiEntries = indices.map((v) => entries[v][3]).filter((a) => a > 0 && a < 255);
  const mappedSemiLevels = new Set(semiEntries);
  const bytes = new Uint8Array(readFileSync(join(root, 'assets',
    file.includes('mono') ? `mono-vadg-joint-${total}c-${semi}s.vadg` : `vadg-joint-${total}c-${semi}s.vadg`)));
  const dec = sandbox.VADG.decodeVadg(bytes);
  console.log('\n===', label, `${total}+${semi}`, bytes.length, 'B ===');
  console.log('source alpha: transparent', transparent, 'semi', semiPixels, 'opaque', opaque,
    'distinct semi alpha', [...alpha.keys()].filter((a) => a > 8 && a < 255).length,
    'all alpha levels', alpha.size);
  console.log('palette:', JSON.stringify(entries));
  console.log('index counts:', Array.from(idxCounts), 'index entropy', H.toFixed(3), 'bits/pixel');
  console.log('bit planes:', JSON.stringify(bits));
  console.log('mapped semi alpha levels:', [...mappedSemiLevels].sort((a, b) => a - b));
  console.log('decoded keys:', Object.keys(dec));
  if (dec.layers) console.log('layers:', JSON.stringify(dec.layers).slice(0, 1500));
}
stats('GREEN', 'source.rgba', 7, 3);
stats('MONO', 'source-mono.rgba', 5, 3);
