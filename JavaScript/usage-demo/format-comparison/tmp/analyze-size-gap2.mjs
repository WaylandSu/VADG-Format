import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildJointPaletteLimited, JOINT_PALETTE_METHODS, PALETTE_METHODS,
} from '../../../codec-lib/src/encoder.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
function norm(rgba) {
  const out = Uint8Array.from(rgba);
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] <= 8) { out[i] = 0; out[i + 1] = 0; out[i + 2] = 0; }
  }
  return out;
}
function chunks(file) {
  const b = new Uint8Array(readFileSync(file));
  let pos = (b[11] << 8) | b[12];
  const out = [];
  while (pos < b.length) {
    const len = (b[pos] << 24) | (b[pos + 1] << 16) | (b[pos + 2] << 8) | b[pos + 3];
    const id = b[pos + 4];
    out.push({ id, len, total: len + 9 });
    pos += len + 9;
  }
  return out;
}
function stats(label, file, total, semi, vadg) {
  const rgba = norm(new Uint8Array(readFileSync(join(here, file))));
  const { entries, indices } = buildJointPaletteLimited(rgba, 64, 64, {
    maxColors: total, semiColorCount: semi,
    jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
    colorPaletteMethod: PALETTE_METHODS.SELECTIVE,
  });
  console.log('\n===', label, `${total}+${semi}`, '===');
  console.log('chunks:', JSON.stringify(chunks(join(root, 'assets', vadg))));
  const W = 64;
  for (let b = 0; b < 3; b++) {
    let left = 0, top = 0, dl = 0, dr = 0, count = 0;
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
      const v = (indices[y * W + x] >> b) & 1;
      if (x) { left += v !== ((indices[y * W + x - 1] >> b) & 1) ? 1 : 0; count++; }
      if (y) { top += v !== ((indices[(y - 1) * W + x] >> b) & 1) ? 1 : 0; count++; }
      if (y && x) { dl += v !== ((indices[(y - 1) * W + x - 1] >> b) & 1) ? 1 : 0; count++; }
      if (y && x + 1 < W) { dr += v !== ((indices[(y - 1) * W + x + 1] >> b) & 1) ? 1 : 0; count++; }
    }
    console.log(`plane${b} disagreement%: left ${(left / count * 100).toFixed(1)}, top ${(top / count * 100).toFixed(1)}, dl ${(dl / count * 100).toFixed(1)}, dr ${(dr / count * 100).toFixed(1)}`);
  }
  // runs in raster order (how often index changes from pixel to next)
  let idxFlips = 0;
  for (let i = 1; i < indices.length; i++) if (indices[i] !== indices[i - 1]) idxFlips++;
  console.log('index flips (raster):', idxFlips, 'of', indices.length - 1);
  // count 2x2 blocks where all 4 indices identical
  let uniform = 0;
  for (let y = 0; y < 63; y++) for (let x = 0; x < 63; x++) {
    const v = indices[y * W + x];
    if (v === indices[y * W + x + 1] && v === indices[(y + 1) * W + x] && v === indices[(y + 1) * W + x + 1]) uniform++;
  }
  console.log('uniform 2x2 blocks:', uniform, 'of', 63 * 63, `(${(uniform / (63 * 63) * 100).toFixed(1)}%)`);
}
stats('GREEN', 'source.rgba', 7, 3, 'vadg-joint-7c-3s.vadg');
stats('MONO', 'source-mono.rgba', 5, 3, 'mono-vadg-joint-5c-3s.vadg');
