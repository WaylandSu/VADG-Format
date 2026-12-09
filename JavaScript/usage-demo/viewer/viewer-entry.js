// Entry point for the standalone VADG viewer / transcoder page.
// Bundled into viewer.bundle.js so the page works from file:// without a server.
import {
  decodeVadg, drawVadgToCanvas, render, vadgToPngBlob,
} from '../../codec-lib/index.js';
import {
  imageToVadg, encodeVadg, countUniqueColors, downloadVadg,
  extractColorPalette, extractAlphaPalette, quantizeToPalette, quantizeAlphaToPalette,
  buildJointPalette, buildJointPaletteLimited, SCHEMES,
  encodeVadgOneClickDetailed, scoreRgbaQuality,
} from '../../codec-lib/encode.js';
import { t, initI18n } from './viewer-i18n.js';

// Translate the static DOM, detect the language and wire the dropdown.
initI18n();

const canvas = document.getElementById('preview');
const info = document.getElementById('info');
const statusElement = document.getElementById('status');
const fileInput = document.getElementById('file');
const dropzone = document.getElementById('dropzone');
const sourceInfo = document.getElementById('source-info');
const encodeButton = document.getElementById('encode');
const autoButton = document.getElementById('encode-auto');
const saveButton = document.getElementById('save-vadg');
const pngButton = document.getElementById('download');
const sizeBadge = document.getElementById('vadg-size');
const qualityScoreElement = document.getElementById('quality-score');
const modelSelect = document.getElementById('color-model');
const depthSelect = document.getElementById('color-depth');
const hasAlphaCheckbox = document.getElementById('has-alpha');
const jointCheckbox = document.getElementById('joint-palette');
const rgbGroup = document.getElementById('rgb-group');
const alphaGroup = document.getElementById('alpha-group');
const jointGroup = document.getElementById('joint-group');
const alphaDepthSelect = document.getElementById('alpha-depth');
const colorSchemeSelect = document.getElementById('color-scheme');
const jointColorSchemeSelect = document.getElementById('joint-color-scheme');
const alphaSchemeSelect = document.getElementById('alpha-scheme');
const colorPaletteMethodSelect = document.getElementById('color-palette-method');
const alphaPaletteMethodSelect = document.getElementById('alpha-palette-method');
const jointPaletteMethodSelect = document.getElementById('joint-palette-method');
const jointMaxColorsInput = document.getElementById('joint-max-colors');
const jointSemiCountInput = document.getElementById('joint-semi-count');
const rgbPaletteCanvas = document.getElementById('rgb-palette');
const alphaPaletteCanvas = document.getElementById('alpha-palette');
const jointPaletteCanvas = document.getElementById('joint-palette-grid');
const rgbPaletteCount = document.getElementById('rgb-palette-count');
const alphaPaletteCount = document.getElementById('alpha-palette-count');
const jointPaletteCount = document.getElementById('joint-palette-count');
const alphaPaletteTitle = document.getElementById('alpha-palette-title');
const rgbPaletteTitle = document.getElementById('rgb-palette-title');
const semiLegend = document.getElementById('semi-legend');
const paletteDialog = document.getElementById('palette-dialog');
const dialogTitle = document.getElementById('palette-dialog-title');
const dialogRgb = document.getElementById('palette-dialog-rgb');
const dialogRgbText = document.getElementById('palette-dialog-rgb-text');
const dialogAlphaRow = document.getElementById('palette-dialog-alpha-row');
const dialogAlpha = document.getElementById('palette-dialog-alpha');
const dialogAlphaNumber = document.getElementById('palette-dialog-alpha-number');
const dialogPreview = document.getElementById('palette-dialog-preview');
const dialogRgbaText = document.getElementById('palette-dialog-rgba-text');
const dialogOk = document.getElementById('palette-dialog-ok');
const dialogCancel = document.getElementById('palette-dialog-cancel');

const state = {
  rgba: null, sourceBytes: null, sourceLabel: '',
  vadgBytes: null, uniqueColors: 0,
  colorPalette: null, alphaPalette: null,
  colorIndices: null, alphaIndices: null,
  jointEntries: null, // [r,g,b,a] entries when joint mode is active
  quality: null, qualityTarget: null,
};
let liveTimer = 0;
let pendingPaletteEdit = null;

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(2)} MB`;
}

function setStatus(message, isError = false) {
  statusElement.textContent = message;
  statusElement.className = isError ? 'status error' : 'status';
}

// The two checkboxes map directly to flags.bit1 (HAS_ALPHA) and bit5
// (JOINT_PALETTE). Joint mode only makes sense together with alpha and INDEXED.
function currentFlags() {
  const hasAlpha = hasAlphaCheckbox.checked;
  const joint = hasAlpha && jointCheckbox.checked;
  return { hasAlpha, joint };
}

function clampAlpha(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.min(255, Math.round(n))) : 0;
}

function updateSizeBadge(bytes) {
  if (bytes == null) {
    sizeBadge.textContent = t('vadg-size', { s: '—' });
    sizeBadge.className = 'size-badge empty';
  } else {
    sizeBadge.textContent = t('vadg-size', { s: formatBytes(bytes.length) });
    sizeBadge.className = 'size-badge';
  }
}

// Quality is scored by the standalone codec-lib API against the source pixels
// every time a VADG candidate is decoded for preview, not just after auto mode.
function setQualityScore(score, target = null) {
  state.quality = Number.isFinite(score) ? score : null;
  state.qualityTarget = Number.isFinite(target) ? target : null;
  if (state.quality === null) {
    qualityScoreElement.textContent = t('quality.score');
    qualityScoreElement.className = 'quality-score empty';
    return;
  }
  const percent = (state.quality * 100).toFixed(1);
  const goal = state.qualityTarget === null
    ? '' : t('quality.goal', { p: (state.qualityTarget * 100).toFixed(1) });
  qualityScoreElement.textContent = t('quality.value', {
    score: state.quality.toFixed(4), percent, goal,
  });
  qualityScoreElement.className = state.qualityTarget !== null &&
    state.quality < state.qualityTarget - 1e-9
    ? 'quality-score low' : 'quality-score';
}

function clearQualityScore(hint) {
  setQualityScore(null);
  if (hint) qualityScoreElement.title = hint;
  else qualityScoreElement.removeAttribute('title');
}

function refreshQualityFromPreview(image, target = null) {
  setQualityScore(scoreRgbaQuality(state.rgba, image), target);
}

function base64ToBytes(base64) {
  const binary = atob(base64.trim());
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; ++i) out[i] = binary.charCodeAt(i);
  return out;
}

function drawPixels(image) {
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, image.width, image.height);
  context.putImageData(new ImageData(image.rgba, image.width, image.height), 0, 0);
}

const schemeName = (id) => ({ 0: t('scheme.s0-short'), 8: t('scheme.s8-short'), 255: 'CUSTOM' })[id] || `0x${id.toString(16)}`;
const colorFormatName = (id) => ({ 0: 'RGB8', 1: 'RGBA8', 2: 'BGR8', 3: 'BGRA8', 4: 'GRAY8', 5: 'GRAY16', 6: 'RGB16', 7: 'RGBA16' })[id] || `0x${id.toString(16)}`;
const alphaFormatName = (id) => ({ 0: 'U16', 1: 'U8', 2: 'F16', 3: 'F32' })[id] || `0x${id.toString(16)}`;

function selectValue(select, value) {
  const v = String(value);
  for (const option of select.options) {
    if (option.value === v) {
      select.value = v;
      return true;
    }
  }
  return false;
}

// The encoder collapses alpha <= 8 into the single transparent slot; only
// 9..254 can ever occupy a "semi" palette entry. If no such pixel exists the
// reserved-semi control has nothing to allocate and must read 0 / be disabled.
function sourceHasSemiPixels() {
  if (!state.rgba) return false;
  const rgba = state.rgba.rgba;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] > 8 && rgba[i] < 255) return true;
  }
  return false;
}

function resetCustomPalettes() {
  state.colorPalette = null;
  state.alphaPalette = null;
  state.colorIndices = null;
  state.alphaIndices = null;
  state.jointEntries = null;
  pendingPaletteEdit = null;
  if (paletteDialog) paletteDialog.hidden = true;
}

function parseHexColor(hex) {
  const match = /^#?([0-9a-fA-F]{6})$/.exec(hex || '');
  return match ? parseInt(match[1], 16) : 0;
}

function colorKeyToHex(key) {
  return `#${(key & 0xFFFFFF).toString(16).padStart(6, '0')}`;
}

