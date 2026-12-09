import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  encodeVadg, buildJointPaletteLimited,
  JOINT_PALETTE_METHODS, PALETTE_METHODS, SCHEMES,
} from '../../../codec-lib/src/encoder.js';

const here = dirname(fileURLToPath(import.meta.url));
const rgba = Uint8Array.from(new Uint8Array(readFileSync(join(here, 'source-mono.rgba'))));
for (let i = 0; i < rgba.length; i += 4) {
  if (rgba[i + 3] <= 8) { rgba[i] = 0; rgba[i + 1] = 0; rgba[i + 2] = 0; }
}
const { entries, indices } = buildJointPaletteLimited(rgba, 64, 64, {
  maxColors: 5, semiColorCount: 3,
  jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
  colorPaletteMethod: PALETTE_METHODS.SELECTIVE,
});
function encode(ix) {
  return encodeVadg({
    width: 64, height: 64, rgba,
    colorModel: 0, colorDepth: 8, alphaDepth: 8,
    colorScheme: SCHEMES.ALPHA_PLANE_CTX, alphaScheme: 0,
    jointPalette: 2, jointMaxColors: 5, jointSemiColorCount: 3,
    jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
    colorPaletteMethod: PALETTE_METHODS.SELECTIVE,
    jointColorPalette: entries, jointIndices: ix,
  }).length;
}
const shuffled = Uint16Array.from(indices);
let seed = 20261204;
for (let i = shuffled.length - 1; i > 0; i--) {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  const j = seed % (i + 1);
  [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
}
console.log('original spatial order:', encode(indices), 'B');
console.log('same histogram, shuffled:', encode(shuffled), 'B');
console.log('entries:', JSON.stringify(entries));
