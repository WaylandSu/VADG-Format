import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const sandbox = { console };
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(root, 'vadg-decode.min.js'), 'utf8'), sandbox);
const files = [
  'vadg-joint-5c-1s.vadg', 'vadg-joint-6c-2s.vadg', 'vadg-joint-7c-3s.vadg',
  'mono-vadg-joint-4c-2s.vadg', 'mono-vadg-joint-5c-3s.vadg', 'mono-vadg-joint-6c-4s.vadg',
];
for (const file of files) {
  const bytes = new Uint8Array(readFileSync(join(root, 'assets', file)));
  const decoded = sandbox.VADG.decodeVadg(bytes);
  writeFileSync(join(here, 'preview-' + file + '.rgba'), decoded.rgba);
  console.log(file, decoded.width, decoded.height);
}