function alphaValueToHex(value) {
  const hex = Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, '0');
  return `#${hex}${hex}${hex}`;
}

function hexToAlphaValue(hex) {
  const key = parseHexColor(hex);
  const red = (key >>> 16) & 0xFF;
  const green = (key >>> 8) & 0xFF;
  const blue = key & 0xFF;
  return Math.round(0.299 * red + 0.587 * green + 0.114 * blue);
}

// Keep edited palettes alive across preview refreshes, but recreate them when
// the image, color model, bit depth or palette extraction method changes.
function ensurePaletteState(params) {
  const pixels = params.width * params.height;
  const { joint } = currentFlags();
  if (joint && params.colorModel === 0) {
    const valid = state.jointEntries && state.jointEntries.length >= 1 &&
      state.colorIndices && state.colorIndices.length === pixels;
    if (!valid) {
      // The viewer always supplies a palette cap, so build the limited table
      // directly. Calling the unconstrained builder first would quantize
      // twice and could pick a different set of colors from the one the cap
      // algorithm ranks by frequency.
      if (params.jointMaxColors) {
        const limited = buildJointPaletteLimited(params.rgba, params.width, params.height, {
          maxColors: params.jointMaxColors,
          semiColorCount: params.jointSemiColorCount,
          jointPaletteMethod: params.jointPaletteMethod,
          colorPaletteMethod: params.colorPaletteMethod,
        });
        state.jointEntries = limited.entries;
        state.colorIndices = limited.indices;
      } else {
        const built = buildJointPalette(params.rgba, params.width, params.height, {
          colorDepth: params.colorDepth,
          alphaDepth: params.alphaDepth,
          colorPaletteMethod: params.colorPaletteMethod,
          alphaPaletteMethod: params.alphaPaletteMethod,
        });
        state.jointEntries = built.entries;
        state.colorIndices = built.indices;
      }
    }
    state.colorPalette = null;
    state.alphaPalette = null;
    state.alphaIndices = null;
    return;
  }
  const colorMax = 1 << params.colorDepth;
  const colorValid = state.colorPalette && state.colorPalette.length >= 1 &&
    state.colorPalette.length <= colorMax && state.colorIndices &&
    state.colorIndices.length === pixels;
  if (!colorValid) {
    state.colorPalette = extractColorPalette(
      params.rgba, params.width, params.height, params.colorDepth, params.colorPaletteMethod,
    );
    state.colorIndices = quantizeToPalette(
      params.rgba, params.width, params.height, state.colorPalette, params.colorPaletteMethod,
    );
  }
  if (params.alphaDepth) {
    const alphaMax = 1 << params.alphaDepth;
    const alphaValid = state.alphaPalette && state.alphaPalette.length >= 1 &&
      state.alphaPalette.length <= alphaMax && state.alphaIndices &&
      state.alphaIndices.length === pixels;
    if (!alphaValid) {
      state.alphaPalette = extractAlphaPalette(
        params.rgba, params.width, params.height, params.alphaDepth, params.alphaPaletteMethod,
      );
      state.alphaIndices = quantizeAlphaToPalette(
        params.rgba, params.width, params.height, state.alphaPalette,
      );
    }
  } else {
    state.alphaPalette = null;
    state.alphaIndices = null;
  }
}

// Reflect the header fields of a decoded file in the controls so users can
// see which settings were used, instead of only reading them in the info box.
function syncControlsFromImage(image) {
  const joint = !!image.jointPalette;
  const hasAlpha = joint || image.alphaDepth > 0;
  // Transcoding is INDEXED-only in this page; keep the disabled selector fixed
  // even when the loaded file used the direct model.
  modelSelect.value = '0';
  selectValue(depthSelect, image.colorDepth || 1);
  hasAlphaCheckbox.checked = hasAlpha;
  jointCheckbox.checked = joint;
  selectValue(joint ? jointColorSchemeSelect : colorSchemeSelect, image.colorScheme);
  selectValue(alphaSchemeSelect, image.alphaScheme);
  // A joint file has alpha_depth=0, but its RGBA palette still carries alpha.
  // Expose a matching alpha depth so re-encoding keeps the transparency.
  if (joint && image.colorPalette) {
    const levels = new Set(image.colorPalette.map((entry) => entry[3]));
    let d = 0;
    while ((1 << d) < levels.size && d < 16) ++d;
    selectValue(alphaDepthSelect, Math.max(1, d));
    // This is a number input, not a <select>: assign its value directly.
    jointMaxColorsInput.value = String(Math.max(2, image.colorPalette.length));
    syncSemiDefault();
    state.jointEntries = image.colorPalette.map(([r, g, b, a]) => [r, g, b, a]);
    state.colorIndices = image.colorIndices;
  } else {
    selectValue(alphaDepthSelect, image.alphaDepth || 1);
  }
  // Palette extraction method is not stored in the file; leave those selects as-is.
}

