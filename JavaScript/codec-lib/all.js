// Combined browser bundle entry: decode + encode in one IIFE.
// When built as an IIFE, this file exposes both global objects so existing
// `VADG.render(...)` and `VADGEncoder.imageToVadg(...)` code keeps working.
import * as VADG from './index.js';
import * as VADGEncoder from './encode.js';

if (typeof globalThis !== 'undefined') {
  globalThis.VADG = VADG;
  globalThis.VADGEncoder = VADGEncoder;
}

export { VADG, VADGEncoder };
