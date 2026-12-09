import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const manifests = [
  ['samples.json', 'vadg-samples.js', 'window.VADG_SAMPLES'],
  ['samples-mono.json', 'vadg-samples-mono.js', 'window.VADG_SAMPLES_MONO'],
];
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(root, 'vadg-decode.min.js'), 'utf8'), sandbox);
const VADG = sandbox.VADG;

let failures = 0;
for (const [manifestFile, inlineFile, globalName] of manifests) {
  const manifest = JSON.parse(readFileSync(join(root, manifestFile), 'utf8'));
  const inlineSource = readFileSync(join(root, inlineFile), 'utf8');
  const inlineSandbox = { console, window: {} };
  vm.createContext(inlineSandbox);
  vm.runInContext(inlineSource, inlineSandbox);
  const inline = globalName.endsWith('MONO') ? inlineSandbox.window.VADG_SAMPLES_MONO
    : inlineSandbox.window.VADG_SAMPLES;
  for (const sample of manifest.vadg) {
    const bytes = new Uint8Array(readFileSync(join(root, 'assets', sample.file)));
    const decoded = VADG.decodeVadg(bytes);
    const problems = [];
    if (decoded.width !== 64 || decoded.height !== 64) problems.push('size');
    if (!decoded.jointPalette) problems.push('not joint');
    if (decoded.alphaDepth !== 0) problems.push('alpha depth ' + decoded.alphaDepth);
    if (decoded.colorPalette.length !== sample.actualColors) problems.push('palette length');
    const semi = decoded.colorPalette.filter((e) => e[3] > 0 && e[3] < 255).length;
    if (semi !== sample.actualSemi) problems.push(`semi ${semi} != ${sample.actualSemi}`);
    if ((decoded.warnings || []).length) problems.push('warnings: ' + decoded.warnings.join('; '));
    if (bytes.length !== sample.bytes) problems.push('bytes');
    if (inline[sample.file] !== Buffer.from(bytes).toString('base64')) problems.push('inline base64');
    if (problems.length) { failures++; console.log('FAIL', sample.file, problems.join(' | ')); }
    else console.log('OK', sample.file, `${bytes.length} B, ${sample.actualColors} entries (${semi} semi)`);
  }
}
if (failures) process.exit(1);