function describeVadg(image, label, bytes) {
  const lines = [
    t('info.file', { label }),
    t('info.size', { w: image.width, h: image.height }),
    t('info.model', { model: image.colorModel === 0 ? 'INDEXED' : t('info.model-direct') }),
    t('info.palette', { p: image.jointPalette ? t('info.palette-joint') : t('info.palette-dual') }),
    t('info.depth', { c: image.colorDepth, a: image.alphaDepth }),
    t('info.scheme', { c: schemeName(image.colorScheme), a: schemeName(image.alphaScheme) }),
    t('info.format', { c: colorFormatName(image.colorFormat), a: alphaFormatName(image.alphaFormat) }),
    t('info.bytes', { size: formatBytes(bytes.length) }),
  ];
  if (image.colorLossy || image.alphaLossy) {
    lines.push(t('info.lossy', {
      c: image.colorLossy ? t('yes') : t('no'),
      a: image.alphaLossy ? t('yes') : t('no'),
    }));
  }
  if (state.sourceBytes && state.sourceBytes.length !== bytes.length) {
    const ratio = (bytes.length / state.sourceBytes.length * 100).toFixed(1);
    lines.push(t('info.ratio', { pct: ratio, size: formatBytes(state.sourceBytes.length) }));
  }
  if (image.warnings.length) lines.push(t('info.warn', { msg: image.warnings.join('；') }));
  info.textContent = lines.join('\n');
}

function showVadg(bytes, label) {
  const image = decodeVadg(bytes);
  resetCustomPalettes();
  syncControlsFromImage(image);
  drawVadgToCanvas(bytes, canvas);
  state.vadgBytes = bytes;
  state.rgba = { width: image.width, height: image.height, rgba: image.rgba };
  state.uniqueColors = countUniqueColors(image.rgba, 257);
  // Keep the file's own palette and indices so recoloring a slot does not
  // re-quantize pixels into other slots. Joint files carry their RGBA table
  // in state.jointEntries (set by syncControlsFromImage).
  if (image.colorModel === 0 && image.colorPalette && !image.jointPalette) {
    state.colorPalette = image.colorPalette.map(([r, g, b]) => (r << 16) | (g << 8) | b);
    state.colorIndices = image.colorIndices;
  }
  if (!image.jointPalette && image.alphaDepth && image.alphaPalette) {
    state.alphaPalette = image.alphaPalette.slice();
    state.alphaIndices = image.alphaIndices;
  }
  describeVadg(image, label, bytes);
  // The decoded file is the source here; comparing it with itself would be
  // a meaningless 1.0, so wait until a VADG is generated from real source pixels.
  clearQualityScore(t('status.quality-hint-load'));
  updateSizeBadge(bytes);
  sourceInfo.textContent = `${label} · ${formatBytes(bytes.length)}`;
  encodeButton.disabled = false;
  autoButton.disabled = false;
  saveButton.disabled = false;
  pngButton.disabled = false;
  updateControlState();
}

async function openSource(file) {
  if (!file) return;
  setStatus(t('status.reading', { name: file.name }));
  try {
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    const isVadg = /\.vadg$/i.test(file.name) || file.type === 'image/x-vadg';
    if (isVadg) {
      state.sourceBytes = rawBytes;
      state.sourceLabel = file.name;
      showVadg(rawBytes, file.name);
      setStatus(t('status.loaded-vadg'));
      return;
    }
    const result = await imageToVadg(file, { returnImage: true, maxSize: 2048 });
    state.sourceBytes = new Uint8Array(await file.arrayBuffer());
    state.sourceLabel = file.name;
    state.rgba = result.image;
    state.vadgBytes = null;
    state.uniqueColors = countUniqueColors(result.image.rgba, 257);
    resetCustomPalettes();
    drawPixels(result.image);
    updateSizeBadge(null);
    clearQualityScore(t('status.quality-hint-gen'));
    sourceInfo.textContent = `${file.name} · ${result.image.width}×${result.image.height} · ${formatBytes(state.sourceBytes.length)}`;
    const limited = result.image.width > 2048 || result.image.height > 2048 ? t('status.size-limit') : '';
    info.textContent = [
      t('info.size', { w: result.image.width, h: result.image.height }) + limited,
      t('info.colors', { n: state.uniqueColors > 256 ? t('info.colors-over') : state.uniqueColors }),
      t('info.tip'),
    ].join('\n');
    encodeButton.disabled = false;
    autoButton.disabled = false;
    saveButton.disabled = true;
    pngButton.disabled = true;
    updateControlState();
    setStatus(t('status.img-loaded'));
  } catch (error) {
    setStatus(t('status.read-fail', { msg: error.message }), true);
  }
}

function parseScheme(value, fallback) {
  if (value === 'auto') return fallback;
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}

