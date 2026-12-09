// Test fixtures now go through the public encoder, so decoder tests also
// exercise the shipped encoding implementation.
export { scaleDown, scaleUp } from '../../codec-lib/src/encoder.js';
export { encodeVadg as encodeFixture } from '../../codec-lib/src/encoder.js';
