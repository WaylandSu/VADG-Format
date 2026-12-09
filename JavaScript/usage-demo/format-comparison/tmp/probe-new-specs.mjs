import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildJointPaletteLimited, encodeVadg,
  JOINT_PALETTE_METHODS, PALETTE_METHODS, SCHEMES,
} from '../../../codec-lib/src/encoder.js';

const here = dirname(fileURLToPath(import.meta.url));
function load(name) {
  return new Uint8Array(readFileSync(join(here, name)));
}
function norm(rgba) {
  const out = Uint8Array.from(rgba);
  for (let i = 0; i < out.length; i += 4) {
    if (out[i + 3] <= 8) { out[i] = 0; out[i + 1] = 0; out[i + 2] = 0; }
  }
  return out;
}
const green = norm(load('source.rgba'));
const mono = norm(load('source-mono.rgba'));

function probe(label, rgba, specs) {
  for (const [total, semi] of specs) {
    for (const threshold of [0.8, 0.01]) {
      const { entries, indices } = buildJointPaletteLimited(rgba, 64, 64, {
        maxColors: total,
        semiColorCount: semi,
        jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
        colorPaletteMethod: PALETTE_METHODS.SELECTIVE,
        outlineCoverageThreshold: threshold,
      });
      const actualSemi = entries.filter((e) => e[3] > 0 && e[3] < 255).length;
      const bytes = encodeVadg({
        width: 64, height: 64, rgba,
        colorModel: 0, colorDepth: 8, alphaDepth: 8,
        colorScheme: SCHEMES.ALPHA_PLANE_CTX, alphaScheme: 0,
        jointPalette: 2, jointMaxColors: total, jointSemiColorCount: semi,
        jointPaletteMethod: JOINT_PALETTE_METHODS.CUSTOM,
        colorPaletteMethod: PALETTE_METHODS.SELECTIVE,
        outlineCoverageThreshold: threshold,
        jointColorPalette: entries, jointIndices: indices,
      });
      console.log(label, `${total}+${semi}`, 'thr=' + threshold,
        'entries=' + entries.length, 'semi=' + actualSemi, 'bytes=' + bytes.length,
        JSON.stringify(entries));
    }
  }
}
probe('GREEN', green, [[5, 1], [6, 2], [7, 3]]);
probe('MONO', mono, [[4, 2], [5, 3], [6, 4]]);