// Build the exact encode parameters used by both live preview and manual encode.
function resolveParams() {
  const { hasAlpha, joint } = currentFlags();
  // This viewer only implements INDEXED transcoding. The model selector is a
  // disabled informational control fixed at 0; direct/direct+alpha encoding
  // remains available from the library API but not from this page.
  const model = 0;
  const colorDepth = parseInt(depthSelect.value, 10);
  const alphaDepth = hasAlpha ? parseInt(alphaDepthSelect.value, 10) : 0;
  const useJoint = joint;
  // Palette cap inputs (joint mode only). Values are clamped to the valid
  // ranges so typing an intermediate value never breaks the live preview.
  const jointMaxColors = useJoint
    ? Math.max(2, Math.min(65536, parseInt(jointMaxColorsInput.value, 10) || 16)) : 0;
  // Reserved semi slots: clamped below N so at least one opaque slot remains.
  const jointSemiColorCount = useJoint
    ? Math.max(0, Math.min(jointMaxColors - 1,
      parseInt(jointSemiCountInput.value, 10) || 0)) : 0;
  // 4 = the joint-specific algorithm; 0..3 are the standard palette methods.
  const parsedJointMethod = parseInt(jointPaletteMethodSelect.value, 10);
  const jointPaletteMethod = Number.isInteger(parsedJointMethod) && parsedJointMethod >= 0 && parsedJointMethod <= 4
    ? parsedJointMethod : 4;
  // The scheme dropdown lives inside whichever group is active. S8 works on
  // any INDEXED color layer (dual RGB indices or joint RGBA indices); "auto"
  // falls back to S8 for both. S4 has been removed from the format.
  const activeSchemeSelect = useJoint ? jointColorSchemeSelect : colorSchemeSelect;
  const colorScheme = parseScheme(activeSchemeSelect.value, 8);
  const alphaScheme = alphaDepth ? parseScheme(alphaSchemeSelect.value, 8) : 0;
  const params = {
    width: state.rgba.width,
    height: state.rgba.height,
    rgba: state.rgba.rgba,
    colorModel: model,
    colorDepth,
    alphaDepth,
    colorScheme,
    alphaScheme,
    colorPaletteMethod: parseInt(colorPaletteMethodSelect.value, 10),
    alphaPaletteMethod: parseInt(alphaPaletteMethodSelect.value, 10),
    jointPalette: useJoint ? 2 : 0,
    jointMaxColors,
    jointSemiColorCount,
    jointPaletteMethod,
  };
  if (model === 0) {
    const pixels = params.width * params.height;
    const colorIndicesValid = state.colorIndices && state.colorIndices.length === pixels;
    const alphaIndicesValid = state.alphaIndices && state.alphaIndices.length === pixels;
    /* Non-power-of-two palettes are legal: accept 1..2^depth entries. Custom
     * palettes from a decoded file carry their own indices, so keep both to
     * avoid re-quantizing the image when only one slot is recolored. */
    if (useJoint) {
      if (state.jointEntries && state.jointEntries.length >= 1 && colorIndicesValid) {
        params.jointColorPalette = state.jointEntries;
        params.jointIndices = state.colorIndices;
      }
    } else {
      if (state.colorPalette && state.colorPalette.length >= 1 &&
          state.colorPalette.length <= (1 << colorDepth) && colorIndicesValid) {
        params.colorPalette = state.colorPalette;
        params.preservePaletteOrder = true;
        params.colorIndices = state.colorIndices;
      }
      if (alphaDepth && state.alphaPalette && state.alphaPalette.length >= 1 &&
          state.alphaPalette.length <= (1 << alphaDepth) && alphaIndicesValid) {
        params.alphaPalette = state.alphaPalette;
        params.alphaIndices = state.alphaIndices;
      }
    }
  }
  return { params, model };
}

// Choose a near-square layout that paints exactly one cell per entry. Composite
// counts prefer an exact factor pair (e.g. 32 -> 8x4); other counts distribute
// the remainder across rows and stretch each row to fill the canvas, so there
// are never blank grid squares or one hugely overstretched final row.
function paletteGridLayout(n) {
  if (n <= 0) return { cols: 0, rows: 0, counts: [] };
  const root = Math.sqrt(n);
  let exact = null;
  for (let c = 1; c <= Math.floor(root); ++c) {
    if (n % c !== 0) continue;
    const r = n / c;
    const ratio = Math.max(c / r, r / c);
    if (!exact || ratio < exact.ratio) exact = { cols: Math.max(c, r), rows: Math.min(c, r), ratio };
  }
  if (exact && (exact.ratio <= 2 || exact.cols <= 8)) {
    return { cols: exact.cols, rows: exact.rows, counts: Array(exact.rows).fill(exact.cols) };
  }
  const rows = n < 5 ? 1 : Math.max(1, Math.round(root));
  const cols = Math.ceil(n / rows);
  const base = Math.floor(n / rows);
  const extra = n % rows;
  const counts = [];
  for (let r = 0; r < rows; ++r) counts.push(base + (r < extra ? 1 : 0));
  return { cols, rows, counts };
}

// Show one grid cell per palette entry: color cells use RGB, alpha cells grayscale.
// Alpha uses smaller cells so the 1–16 bit grids stay compact.
function drawPaletteGrid(canvasEl, values, toCss, countLabel, compact = false, highlight = null, checkerboard = false) {
  const n = values.length;
  const { cols, rows, counts } = paletteGridLayout(n);
  const cell = compact
    ? (n <= 16 ? 14 : n <= 256 ? 7 : n <= 4096 ? 3 : 2)
    : (n <= 16 ? 22 : n <= 256 ? 13 : n <= 4096 ? 5 : 3);
  canvasEl.width = cols * cell;
  canvasEl.height = rows * cell;
  const starts = [];
  let offset = 0;
  for (const c of counts) { starts.push(offset); offset += c; }
  canvasEl.dataset.paletteCols = String(cols);
  canvasEl.dataset.paletteRows = String(rows);
  canvasEl.dataset.paletteRowCounts = counts.join(',');
  canvasEl.dataset.paletteCell = String(cell);
  canvasEl.dataset.paletteCount = String(n);
  const ctx = canvasEl.getContext('2d');
  for (let i = 0; i < n; ++i) {
    let row = 0;
    while (row + 1 < starts.length && i >= starts[row + 1]) ++row;
    const inRow = counts[row];
    const cellWidth = canvasEl.width / inRow;
    const x = (i - starts[row]) * cellWidth;
    const y = row * cell;
    if (checkerboard) {
      // Alpha is per entry, so paint a transparency checker first and then
      // composite the RGBA swatch on top; otherwise every dark RGBA entry
      // would look solid black in the grid.
      const sub = Math.max(2, Math.floor(cell / 2));
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(x, y, cellWidth, cell);
      ctx.fillStyle = '#d6d4ce';
      ctx.fillRect(x, y, sub, sub);
      ctx.fillRect(x + sub, y + sub, cellWidth - sub, cell - sub);
    }
    ctx.fillStyle = toCss(values[i]);
    ctx.fillRect(x, y, cellWidth, cell);
    if (highlight && highlight(values[i])) {
      // Mark semi-transparent joint entries even when cells are only 2-3 px.
      ctx.strokeStyle = '#d61f4e';
      ctx.lineWidth = 1;
      ctx.strokeRect(x + 0.5, y + 0.5, Math.max(1, cellWidth - 1), Math.max(1, cell - 1));
    }
  }
  countLabel.textContent = String(n);
}

function clearPalette(canvasEl, countLabel) {
  canvasEl.width = 1;
  canvasEl.height = 1;
  delete canvasEl.dataset.paletteCols;
  delete canvasEl.dataset.paletteRows;
  delete canvasEl.dataset.paletteRowCounts;
  delete canvasEl.dataset.paletteCell;
  delete canvasEl.dataset.paletteCount;
  countLabel.textContent = '—';
  const ctx = canvasEl.getContext('2d');
  ctx.clearRect(0, 0, 1, 1);
}

function paletteIndexFromEvent(canvasEl, event) {
  const count = Number(canvasEl.dataset.paletteCount || 0);
  const cols = Number(canvasEl.dataset.paletteCols || 0);
  const cell = Number(canvasEl.dataset.paletteCell || 0);
  const rowCounts = (canvasEl.dataset.paletteRowCounts || '').split(',').map(Number);
  if (!count || !cols || !cell || !rowCounts.length || rowCounts.some((c) => !Number.isInteger(c) || c < 1)) return null;
  const rect = canvasEl.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;
  const x = (event.clientX - rect.left) * canvasEl.width / rect.width;
  const y = (event.clientY - rect.top) * canvasEl.height / rect.height;
  const row = Math.floor(y / cell);
  if (row < 0 || row >= rowCounts.length) return null;
  const inRow = rowCounts[row];
  const col = Math.floor(x / (canvasEl.width / inRow));
  if (col < 0 || col >= inRow) return null;
  let index = col;
  for (let r = 0; r < row; ++r) index += rowCounts[r];
  return index < count ? index : null;
}

/* The native color input has no alpha channel. The dialog combines it with an
 * alpha slider/number so a joint RGBA slot can be edited in one place. */
function dialogRGBA() {
  const key = parseHexColor(dialogRgb.value);
  return {
    r: (key >>> 16) & 0xFF,
    g: (key >>> 8) & 0xFF,
    b: key & 0xFF,
    a: clampAlpha(dialogAlphaNumber.value),
  };
}

function updateDialogPreview() {
  if (!pendingPaletteEdit) return;
  if (pendingPaletteEdit.kind === 'alpha') {
    const v = hexToAlphaValue(dialogRgb.value);
    dialogPreview.style.background = `rgb(${v},${v},${v})`;
    dialogRgbText.textContent = `gray(${v})`;
    dialogRgbaText.textContent = `alpha = ${v}`;
    return;
  }
  const { r, g, b, a } = dialogRGBA();
  dialogPreview.style.background = `rgba(${r},${g},${b},${a / 255})`;
  dialogRgbText.textContent = `#${((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')}`;
  dialogRgbaText.textContent = dialogAlphaRow.hidden
    ? `rgb(${r}, ${g}, ${b})`
    : `rgba(${r}, ${g}, ${b}, ${a})`;
}

function openPaletteEditor(canvasEl, kind, event) {
  if (!state.rgba) return;
  const { params } = resolveParams();
  const index = paletteIndexFromEvent(canvasEl, event);
  if (index === null) return;
  ensurePaletteState(params);
  const editKind = kind === 'joint' && params.jointPalette === 2 ? 'joint' : kind;
  let snapshot;
  if (editKind === 'joint') {
    if (!state.jointEntries || index >= state.jointEntries.length) return;
    snapshot = state.jointEntries[index].slice();
    dialogTitle.textContent = t('dlg.joint', { n: index + 1 });
    dialogRgb.value = colorKeyToHex((snapshot[0] << 16) | (snapshot[1] << 8) | snapshot[2]);
    dialogAlpha.value = String(snapshot[3]);
    dialogAlphaNumber.value = String(snapshot[3]);
    dialogAlphaRow.hidden = false;
  } else if (editKind === 'color') {
    if (!state.colorPalette || index >= state.colorPalette.length) return;
    snapshot = state.colorPalette[index];
    dialogTitle.textContent = t('dlg.color', { n: index + 1 });
    dialogRgb.value = colorKeyToHex(snapshot);
    dialogAlphaRow.hidden = true;
  } else {
    if (!state.alphaPalette || index >= state.alphaPalette.length) return;
    snapshot = state.alphaPalette[index];
    dialogTitle.textContent = t('dlg.alpha', { n: index + 1 });
    dialogRgb.value = alphaValueToHex(snapshot);
    dialogAlphaRow.hidden = true;
  }
  pendingPaletteEdit = {
    kind: editKind, index,
    snapshot: Array.isArray(snapshot) ? snapshot.slice() : snapshot,
  };
  updateDialogPreview();
  paletteDialog.hidden = false;
  try { dialogRgb.focus({ preventScroll: true }); } catch { dialogRgb.focus(); }
  setStatus(editKind === 'joint'
    ? t('dlg.editing-joint', { n: index + 1 })
    : t('dlg.editing', { n: index + 1 }));
}

function closePaletteDialog(restore) {
  if (!paletteDialog || paletteDialog.hidden) return;
  if (restore && pendingPaletteEdit) {
    const snapshot = pendingPaletteEdit.snapshot;
    if (pendingPaletteEdit.kind === 'joint' && Array.isArray(snapshot)) {
      dialogRgb.value = colorKeyToHex((snapshot[0] << 16) | (snapshot[1] << 8) | snapshot[2]);
      dialogAlpha.value = String(snapshot[3]);
      dialogAlphaNumber.value = String(snapshot[3]);
    } else if (pendingPaletteEdit.kind === 'color') {
      dialogRgb.value = colorKeyToHex(snapshot);
    } else {
      dialogRgb.value = alphaValueToHex(snapshot);
    }
    applyPaletteEdit();
    setStatus(t('status.palette-cancel'));
  }
  pendingPaletteEdit = null;
  paletteDialog.hidden = true;
}

function applyPaletteEdit() {
  if (!pendingPaletteEdit || !state.rgba) return;
  const { kind, index } = pendingPaletteEdit;
  if (kind === 'joint') {
    if (!state.jointEntries || index >= state.jointEntries.length) return;
    const { r, g, b, a } = dialogRGBA();
    const entry = state.jointEntries[index];
    entry[0] = r; entry[1] = g; entry[2] = b; entry[3] = a;
    setStatus(t('status.palette-joint', { n: index + 1, a }));
  } else if (kind === 'color') {
    if (!state.colorPalette || index >= state.colorPalette.length) return;
    state.colorPalette[index] = parseHexColor(dialogRgb.value);
    setStatus(t('status.palette-color', { n: index + 1 }));
  } else {
    if (!state.alphaPalette || index >= state.alphaPalette.length) return;
    state.alphaPalette[index] = hexToAlphaValue(dialogRgb.value);
    setStatus(t('status.palette-alpha', { n: index + 1 }));
  }
  scheduleLivePreview();
}

for (const control of [dialogRgb, dialogAlpha, dialogAlphaNumber]) {
  control.addEventListener('input', () => {
    if (control === dialogAlpha) dialogAlphaNumber.value = dialogAlpha.value;
    if (control === dialogAlphaNumber) dialogAlpha.value = clampAlpha(dialogAlphaNumber.value);
    updateDialogPreview();
    applyPaletteEdit();
  });
}
dialogOk.addEventListener('click', () => {
  closePaletteDialog(false);
  setStatus(t('status.palette-ok'));
});
dialogCancel.addEventListener('click', () => closePaletteDialog(true));
paletteDialog.addEventListener('click', (event) => {
  if (event.target === paletteDialog) closePaletteDialog(true);
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !paletteDialog.hidden) closePaletteDialog(true);
});

// The joint checkbox switches three groups exclusively: the joint RGBA panel
// is enabled only in joint mode, while the RGB / Alpha panels are disabled.
function updateControlState() {
  const hasImage = !!state.rgba;
  if (hasImage) syncSemiDefault();
  const { params } = hasImage ? resolveParams() : { params: null };
  const indexed = true; // viewer transcoding is INDEXED-only
  const { hasAlpha, joint } = currentFlags();
  const useJoint = joint && indexed;

  // Group-level mutual exclusion.
  rgbGroup.disabled = useJoint;
  alphaGroup.disabled = !hasAlpha || useJoint || !hasImage;
  jointGroup.disabled = !useJoint || !hasImage;

  depthSelect.disabled = rgbGroup.disabled || !hasImage;
  colorPaletteMethodSelect.disabled = rgbGroup.disabled || !indexed;
  colorSchemeSelect.disabled = rgbGroup.disabled;
  const semiAvailable = sourceHasSemiPixels();
  jointMaxColorsInput.disabled = jointGroup.disabled;
  jointSemiCountInput.disabled = jointGroup.disabled || !semiAvailable;
  if (!semiAvailable) jointSemiCountInput.value = '0';
  jointPaletteMethodSelect.disabled = jointGroup.disabled;
  jointColorSchemeSelect.disabled = jointGroup.disabled;
  alphaDepthSelect.disabled = alphaGroup.disabled;
  alphaSchemeSelect.disabled = alphaGroup.disabled;
  alphaPaletteMethodSelect.disabled = alphaGroup.disabled || !indexed;

  const depthLabel = document.getElementById('color-depth-label');
  if (depthLabel) depthLabel.textContent = indexed ? t('color-depth.indexed') : t('color-depth.direct');
  for (const option of depthSelect.options) {
    const d = parseInt(option.value, 10);
    option.textContent = indexed
      ? t('bit.color', { d, n: 1 << d })
      : t('bit.per-channel', { d, n: 1 << d });
  }
  for (const option of alphaDepthSelect.options) {
    const d = parseInt(option.value, 10);
    option.textContent = indexed
      ? t('bit.alpha', { d, n: 1 << d })
      : t('bit.per-pixel', { d, n: 1 << d });
  }

  jointCheckbox.disabled = !hasAlpha || !indexed;
  semiLegend.hidden = !useJoint;
  if (!hasImage || !indexed) {
    clearPalette(rgbPaletteCanvas, rgbPaletteCount);
    clearPalette(alphaPaletteCanvas, alphaPaletteCount);
    clearPalette(jointPaletteCanvas, jointPaletteCount);
    return;
  }

  ensurePaletteState(params);
  if (useJoint) {
    // The requested semi budget can be unattainable (no semi pixels, outline
    // shortcut at tiny N, monochrome icon spending spare slots on alpha, ...).
    // Mirror the ACTUAL palette back so the input never claims a reservation
    // the encoder did not make.
    const actualSemi = state.jointEntries
      ? state.jointEntries.filter((e) => e[3] > 8 && e[3] < 255).length : 0;
    if ((parseInt(jointSemiCountInput.value, 10) || 0) !== actualSemi) {
      jointSemiCountInput.value = String(actualSemi);
    }
    // RGBA cells are composited over a checkerboard so transparent / dark
    // entries stay distinguishable instead of all appearing solid black.
    drawPaletteGrid(
      jointPaletteCanvas, state.jointEntries,
      (entry) => `rgba(${entry[0]},${entry[1]},${entry[2]},${(entry[3] / 255).toFixed(3)})`,
      jointPaletteCount, false,
      (entry) => entry[3] > 8 && entry[3] < 255,
      true,
    );
    clearPalette(rgbPaletteCanvas, rgbPaletteCount);
    clearPalette(alphaPaletteCanvas, alphaPaletteCount);
  } else {
    clearPalette(jointPaletteCanvas, jointPaletteCount);
    drawPaletteGrid(
      rgbPaletteCanvas, state.colorPalette,
      (key) => `rgb(${(key >>> 16) & 0xFF},${(key >>> 8) & 0xFF},${key & 0xFF})`,
      rgbPaletteCount,
    );
    if (params.alphaDepth) {
      drawPaletteGrid(alphaPaletteCanvas, state.alphaPalette, (v) => `rgb(${v},${v},${v})`, alphaPaletteCount, true);
    } else {
      clearPalette(alphaPaletteCanvas, alphaPaletteCount);
    }
  }
}

// Encode current settings, decode the result and draw it immediately.
function encodeAndPreview(announce) {
  if (!state.rgba) return;
  try {
    updateControlState();
    const { params } = resolveParams();
    const bytes = encodeVadg(params);
    const image = decodeVadg(bytes);
    drawPixels(image);
    state.vadgBytes = bytes;
    describeVadg(image, `${state.sourceLabel.replace(/\.[^.]+$/, '')}.vadg`, bytes);
    updateSizeBadge(bytes);
    refreshQualityFromPreview(image);
    saveButton.disabled = false;
    pngButton.disabled = false;
    if (announce) setStatus(t('status.encoding', { size: formatBytes(bytes.length), q: state.quality.toFixed(4) }));
  } catch (error) {
    setStatus(t('status.encode-fail', { msg: error.message }), true);
  }
}

// Ignore the manual controls: one call to the quality-driven one-click API.
// It builds the palette, encodes, decodes and previews locally; no download.
async function autoEncodeAndPreview() {
  if (!state.rgba) return;
  clearTimeout(liveTimer);
  setStatus(t('status.auto-running'));
  // Let the status paint before the synchronous palette search starts.
  await new Promise((resolve) => setTimeout(resolve, 0));
  try {
    const { bytes, analysis } = encodeVadgOneClickDetailed({
      width: state.rgba.width,
      height: state.rgba.height,
      rgba: state.rgba.rgba,
    });
    const image = decodeVadg(bytes);
    resetCustomPalettes();
    syncControlsFromImage(image);
    updateControlState();
    drawPixels(image);
    state.vadgBytes = bytes;
    describeVadg(image, `${state.sourceLabel.replace(/\.[^.]+$/, '')}.vadg`, bytes);
    updateSizeBadge(bytes);
    refreshQualityFromPreview(image, analysis.targetQuality);
    saveButton.disabled = false;
    pngButton.disabled = false;
    const schemeLabel = (id) => ({ 0: 'S0', 8: 'S8' })[id] || `0x${id.toString(16)}`;
    info.textContent += [
      '',
      t('info.auto-title'),
      t('info.auto-palette', {
        type: analysis.paletteType,
        joint: analysis.joint ? t('info.auto-joint') : t('info.auto-dual'),
      }),
      t('info.auto-search', {
        n: analysis.maxColors,
        floor: analysis.dominantColorFloor,
        semi: analysis.semiColorCount,
        actual: analysis.actualSemiEntries === undefined ? '' : t('info.auto-search-actual', { n: analysis.actualSemiEntries }),
      }),
      t('info.auto-quality', {
        pct: (analysis.targetQuality * 100).toFixed(1),
        q: analysis.quality.toFixed(4),
      }),
      t('info.auto-scheme', {
        scheme: schemeLabel(analysis.scheme),
        n: analysis.candidates.length,
        trunc: analysis.budgetExceeded ? t('info.auto-trunc') : '',
      }),
      t('info.auto-result', { size: formatBytes(bytes.length) }),
    ].join('\n');
    setStatus(t('status.auto-done', {
      q: state.quality.toFixed(4),
      target: analysis.targetQuality.toFixed(2),
      size: formatBytes(bytes.length),
    }));
  } catch (error) {
    setStatus(t('status.auto-fail', { msg: error.message }), true);
  }
}

function scheduleLivePreview() {
  if (!state.rgba) return;
  updateControlState();
  clearTimeout(liveTimer);
  liveTimer = setTimeout(() => encodeAndPreview(false), 90);
}

document.getElementById('sample').addEventListener('click', async () => {
  const text = document.getElementById('sample-data').textContent.trim();
  const dataUrl = `data:application/octet-stream;base64,${text}`;
  try {
    await render(canvas, dataUrl);
    const bytes = base64ToBytes(text);
    state.sourceBytes = bytes;
    state.sourceLabel = 'builtin_sample.vadg';
    showVadg(bytes, t('sample.builtin'));
    setStatus(t('status.sample-loaded'));
  } catch (error) {
    setStatus(t('status.load-fail', { msg: error.message }), true);
  }
});

fileInput.addEventListener('change', () => openSource(fileInput.files && fileInput.files[0]));
encodeButton.addEventListener('click', () => { clearTimeout(liveTimer); encodeAndPreview(true); });
autoButton.addEventListener('click', () => autoEncodeAndPreview());

saveButton.addEventListener('click', () => {
  if (!state.vadgBytes) return;
  const name = state.sourceLabel.replace(/\.[^.]+$/, '') + '.vadg';
  downloadVadg(state.vadgBytes, name);
  setStatus(t('status.downloaded', { name }));
});

pngButton.addEventListener('click', async () => {
  if (!state.vadgBytes && !state.rgba) return;
  try {
    const blob = state.vadgBytes
      ? await vadgToPngBlob(state.vadgBytes)
      : await new Promise((resolve, reject) => {
        canvas.toBlob((result) => result ? resolve(result) : reject(new Error('PNG encoding failed')), 'image/png');
      });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'vadg-preview.png';
    link.click();
    URL.revokeObjectURL(url);
    setStatus(t('status.png-exported'));
  } catch (error) {
    setStatus(t('status.png-fail', { msg: error.message }), true);
  }
});

for (const type of ['dragover', 'dragenter']) {
  dropzone.addEventListener(type, (event) => { event.preventDefault(); dropzone.classList.add('over'); });
}
for (const type of ['dragleave', 'drop']) {
  dropzone.addEventListener(type, (event) => { event.preventDefault(); dropzone.classList.remove('over'); });
}
dropzone.addEventListener('drop', (event) => openSource(event.dataTransfer.files && event.dataTransfer.files[0]));

// The color model selector is disabled (INDEXED-only page), so only the
// palette method needs to invalidate rebuilt palettes here.
colorPaletteMethodSelect.addEventListener('change', () => {
  resetCustomPalettes();
  scheduleLivePreview();
});
/* Alpha depth and selection method quantize the RGBA table in joint mode too,
 * so report their effect just like the color depth control does. */
for (const select of [alphaDepthSelect, alphaPaletteMethodSelect]) {
  select.addEventListener('change', () => {
    const { hasAlpha, joint } = currentFlags();
    const wasJoint = hasAlpha && joint;
    resetCustomPalettes();
    scheduleLivePreview();
    if (wasJoint && state.jointEntries) {
      const n = state.jointEntries.length;
      const levels = new Set(state.jointEntries.map((entry) => entry[3])).size;
      let d = 0;
      while ((1 << d) < n && d < 16) ++d;
      const label = select === alphaDepthSelect
        ? t('status.alpha-cap', { v: select.value, n: 1 << Number(select.value) })
        : select.options[select.selectedIndex].textContent;
      setStatus(t('status.alpha-requant', {
        label, levels, n, d: n <= 1 ? 0 : d,
      }));
    }
  });
}
// A depth change must rebuild palette entries AND per-pixel indices from the
// original pixels; the existing joint table cannot be reused because its
// index-to-color mapping is tied to the old clustering. Report the result so
// the re-quantization is visible even when a sparse UI image keeps the count.
depthSelect.addEventListener('change', () => {
  const { hasAlpha, joint } = currentFlags();
  const wasJoint = hasAlpha && joint;
  resetCustomPalettes();
  scheduleLivePreview();
  if (wasJoint && state.jointEntries) {
    const n = state.jointEntries.length;
    let d = 0;
    while ((1 << d) < n && d < 16) ++d;
    const fileDepth = n <= 1 ? 0 : d;
    setStatus(t('status.depth-requant', { d: depthSelect.value, n, fd: fileDepth }));
  }
});
// Default reserved semi slots = max(0, floor(log2(N / 8))): 0 below N=16,
// 1 at N=16..31, 2 at N=32..63, 3 at N=64..127. BASE_N is the single knob.
// An untouched field follows N automatically; once the user edits it, their
// value is kept across N changes. The palette build may later replace it
// with the ACTUAL number of semi slots.
const DEFAULT_SEMI_SLOT_BASE_N = 8;
function syncSemiDefault() {
  const n = Math.max(2, Math.min(65536, parseInt(jointMaxColorsInput.value, 10) || 16));
  jointSemiCountInput.max = String(Math.max(0, n - 1));
  if (!sourceHasSemiPixels()) {
    jointSemiCountInput.value = '0';
    jointSemiCountInput.dataset.auto = '1';
    return;
  }
  if (jointSemiCountInput.dataset.auto === '0') return;
  jointSemiCountInput.value = String(Math.min(n - 1,
    Math.max(0, Math.floor(Math.log2(n / DEFAULT_SEMI_SLOT_BASE_N)))));
  jointSemiCountInput.dataset.auto = '1';
}
syncSemiDefault();

for (const control of [jointMaxColorsInput, jointSemiCountInput]) {
  if (control === jointMaxColorsInput) {
    control.addEventListener('input', syncSemiDefault);
  } else {
    control.addEventListener('input', () => { jointSemiCountInput.dataset.auto = '0'; });
  }
  control.addEventListener('change', () => {
    const { hasAlpha, joint } = currentFlags();
    const wasJoint = hasAlpha && joint;
    resetCustomPalettes();
    scheduleLivePreview();
    if (wasJoint && state.jointEntries) {
      const n = state.jointEntries.length;
      let d = 0;
      while ((1 << d) < n && d < 16) ++d;
      const levels = new Set(state.jointEntries.map((entry) => entry[3])).size;
      const label = control === jointMaxColorsInput
        ? t('status.joint-cap', { v: control.value })
        : t('status.joint-reserve', { v: control.value });
      setStatus(t('status.joint-recolor', {
        label, n, levels, d: n <= 1 ? 0 : d,
      }));
    }
  });
}
for (const control of [hasAlphaCheckbox, jointCheckbox]) {
  control.addEventListener('change', () => {
    if (!hasAlphaCheckbox.checked) jointCheckbox.checked = false;
    resetCustomPalettes();
    scheduleLivePreview();
    setStatus(hasAlphaCheckbox.checked && jointCheckbox.checked
      ? t('status.switch-joint')
      : t('status.switch-dual'));
  });
}
// Keep the RGB and joint scheme dropdowns consistent: whichever group is
// active supplies the color-layer scheme, but both remember the user's choice
// when switching modes. S8 is legal on both INDEXED color layers.
colorSchemeSelect.addEventListener('change', () => {
  jointColorSchemeSelect.value = colorSchemeSelect.value;
  scheduleLivePreview();
});
jointColorSchemeSelect.addEventListener('change', () => {
  colorSchemeSelect.value = jointColorSchemeSelect.value;
  scheduleLivePreview();
});
jointPaletteMethodSelect.addEventListener('change', () => {
  resetCustomPalettes();
  scheduleLivePreview();
  const { hasAlpha, joint } = currentFlags();
  if (hasAlpha && joint) {
    const label = jointPaletteMethodSelect.options[jointPaletteMethodSelect.selectedIndex].textContent;
    setStatus(t('status.joint-method', { label }));
  }
});
alphaSchemeSelect.addEventListener('change', scheduleLivePreview);
rgbPaletteCanvas.addEventListener('click', (event) => openPaletteEditor(rgbPaletteCanvas, 'color', event));
alphaPaletteCanvas.addEventListener('click', (event) => openPaletteEditor(alphaPaletteCanvas, 'alpha', event));
jointPaletteCanvas.addEventListener('click', (event) => openPaletteEditor(jointPaletteCanvas, 'joint', event));
updateControlState();
updateSizeBadge(null);
setStatus(t('status.init'));

// Re-render JS-built text when the language changes. Static nodes are handled
// by the i18n module itself; here we refresh everything generated from state.
window.addEventListener('vadg:languagechange', () => {
  updateSizeBadge(state.vadgBytes);
  if (state.quality !== null) {
    setQualityScore(state.quality, state.qualityTarget);
  } else {
    qualityScoreElement.textContent = t('quality.score');
  }
  // Refresh depth option labels (they are rewritten by updateControlState).
  const indexed = Number(modelSelect.value) === 0;
  for (const option of depthSelect.options) {
    const d = parseInt(option.value, 10);
    option.textContent = indexed ? t('bit.color', { d, n: 1 << d }) : t('bit.per-channel', { d, n: 1 << d });
  }
  for (const option of alphaDepthSelect.options) {
    const d = parseInt(option.value, 10);
    option.textContent = indexed ? t('bit.alpha', { d, n: 1 << d }) : t('bit.per-pixel', { d, n: 1 << d });
  }
  const depthLabel = document.getElementById('color-depth-label');
  if (depthLabel) depthLabel.textContent = indexed ? t('color-depth.indexed') : t('color-depth.direct');
  // Rebuild the file-info panel from the current VADG if one is loaded.
  if (state.vadgBytes) {
    try {
      const image = decodeVadg(state.vadgBytes);
      describeVadg(image, `${state.sourceLabel.replace(/\.[^.]+$/, '')}.vadg`, state.vadgBytes);
    } catch { /* keep the existing info text if decode fails */ }
  }
  setStatus(t('status.init'));
});
