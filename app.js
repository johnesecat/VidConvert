// app.js — VidConvert controller: source layer, playback loop, UI wiring, compositor, export orchestration.

import { probeGlyphs, resolveRampKey } from './glyph-probe.js';
import { UnicodeEngine } from './unicode-engine.js';
import { ShaderEngine } from './shader-engine.js';
import { CpuEngine } from './cpu-engine.js';
import { ExportEngine, AudioRouter, ExportCancelledError } from './export-engine.js';
import { ThumbnailStore, thumbnailKey } from './thumbnails.js';

const $ = (id) => document.getElementById(id);

const UNICODE_STYLES = new Set([
  'unicode-braille', 'unicode-quadrant', 'unicode-halfblock', 'unicode-sextant', 'unicode-edge', 'unicode-ramp',
]);

const STYLE_LABELS = {
  'unicode-braille': 'Braille 2×4',
  'unicode-quadrant': 'Quadrant 2×2',
  'unicode-halfblock': 'Half-Block 1×2',
  'unicode-sextant': 'Sextant 2×3',
  'unicode-edge': 'Edge-Directional ASCII',
  'unicode-ramp': 'Luminance Ramp',
  'draw-outline': 'Outline Only',
  'draw-color': 'Full Color Kuwahara',
  'comic': 'Comic CMYK Halftone',
  'thermal': 'Thermal Heatmap',
  'pixel': 'Pixel Art Dither',
  'blueprint': 'Blueprint Vector Edge',
};

const OFF_COMPARE = { mode: 'off', split: 0.5 };
const RESET_PARAMS = new Set(['cellSize', 'dither', 'threshold', 'colorMode', 'rampSet', 'customRamp', 'bold', 'clahe', 'edgeAlgo', 'kuwaharaRadius', 'palette', 'thermalPalette', 'bpEdgeAlgo']);
// Live capture adapts the internal render resolution to fit inside the frame interval.
const LIVE_MIN_SCALE = 0.25;
const LIVE_FRAME_BUDGET = 0.75;

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

// ---------------------------------------------------------------------------
// Elements + engines
// ---------------------------------------------------------------------------
const els = {
  app: $('app'),
  stage: $('stage'),
  wrap: $('canvas-wrap'),
  canvas: $('output-canvas'),
  placeholder: $('placeholder'),
  phTitle: $('ph-title'),
  phText: $('ph-text'),
  phUploadBtn: $('placeholder-upload'),
  compareHandle: $('compare-handle'),
  stageBar: $('stage-bar'),
  playBtn: $('play-btn'),
  muteBtn: $('mute-btn'),
  compareQuick: $('compare-quick'),
  timeLabel: $('time-label'),
  iconPlay: document.querySelector('.icon-play'),
  iconPause: document.querySelector('.icon-pause'),
  iconMuted: document.querySelector('.icon-muted'),
  iconSound: document.querySelector('.icon-sound'),
  hud: $('hud'),
  hudToggle: $('hud-toggle'),
  hudHead: $('hud-head'),
  hudSummary: $('hud-summary'),
  hudFps: $('hud-fps'),
  hudBackend: $('hud-backend'),
  hudRes: $('hud-res'),
  hudDetail: $('hud-detail'),
  hudGlyphs: $('hud-glyphs'),
  hudEstimate: $('hud-estimate'),
  banners: $('banners'),
  exportOverlay: $('export-overlay'),
  eoTitle: $('eo-title'),
  eoPercent: $('eo-percent'),
  eoFill: $('eo-fill'),
  eoMeta: $('eo-meta'),
  eoCancel: $('eo-cancel'),
  sheet: $('sheet'),
  sheetToggle: $('sheet-toggle'),
  panels: $('panels'),
  styleSelect: $('style-select'),
  styleNote: $('style-note'),
  rowRampSet: $('row-rampSet'),
  lblRampSet: $('lbl-rampSet'),
  rowCustomRamp: $('row-customRamp'),
  rowDither: $('row-dither'),
  rowThreshold: $('row-threshold'),
  rowEdgeSens: $('row-edgeSens'),
  panelUnicode: $('panel-unicode'),
  panelDraw: $('panel-draw'),
  panelComic: $('panel-comic'),
  panelThermal: $('panel-thermal'),
  panelPixel: $('panel-pixel'),
  panelBlueprint: $('panel-blueprint'),
  fileInput: $('file-input'),
  sourceMeta: $('source-meta'),
  sourceName: $('source-name'),
  sourceDims: $('source-dims'),
  sourceDuration: $('source-duration'),
  sourceSize: $('source-size'),
  loopCheck: $('loop-check'),
  seekRange: $('seek-range'),
  seekTime: $('seek-time'),
  catalogStatus: $('catalog-status'),
  catalogList: $('catalog-list'),
  catalogSearch: $('catalog-search'),
  catalogSearchWrap: $('catalog-search-wrap'),
  catalogEmpty: $('catalog-empty'),
  catalogMore: $('catalog-more'),
  compareMode: $('s-compareMode'),
  compareSplit: $('s-compareSplit'),
  vCompareSplit: $('v-compareSplit'),
  compareInclude: $('s-compareExport'),
  exportMode: $('e-mode'),
  exportBitrate: $('e-bitrate'),
  exportAudio: $('e-audio'),
  codec: $('e-codec'),
  outputInfo: $('e-output'),
  estimate: $('e-estimate'),
  framesInfo: $('e-frames'),
  codecOrder: $('e-codec-order'),
  startBtn: $('e-start'),
  cancelBtn: $('e-cancel'),
  progressWrap: $('e-progress-wrap'),
  progressLabel: $('e-progress-label'),
  percent: $('e-percent'),
  progressBar: $('e-progressbar'),
  fill: $('e-fill'),
  frameInfo: $('e-frame'),
  eta: $('e-eta'),
  result: $('e-result'),
  resultText: $('e-result-text'),
  downloadLink: $('e-download'),
};

const video = $('source-video');
const audioEl = $('export-audio');
const outCtx = els.canvas.getContext('2d', { alpha: false });
const probe = probeGlyphs();
const unicodeEngine = new UnicodeEngine(probe);
const shaderEngine = new ShaderEngine();
const cpuEngine = new CpuEngine();
const audioRouter = new AudioRouter(video);
const exportEngine = new ExportEngine({ video, canvas: els.canvas, audioRouter, audioEl });

shaderEngine.onContextLost = () => {
  showBanner('WebGL2 context was lost. Switched to the Canvas2D CPU fallback.', 'warn', 8000);
  resetAllTemporal();
  updateHudLive();
  if (state.source.loaded && !state.exporting) renderOnce();
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  source: { loaded: false, name: '', w: 0, h: 0, duration: 0, isLocal: false, sizeBytes: 0 },
  style: 'unicode-braille',
  params: {
    // pipeline
    style: 'unicode-braille',
    resolution: 1,
    temporal: 0.25,
    brightness: 0,
    gamma: 1,
    invert: false,
    targetFps: 30,
    // unicode
    cellSize: 10,
    dither: 'none',
    threshold: 'global',
    colorMode: 'fullrgb',
    rampSet: 'standard',
    customRamp: ' .:-=+*#%@',
    bold: false,
    clahe: false,
    glow: 0,
    scanlines: false,
    edgeSensitivity: 0.5,
    // drawn art
    edgeAlgo: 'scharr',
    lineThickness: 2,
    kuwaharaRadius: 3,
    colorLevels: 8,
    softQuant: true,
    saturation: 0.25,
    crossHatch: 0.25,
    paperGrain: 0.35,
    // comic
    celLevels: 4,
    halftoneScale: 7,
    halftoneStrength: 0.85,
    comicInk: 0.5,
    comicSaturation: 0.35,
    // thermal
    thermalPalette: 'inferno',
    thermalContours: true,
    contourDensity: 12,
    // pixel
    pixelSize: 6,
    bayerSize: 4,
    palette: 'pico8',
    pixelDither: 0.75,
    // blueprint
    bpEdgeAlgo: 'scharr',
    bpSensitivity: 0.5,
    bpThickness: 1.5,
    bpColor: 'cyan',
    bpGridSize: 48,
    bpGridOpacity: 0.5,
    bpBloom: 0.6,
  },
  compare: { mode: 'off', split: 0.5, includeInExport: false },
  outW: 0,
  outH: 0,
  playing: false,
  loop: true,
  muted: true,
  exporting: false,
  exportMode: '',
  exportIncludeCompare: false,
  captureScale: 1,
  fps: 0,
  lastInfo: null,
  estimateText: '',
  tab: 'source',
};

let pendingLoad = null;
let activeCatalogIndex = -1;
let catalogItems = [];
let downloadUrl = '';
let glyphSupportText = '';
let loopActive = false;
let rvfcHandle = 0;
let rafHandle = 0;
let lastFrameTime = -1;
let frameCount = 0;
let fpsWindowStart = performance.now();
let dragCompare = false;
const CATALOG_CHUNK = 48;
const CATALOG_LOAD_AHEAD = 360;
let catalogRefs = [];
let catalogMatches = [];
let catalogHaystacks = [];
let catalogRenderedCount = 0;
let catalogScrollScheduled = false;
let catalogQuery = '';
let pendingThumb = null;
let lastOutputStyled = null;

const thumbStore = new ThumbnailStore({
  onChange: (key, thumb) => applyThumb(key, thumb),
});

// ---------------------------------------------------------------------------
// Banners
// ---------------------------------------------------------------------------
function showBanner(text, type = 'error', timeoutMs = 9000) {
  if (!text) return;
  for (const b of els.banners.children) {
    if (b.dataset.text === text) return;
  }
  const el = document.createElement('div');
  el.className = `banner ${type}`;
  el.dataset.text = text;
  const msg = document.createElement('div');
  msg.className = 'banner-text';
  msg.textContent = text;
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'banner-close';
  close.setAttribute('aria-label', 'Dismiss message');
  close.textContent = '×';
  close.addEventListener('click', () => el.remove());
  el.append(msg, close);
  els.banners.append(el);
  while (els.banners.children.length > 3) els.banners.firstElementChild.remove();
  if (timeoutMs > 0) {
    setTimeout(() => { if (el.isConnected) el.remove(); }, timeoutMs);
  }
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------
function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const whole = Math.floor(sec);
  const s = whole % 60;
  const m = Math.floor(whole / 60) % 60;
  const h = Math.floor(whole / 3600);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

function formatBytes(b) {
  if (!Number.isFinite(b) || b <= 0) return '0 B';
  if (b >= 1e9) return `${(b / 1e9).toFixed(2)} GB`;
  if (b >= 1e6) return `${(b / 1e6).toFixed(b >= 1e8 ? 0 : 1)} MB`;
  if (b >= 1e3) return `${Math.round(b / 1e3)} KB`;
  return `${Math.round(b)} B`;
}

function formatEta(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  const s = Math.ceil(ms / 1000);
  if (s >= 60) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${s}s`;
}

function sanitizeFileName(name) {
  return (name || 'video').replace(/\.[^.]+$/, '').replace(/[^\w\-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'video';
}

function formatValue(fmt, value) {
  switch (fmt) {
    case 'px': {
      const n = Number(value);
      return (Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : n.toFixed(1)) + ' px';
    }
    case 'px1': return Number(value).toFixed(1) + ' px';
    case 'pct': return Math.round(Number(value) * 100) + '%';
    case 'signedpct': {
      const p = Math.round(Number(value) * 100);
      return (p > 0 ? '+' : '') + p + '%';
    }
    case 'num2': return Number(value).toFixed(2);
    case 'levels': return Math.round(Number(value)) + ' levels';
    case 'num': return String(Math.round(Number(value)));
    default: return String(value);
  }
}

// ---------------------------------------------------------------------------
// Parameter controls
// ---------------------------------------------------------------------------
function readControl(el) {
  if (el.type === 'checkbox') return el.checked;
  const dt = el.dataset.type;
  if (dt === 'bool') return el.value === 'true';
  const scale = parseFloat(el.dataset.scale || '1');
  if (dt === 'number' || scale !== 1) {
    const raw = parseFloat(el.value) * scale;
    return Math.round(raw * 1e6) / 1e6;
  }
  return el.value;
}

function writeControl(el, value) {
  if (el.type === 'checkbox') { el.checked = !!value; return; }
  if (el.dataset.type === 'bool') { el.value = value ? 'true' : 'false'; return; }
  const scale = parseFloat(el.dataset.scale || '1');
  if (el.dataset.type === 'number' || scale !== 1) {
    const raw = Number(value) / scale;
    el.value = String(Math.round(raw * 1e6) / 1e6);
    return;
  }
  el.value = String(value);
}

function updateOutputs(param, fmt, value) {
  document.querySelectorAll(`[data-out="${param}"]`).forEach((o) => {
    o.textContent = formatValue(fmt, value);
  });
}

function updateRangeFill(el) {
  if (!el || el.type !== 'range') return;
  const min = Number(el.min || 0);
  const max = Number(el.max || 100);
  const val = Number(el.value);
  const pct = max > min ? clamp(((val - min) / (max - min)) * 100, 0, 100) : 0;
  el.style.setProperty('--fill', pct.toFixed(2) + '%');
}

function syncAllRangeFills() {
  document.querySelectorAll('input[type="range"]').forEach(updateRangeFill);
}

function handleParamInput(el) {
  const param = el.dataset.param;
  if (!param) return;
  if (state.exporting) { writeControl(el, state.params[param]); return; }
  const value = readControl(el);
  const prev = state.params[param];
  if (prev !== value) {
    state.params[param] = value;
    document.querySelectorAll(`[data-param="${param}"]`).forEach((other) => {
      if (other !== el) writeControl(other, value);
    });
    const first = document.querySelector(`[data-param="${param}"]`);
    const fmt = el.dataset.format || (first && first.dataset.format) || '';
    updateOutputs(param, fmt, value);
    document.querySelectorAll(`[data-param="${param}"]`).forEach(updateRangeFill);
    if (RESET_PARAMS.has(param)) resetAllTemporal();
    if (param === 'rampSet') updateStylePanels();
    if (param === 'resolution') { resetAllTemporal(); updateCanvasDimensions(); }
    if (param === 'targetFps' || param === 'resolution') updateEstimateAndInfo();
    updateStyleNote();
    updateHudLive();
    if (state.source.loaded) renderOnce();
  } else {
    const fmt = el.dataset.format || '';
    updateOutputs(param, fmt, value);
    updateRangeFill(el);
  }
}

function syncAllControlsFromState() {
  document.querySelectorAll('[data-param]').forEach((el) => {
    const param = el.dataset.param;
    if (param in state.params) {
      writeControl(el, state.params[param]);
      updateOutputs(param, el.dataset.format || '', state.params[param]);
      updateRangeFill(el);
    }
  });
}

function initParamControls() {
  document.querySelectorAll('[data-param]').forEach((el) => {
    const evt = (el.tagName === 'SELECT' || el.type === 'checkbox') ? 'change' : 'input';
    el.addEventListener(evt, () => handleParamInput(el));
    if (el.type === 'text') el.addEventListener('change', () => handleParamInput(el));
  });
}

// ---------------------------------------------------------------------------
// Glyph probe UI
// ---------------------------------------------------------------------------
function initGlyphUI() {
  const sup = probe.supported;
  const sel = els.styleSelect;
  function suffix(value, text) {
    const opt = sel.querySelector(`option[value="${value}"]`);
    if (opt) opt.textContent += text;
  }
  if (!sup.braille) suffix('unicode-braille', sup.halfblock ? ' — fallback: Half-Blocks' : ' — fallback: Ramps');
  if (!sup.quadrant) suffix('unicode-quadrant', sup.halfblock ? ' — fallback: Half-Blocks' : ' — fallback: Ramps');
  if (!sup.halfblock) suffix('unicode-halfblock', ' — fallback: Ramps');
  if (!sup.sextant) suffix('unicode-sextant', ' — auto-fallback: Quadrant');

  const rampSel = $('p-rampSet');
  const rampChecks = [['blocks', 'shade'], ['stipple', 'stipple'], ['geometric', 'geometric']];
  for (const [key, feat] of rampChecks) {
    if (!sup[feat]) {
      const opt = rampSel.querySelector(`option[value="${key}"]`);
      if (opt) { opt.disabled = true; opt.textContent += ' — unavailable'; }
    }
  }
  glyphSupportText = `Braille ${sup.braille ? '✓' : '✗'} · Quadrant ${sup.quadrant ? '✓' : '✗'} · Half-Block ${sup.halfblock ? '✓' : '✗'} · Sextant ${sup.sextant ? '✓' : '✗'} · Box-drawing ${sup.box ? '✓' : 'ASCII fallback'}`;
}

function updateStyleNote() {
  let note = '';
  const sup = probe.supported;
  if (UNICODE_STYLES.has(state.style)) {
    if (state.style === 'unicode-sextant' && !sup.sextant) {
      note = 'This device font lacks Legacy Computing sextant glyphs. Quadrant blocks are substituted automatically — no missing-glyph boxes (□) appear.';
    } else if (state.style === 'unicode-braille' && !sup.braille) {
      note = 'Braille glyphs are unavailable in this font. Falling back to ' + (sup.halfblock ? 'Half-Blocks' : 'Luminance Ramps') + '.';
    } else if (state.style === 'unicode-quadrant' && !sup.quadrant) {
      note = 'Quadrant glyphs are unavailable. Falling back to ' + (sup.halfblock ? 'Half-Blocks' : 'Luminance Ramps') + '.';
    } else if (state.style === 'unicode-halfblock' && !sup.halfblock) {
      note = 'Half-block glyphs are unavailable. Falling back to Luminance Ramps.';
    } else if (state.style === 'unicode-edge' && !sup.box) {
      note = 'Box-drawing glyphs are unavailable. Edge ASCII uses plain ASCII characters (| - / \\ +) instead.';
    } else if ((state.style === 'unicode-ramp' || state.style === 'unicode-edge') && state.params.rampSet !== 'standard' && state.params.rampSet !== 'extended' && state.params.rampSet !== 'custom') {
      const rk = resolveRampKey(state.params.rampSet, probe);
      if (rk !== state.params.rampSet) note = 'That ramp set is not fully supported by this font. The Standard ramp is used instead.';
    }
  }
  els.styleNote.textContent = note;
  els.styleNote.hidden = !note;
}

function updateStylePanels() {
  const style = state.style;
  const unicode = UNICODE_STYLES.has(style);
  els.panelUnicode.hidden = !unicode;
  els.panelDraw.hidden = !(style === 'draw-outline' || style === 'draw-color');
  els.panelComic.hidden = style !== 'comic';
  els.panelThermal.hidden = style !== 'thermal';
  els.panelPixel.hidden = style !== 'pixel';
  els.panelBlueprint.hidden = style !== 'blueprint';
  document.querySelectorAll('.draw-color-only').forEach((el) => { el.hidden = style !== 'draw-color'; });
  if (unicode) {
    const mode = style.replace('unicode-', '');
    const rampLike = mode === 'ramp' || mode === 'edge';
    els.rowRampSet.hidden = !rampLike;
    els.lblRampSet.textContent = mode === 'edge' ? 'Interior Ramp Set' : 'Ramp Set';
    els.rowCustomRamp.hidden = !(rampLike && state.params.rampSet === 'custom');
    els.rowDither.hidden = mode === 'edge' || mode === 'halfblock';
    els.rowThreshold.hidden = !(mode === 'braille' || mode === 'quadrant' || mode === 'sextant');
    els.rowEdgeSens.hidden = mode !== 'edge';
  }
  updateStyleNote();
}

// ---------------------------------------------------------------------------
// Style tiles (modern picker on top of the hidden #style-select)
// ---------------------------------------------------------------------------
function syncStyleTiles() {
  document.querySelectorAll('.style-tile').forEach((tile) => {
    const on = tile.dataset.style === state.style;
    tile.classList.toggle('active', on);
    tile.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function applyStyle(style) {
  if (!STYLE_LABELS[style]) return;
  state.style = style;
  state.params.style = style;
  els.styleSelect.value = style;
  resetAllTemporal();
  syncStyleTiles();
  updateStylePanels();
  updateEstimateAndInfo();
  updateHudLive();
  if (state.source.loaded) renderOnce();
}

function initStyleTiles() {
  document.querySelectorAll('.style-tile').forEach((tile) => {
    tile.addEventListener('click', () => {
      if (state.exporting) return;
      const next = tile.dataset.style;
      if (!next || next === state.style) return;
      applyStyle(next);
    });
  });
  syncStyleTiles();
}

// ---------------------------------------------------------------------------
// Output sizing / layout
// ---------------------------------------------------------------------------
function getOutputSize() {
  const src = state.source;
  if (!src.w || !src.h) return { w: 0, h: 0 };
  const mul = state.params.resolution || 1;
  const maxBase = 1920;
  const s0 = Math.min(1, maxBase / Math.max(src.w, src.h));
  let w = src.w * s0 * mul;
  let h = src.h * s0 * mul;
  const cap = 2880;
  const s1 = Math.min(1, cap / Math.max(w, h));
  w = Math.round(w * s1);
  h = Math.round(h * s1);
  w = Math.max(2, w - (w % 2));
  h = Math.max(2, h - (h % 2));
  return { w, h };
}

// Internal render size. During live capture this can be smaller than the output canvas,
// while the exported file keeps the full output resolution (the styled frame is composed
// onto the full-size canvas).
function getRenderSize(W, H) {
  const scale = state.captureScale || 1;
  if (!(scale > 0) || scale >= 0.999) return { w: W, h: H };
  return {
    w: Math.max(2, Math.round(W * scale)),
    h: Math.max(2, Math.round(H * scale)),
  };
}

function updateCanvasDimensions() {
  if (!state.source.loaded) { layoutCanvas(); return; }
  const { w, h } = getOutputSize();
  if (els.canvas.width !== w || els.canvas.height !== h) {
    els.canvas.width = w;
    els.canvas.height = h;
    state.outW = w;
    state.outH = h;
    layoutCanvas();
  }
}

function layoutCanvas() {
  const W = els.canvas.width || 720;
  const H = els.canvas.height || 1280;
  const cs = getComputedStyle(els.stage);
  const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
  const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
  const availW = Math.max(60, els.stage.clientWidth - padX);
  const availH = Math.max(60, els.stage.clientHeight - padY);
  const scale = Math.min(availW / W, availH / H);
  const cssW = Math.max(60, Math.floor(W * scale));
  const cssH = Math.max(60, Math.floor(H * scale));
  els.wrap.style.width = cssW + 'px';
  els.wrap.style.height = cssH + 'px';
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------
function resetAllTemporal() {
  try { unicodeEngine.resetTemporal(); } catch (err) { /* ignore */ }
  try { cpuEngine.resetTemporal(); } catch (err) { /* ignore */ }
  try { if (shaderEngine.available) shaderEngine.resetTemporal(); } catch (err) { /* ignore */ }
}

function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.lineTo(x + w - rr, y);
  ctx.arcTo(x + w, y, x + w, y + rr, rr);
  ctx.lineTo(x + w, y + h - rr);
  ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
  ctx.lineTo(x + rr, y + h);
  ctx.arcTo(x, y + h, x, y + h - rr, rr);
  ctx.lineTo(x, y + rr);
  ctx.arcTo(x, y, x + rr, y, rr);
  ctx.closePath();
}

function drawDivider(ctx, x, W, H) {
  const xr = Math.round(x) + 0.5;
  ctx.save();
  ctx.lineWidth = 4;
  ctx.strokeStyle = 'rgba(0,0,0,0.55)';
  ctx.beginPath();
  ctx.moveTo(xr, 0);
  ctx.lineTo(xr, H);
  ctx.stroke();
  ctx.lineWidth = 2;
  ctx.strokeStyle = '#ffffff';
  ctx.beginPath();
  ctx.moveTo(xr, 0);
  ctx.lineTo(xr, H);
  ctx.stroke();
  const cy = H / 2;
  const r = Math.max(15, Math.round(Math.min(W, H) * 0.032));
  ctx.beginPath();
  ctx.arc(xr, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(8,12,22,0.9)';
  ctx.fill();
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = '#ffffff';
  ctx.stroke();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2.5;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  const s = r * 0.32;
  ctx.beginPath();
  ctx.moveTo(xr - s * 0.3, cy - s);
  ctx.lineTo(xr - s * 1.15, cy);
  ctx.lineTo(xr - s * 0.3, cy + s);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(xr + s * 0.3, cy - s);
  ctx.lineTo(xr + s * 1.15, cy);
  ctx.lineTo(xr + s * 0.3, cy + s);
  ctx.stroke();
  ctx.restore();
}

function drawCompareLabel(ctx, text, x, y, W, alignRight = false) {
  const fs = Math.max(13, Math.round(W * 0.024));
  ctx.save();
  ctx.font = `700 ${fs}px system-ui, -apple-system, "Segoe UI", sans-serif`;
  ctx.textBaseline = 'middle';
  const tw = ctx.measureText(text).width;
  const padX = fs * 0.55;
  const bh = fs * 1.75;
  const bx = alignRight ? x - tw - padX * 2 : x;
  ctx.fillStyle = 'rgba(4,8,16,0.72)';
  roundRectPath(ctx, bx, y, tw + padX * 2, bh, bh * 0.35);
  ctx.fill();
  ctx.fillStyle = '#eaf3ff';
  ctx.fillText(text, bx + padX, y + bh / 2 + 0.5);
  ctx.restore();
}

function composeOutput(styledCanvas, cmp, W, H) {
  const ctx = outCtx;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  try {
    ctx.drawImage(styledCanvas, 0, 0, W, H);
  } catch (err) {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, W, H);
    return;
  }
  if (!cmp || cmp.mode === 'off') return;
  if (cmp.mode === 'wipe') {
    const sx = clamp(Math.round(W * clamp(cmp.split, 0.03, 0.97)), 1, W - 1);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, sx, H);
    ctx.clip();
    try { ctx.drawImage(video, 0, 0, W, H); } catch (err) { /* tainted */ }
    ctx.restore();
    drawDivider(ctx, sx, W, H);
    drawCompareLabel(ctx, 'ORIGINAL', 12, 12, W, false);
    drawCompareLabel(ctx, 'STYLED', W - 12, 12, W, true);
  } else if (cmp.mode === 'side') {
    ctx.fillStyle = '#05070d';
    ctx.fillRect(0, 0, W, H);
    const pw = Math.floor(W / 2);
    const ph = Math.max(2, Math.floor(H / 2));
    const py = Math.floor((H - ph) / 2);
    ctx.fillStyle = '#0b1220';
    ctx.fillRect(0, py - 2, W, ph + 4);
    try { ctx.drawImage(video, 0, py, pw, ph); } catch (err) { /* tainted */ }
    ctx.drawImage(styledCanvas, pw, py, pw, ph);
    drawDivider(ctx, pw, W, H);
    drawCompareLabel(ctx, 'ORIGINAL', 12, py + 12, W, false);
    drawCompareLabel(ctx, 'STYLED', pw + 12, py + 12, W, false);
  }
}

function renderCurrentFrame(compareOverride) {
  const src = state.source;
  if (!src.loaded || video.readyState < 2) return null;
  const renderStarted = performance.now();
  const { w: W, h: H } = getOutputSize();
  if (W < 2 || H < 2) return null;
  if (els.canvas.width !== W || els.canvas.height !== H) {
    els.canvas.width = W;
    els.canvas.height = H;
    state.outW = W;
    state.outH = H;
    layoutCanvas();
  }
  const params = state.params;
  params.style = state.style;
  const rSize = getRenderSize(W, H);
  const rW = rSize.w;
  const rH = rSize.h;
  let styled = null;
  let info = null;
  const isUnicode = UNICODE_STYLES.has(state.style);
  try {
    if (isUnicode) {
      info = unicodeEngine.render({ video, outW: rW, outH: rH, params });
      styled = unicodeEngine.canvas;
    } else if (shaderEngine.available) {
      info = shaderEngine.render({ video, outW: rW, outH: rH, params });
      styled = shaderEngine.canvas;
    } else {
      info = cpuEngine.render({ video, outW: rW, outH: rH, params });
      styled = cpuEngine.canvas;
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn('[VidConvert] render failed; switching to Canvas2D CPU fallback:', err);
    if (!isUnicode && shaderEngine.available) {
      shaderEngine.available = false;
      showBanner('WebGL2 rendering failed. Switched to the Canvas2D CPU fallback.', 'warn', 8000);
    } else {
      showBanner('Rendering failed: ' + (err && err.message ? err.message : String(err)), 'error', 8000);
    }
    resetAllTemporal();
    info = cpuEngine.render({ video, outW: rW, outH: rH, params });
    styled = cpuEngine.canvas;
  }
  let cmp;
  if (compareOverride) cmp = compareOverride;
  else if (state.exporting) cmp = state.exportMode === 'live' && state.exportIncludeCompare ? state.compare : OFF_COMPARE;
  else cmp = state.compare;
  lastOutputStyled = styled;
  composeOutput(styled, cmp, W, H);
  state.lastInfo = info;

  frameCount++;
  const now = performance.now();
  if (now - fpsWindowStart >= 500) {
    const playingNow = loopActive && !video.paused && !video.ended;
    state.fps = playingNow ? Math.round((frameCount * 1000) / (now - fpsWindowStart)) : 0;
    frameCount = 0;
    fpsWindowStart = now;
  }
  updateHudLive();
  exportEngine.noteRenderSample(now - renderStarted);
  return info;
}

function renderOnce() {
  if (!state.source.loaded) return;
  if (state.exporting && state.exportMode === 'live' && !exportEngine.canRenderLiveFrame()) return;
  if (!state.exporting || state.exportMode === 'live') renderCurrentFrame();
}

// Repaint the output from the last styled canvas without re-running the style engine.
// Live export calls this at capture rate so slow styles still emit a full-length track.
function holdOutputFrame() {
  if (!state.source.loaded || !lastOutputStyled) return;
  const W = els.canvas.width || state.outW;
  const H = els.canvas.height || state.outH;
  if (W < 2 || H < 2) return;
  const cmp = state.exporting && state.exportMode === 'live' && state.exportIncludeCompare ? state.compare : OFF_COMPARE;
  composeOutput(lastOutputStyled, cmp, W, H);
}

function renderLoopFrame() {
  if (!state.source.loaded) return;
  if (state.exporting && state.exportMode === 'live' && !exportEngine.canRenderLiveFrame()) return;
  renderCurrentFrame();
}

// ---------------------------------------------------------------------------
// Playback loop
// ---------------------------------------------------------------------------
function startLoop() {
  if (loopActive || !state.source.loaded) return;
  loopActive = true;
  if (typeof video.requestVideoFrameCallback === 'function') {
    const cb = () => {
      rvfcHandle = 0;
      if (!loopActive) return;
      renderLoopFrame();
      // Keep the callback registered while the loop is active, even across a brief pause
      // (export rewinds the video); the next presented frame resumes rendering.
      if (loopActive) {
        rvfcHandle = video.requestVideoFrameCallback(cb);
      }
    };
    rvfcHandle = video.requestVideoFrameCallback(cb);
  } else {
    lastFrameTime = video.currentTime;
    const tick = () => {
      rafHandle = 0;
      if (!loopActive) return;
      if (video.currentTime !== lastFrameTime || video.seeking) {
        lastFrameTime = video.currentTime;
        renderLoopFrame();
      }
      if (!video.paused && !video.ended) {
        rafHandle = requestAnimationFrame(tick);
      } else {
        loopActive = false;
        updatePlayUI();
      }
    };
    rafHandle = requestAnimationFrame(tick);
  }
  updatePlayUI();
}

function stopLoop() {
  loopActive = false;
  if (rvfcHandle && typeof video.cancelVideoFrameCallback === 'function') {
    try { video.cancelVideoFrameCallback(rvfcHandle); } catch (err) { /* ignore */ }
  }
  rvfcHandle = 0;
  if (rafHandle) { cancelAnimationFrame(rafHandle); rafHandle = 0; }
  updatePlayUI();
}

// ---------------------------------------------------------------------------
// Source layer
// ---------------------------------------------------------------------------
function loadSource(url, name, isLocal, sizeBytes) {
  stopLoop();
  state.playing = false;
  if (video.dataset.objUrl) {
    try { URL.revokeObjectURL(video.dataset.objUrl); } catch (err) { /* ignore */ }
    delete video.dataset.objUrl;
  }
  if (isLocal && url.startsWith('blob:')) video.dataset.objUrl = url;
  pendingLoad = { name, isLocal: !!isLocal, sizeBytes: sizeBytes || 0 };
  state.source = { loaded: false, name, w: 0, h: 0, duration: 0, isLocal: !!isLocal, sizeBytes: sizeBytes || 0 };
  lastOutputStyled = null;
  state.captureScale = 1;
  try { video.pause(); } catch (err) { /* ignore */ }
  try { audioEl.pause(); audioEl.removeAttribute('src'); audioEl.load(); } catch (err) { /* ignore */ }
  video.removeAttribute('src');
  try { video.load(); } catch (err) { /* ignore */ }
  els.placeholder.classList.remove('hidden');
  els.phTitle.textContent = 'Loading video…';
  els.phText.textContent = name;
  els.phUploadBtn.classList.add('hidden');
  els.sourceMeta.hidden = true;
  els.stageBar.classList.add('hidden');
  els.compareHandle.hidden = true;
  video.src = url;
  audioEl.src = url;
  try { video.load(); } catch (err) { /* ignore */ }
  try { audioEl.load(); } catch (err) { /* ignore */ }
  updateCatalogActive();
  updateHudLive();
}

function setPlaceholderIdle() {
  els.phTitle.textContent = 'Make video art in your browser';
  els.phText.textContent = 'Pick a clip from the catalog or load one from your device.';
  els.phUploadBtn.classList.remove('hidden');
}

function maybeCaptureThumb() {
  const target = pendingThumb;
  if (!target || state.exporting || !state.source.loaded) return;
  if (activeCatalogIndex !== target.idx) return;
  if (thumbStore.peek(target.key)) { pendingThumb = null; return; }
  thumbStore.captureFromVideo(target.key, video, state.source.duration, {
    isValid: () => pendingThumb === target && activeCatalogIndex === target.idx && state.source.loaded && !state.exporting,
  });
}

function startPlaybackAfterLoad() {
  if (!state.source.loaded) return;
  if (els.canvas.width !== getOutputSize().w || els.canvas.height !== getOutputSize().h) {
    updateCanvasDimensions();
  }
  resetAllTemporal();
  renderOnce();
  if (!state.exporting) {
    audioRouter.resume();
    video.muted = state.muted;
    try {
      const p = video.play();
      if (p && typeof p.catch === 'function') p.catch(() => { updatePlayUI(); });
    } catch (err) { /* ignore */ }
    maybeCaptureThumb();
  }
  updatePlayUI();
}

function onLoadedMetadata() {
  if (!pendingLoad) return;
  const w = video.videoWidth;
  const h = video.videoHeight;
  if (!w || !h) return; // error handler will report
  const pending = pendingLoad;
  pendingLoad = null;
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
  state.source = {
    loaded: true,
    name: pending.name,
    isLocal: pending.isLocal,
    sizeBytes: pending.sizeBytes,
    w,
    h,
    duration,
  };
  resetAllTemporal();
  els.placeholder.classList.add('hidden');
  setPlaceholderIdle();
  els.stageBar.classList.remove('hidden');
  updateCanvasDimensions();
  updateSourceUI();
  updateEstimateAndInfo();
  updateCompareUI();
  updateHudLive();
  updateStyleNote();
  updateCatalogActive();
  updatePlayUI();
  video.muted = state.muted;
  video.loop = state.loop;
  if (video.readyState >= 2) {
    requestAnimationFrame(startPlaybackAfterLoad);
  } else {
    video.addEventListener('loadeddata', () => requestAnimationFrame(startPlaybackAfterLoad), { once: true });
  }
}

function onVideoError() {
  const err = video.error;
  const hadPending = !!pendingLoad;
  const wasLoaded = state.source.loaded;
  if (!hadPending && !wasLoaded) return;
  const name = pendingLoad ? pendingLoad.name : state.source.name;
  pendingLoad = null;
  state.source.loaded = false;
  if (pendingThumb && pendingThumb.idx === activeCatalogIndex) pendingThumb = null;
  stopLoop();
  const codes = {
    1: 'loading was aborted',
    2: 'a network error occurred while loading the file',
    3: 'the video data could not be decoded',
    4: 'this browser does not support the video codec or container',
  };
  const detail = err && codes[err.code] ? codes[err.code] : 'the browser could not decode this file';
  showBanner(`Cannot play “${name}”: ${detail}. Use an MP4 (H.264/AAC) video, or load another file.`, 'error', 15000);
  els.placeholder.classList.remove('hidden');
  els.phTitle.textContent = 'Unsupported video';
  els.phText.textContent = 'This browser could not decode the file. Try an MP4 (H.264) video or choose another file.';
  els.phUploadBtn.classList.remove('hidden');
  els.sourceMeta.hidden = true;
  els.stageBar.classList.add('hidden');
  els.compareHandle.hidden = true;
  updateCatalogActive();
  updateHudLive();
  updatePlayUI();
}

function seekToForExport(t) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      video.removeEventListener('seeked', onSeeked);
      clearTimeout(timer);
      resolve();
    };
    const onSeeked = () => {
      requestAnimationFrame(() => requestAnimationFrame(finish));
    };
    const timer = setTimeout(finish, 1500);
    if (!video.seeking && Math.abs((video.currentTime || 0) - t) < 0.0008 && video.readyState >= 2) {
      requestAnimationFrame(() => requestAnimationFrame(finish));
      return;
    }
    video.addEventListener('seeked', onSeeked);
    try {
      video.currentTime = t;
    } catch (err) {
      finish();
    }
  });
}

function initVideoEvents() {
  video.addEventListener('loadedmetadata', onLoadedMetadata);
  video.addEventListener('error', onVideoError);
  video.addEventListener('play', () => {
    state.playing = true;
    startLoop();
    maybeCaptureThumb();
    updatePlayUI();
  });
  video.addEventListener('pause', () => {
    state.playing = false;
    // During export the recorder briefly pauses the video to rewind; keep the render loop alive.
    if (!state.exporting) stopLoop();
    updatePlayUI();
  });
  video.addEventListener('ended', () => {
    if (state.exporting) { updatePlayUI(); return; }
    if (state.loop && state.source.loaded) {
      try { video.currentTime = 0; } catch (err) { /* ignore */ }
      const p = video.play();
      if (p && typeof p.catch === 'function') p.catch(() => { updatePlayUI(); });
    } else {
      updatePlayUI();
    }
  });
  video.addEventListener('seeked', () => {
    if (state.exporting) {
      // Offline export seeks on purpose; live export handles its own catch-up seeks
      // and throttled rendering inside the export clock.
      if (state.exportMode === 'live') updateTimeUI();
      return;
    }
    if (!state.source.loaded) return;
    resetAllTemporal();
    renderOnce();
    updateTimeUI();
    maybeCaptureThumb();
  });
  // Unlock the shared AudioContext on the first user gesture.
  const unlock = () => { audioRouter.resume(); };
  window.addEventListener('pointerdown', unlock, { once: true, capture: true });
}

// ---------------------------------------------------------------------------
// Catalog
// ---------------------------------------------------------------------------
function resolveCatalogUrl(path) {
  const rel = path.startsWith('./') ? path : './' + String(path).replace(/^\/+/, '');
  return encodeURI(rel).replace(/#/g, '%23').replace(/\?/g, '%3F');
}

function isSafeRelativeAsset(p) {
  if (typeof p !== 'string' || !p) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(p)) return false;
  if (p.startsWith('/') || p.includes('..') || p.includes('\\')) return false;
  return true;
}

function isSafeCatalogItem(item) {
  if (!item || typeof item.path !== 'string' || typeof item.file !== 'string') return false;
  if (!isSafeRelativeAsset(item.path)) return false;
  if (/sample\s*video/i.test(item.path) || /sample\s*video/i.test(item.file)) return false;
  return true;
}

function displayNameFor(item) {
  if (item.name && String(item.name).trim()) return String(item.name);
  return String(item.file).replace(/\.[^.]+$/, '');
}

function applyThumbToRef(ref, thumb) {
  if (thumb && thumb.src) {
    ref.img.onload = () => {
      ref.thumbEl.classList.remove('failed');
      ref.thumbEl.classList.add('loaded');
    };
    ref.img.onerror = () => {
      ref.thumbEl.classList.remove('loaded');
      ref.thumbEl.classList.add('failed');
    };
    ref.img.src = thumb.src;
    if (thumb.dur > 0) {
      ref.durEl.textContent = fmtTime(thumb.dur);
      ref.durEl.hidden = false;
    }
  } else {
    ref.thumbEl.classList.remove('loaded');
    ref.thumbEl.classList.add('failed');
  }
}

function applyThumb(key, thumb) {
  for (const ref of catalogRefs) {
    if (ref.key === key) applyThumbToRef(ref, thumb);
  }
}

// Optional static cover image from catalog.json (item.thumb / item.thumbnail / item.poster).
// Only image files are allowed here; video paths are rejected so videos never load until click.
function directThumbUrl(item) {
  const direct = item && (item.thumb || item.thumbnail || item.poster);
  if (typeof direct !== 'string' || !direct) return '';
  if (!isSafeRelativeAsset(direct)) return '';
  if (/sample\s*video/i.test(direct)) return '';
  if (!/\.(jpe?g|png|webp|avif|gif)(\?|#|$)/i.test(direct)) return '';
  return resolveCatalogUrl(direct);
}

function applyDirectThumb(ref, url) {
  ref.img.loading = 'lazy';
  ref.img.onload = () => {
    ref.thumbEl.classList.remove('failed');
    ref.thumbEl.classList.add('loaded');
  };
  ref.img.onerror = () => {
    ref.img.onerror = null;
    ref.thumbEl.classList.remove('loaded');
    ref.thumbEl.classList.add('failed');
  };
  ref.img.src = url;
}

function computeCatalogMatches() {
  const q = catalogQuery.trim().toLowerCase();
  if (!q) return catalogItems.map((_, i) => i);
  const out = [];
  for (let i = 0; i < catalogHaystacks.length; i++) {
    if (catalogHaystacks[i].includes(q)) out.push(i);
  }
  return out;
}

function updateCatalogMore() {
  if (!els.catalogMore) return;
  const more = catalogRenderedCount < catalogMatches.length;
  els.catalogMore.hidden = !more;
  if (more) {
    els.catalogMore.textContent = `Showing ${catalogRenderedCount} of ${catalogMatches.length} · scroll for more`;
  }
}

function applyCatalogFilter() {
  catalogMatches = computeCatalogMatches();
  const total = catalogItems.length;
  const shown = catalogMatches.length;
  const q = catalogQuery.trim();
  if (q && total) els.catalogStatus.textContent = `${shown} of ${total}`;
  else els.catalogStatus.textContent = total ? `${total} videos` : 'No videos';
  if (total && shown === 0) {
    els.catalogEmpty.textContent = `No videos match “${q}”.`;
    els.catalogEmpty.hidden = false;
  } else {
    els.catalogEmpty.hidden = true;
  }
  renderCatalogMatches();
}

function buildCatalogRow(item, idx) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'catalog-item';
  btn.dataset.index = String(idx);
  btn.setAttribute('role', 'listitem');
  btn.disabled = state.exporting;
  if (idx === activeCatalogIndex && (state.source.loaded || !!pendingLoad)) btn.classList.add('active');

  const thumbEl = document.createElement('span');
  thumbEl.className = 'catalog-thumb';
  const img = document.createElement('img');
  img.className = 'thumb-img';
  img.alt = '';
  img.width = 256;
  img.height = 144;
  img.decoding = 'async';
  img.loading = 'lazy';
  const fb = document.createElement('span');
  fb.className = 'thumb-fallback';
  fb.setAttribute('aria-hidden', 'true');
  fb.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><rect x="4.5" y="6" width="15" height="12" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M10 9.6l5 2.4-5 2.4z" fill="currentColor"/></svg>';
  thumbEl.append(img, fb);

  const info = document.createElement('span');
  info.className = 'catalog-info';
  const nameEl = document.createElement('span');
  nameEl.className = 'catalog-name';
  nameEl.textContent = displayNameFor(item);
  const meta = document.createElement('span');
  meta.className = 'catalog-meta';
  const chip = document.createElement('span');
  chip.className = 'ext-chip';
  chip.textContent = String(item.ext || 'video').toUpperCase();
  const size = document.createElement('span');
  size.textContent = item.sizeBytes ? formatBytes(item.sizeBytes) : '';
  const dur = document.createElement('span');
  dur.hidden = true;
  meta.append(chip, size, dur);
  info.append(nameEl, meta);

  const check = document.createElement('span');
  check.className = 'catalog-check';
  check.setAttribute('aria-hidden', 'true');
  check.textContent = '✓';
  btn.append(thumbEl, info, check);
  btn.addEventListener('click', () => selectCatalog(idx));

  const key = thumbnailKey(item);
  const ref = { key, idx, item, btn, thumbEl, img, durEl: dur };
  catalogRefs.push(ref);
  const cached = thumbStore.peek(key);
  if (cached) {
    applyThumbToRef(ref, cached);
  } else {
    const direct = directThumbUrl(item);
    if (direct) applyDirectThumb(ref, direct);
  }
  return btn;
}

function appendCatalogChunk() {
  if (catalogRenderedCount >= catalogMatches.length) { updateCatalogMore(); return; }
  const next = Math.min(catalogMatches.length, catalogRenderedCount + CATALOG_CHUNK);
  const frag = document.createDocumentFragment();
  for (let m = catalogRenderedCount; m < next; m++) {
    const idx = catalogMatches[m];
    frag.append(buildCatalogRow(catalogItems[idx], idx));
  }
  catalogRenderedCount = next;
  els.catalogList.append(frag);
  updateCatalogMore();
}

function renderCatalogMatches() {
  els.catalogList.innerHTML = '';
  catalogRefs = [];
  catalogRenderedCount = 0;
  if (!catalogMatches.length) {
    updateCatalogMore();
    return;
  }
  appendCatalogChunk();
}

function updateCatalogActive() {
  for (const ref of catalogRefs) {
    const on = ref.idx === activeCatalogIndex && (state.source.loaded || !!pendingLoad);
    ref.btn.classList.toggle('active', on);
    ref.btn.disabled = state.exporting;
  }
}

function selectCatalog(idx) {
  if (state.exporting) return;
  const item = catalogItems[idx];
  if (!item) return;
  activeCatalogIndex = idx;
  pendingThumb = { key: thumbnailKey(item), idx };
  audioRouter.resume();
  loadSource(resolveCatalogUrl(item.path), displayNameFor(item), false, item.sizeBytes || 0);
  updateCatalogActive();
}

async function loadCatalog() {
  els.catalogStatus.textContent = 'Loading…';
  els.catalogSearchWrap.hidden = true;
  try {
    const res = await fetch('./catalog.json', { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    const list = Array.isArray(data && data.videos) ? data.videos : [];
    catalogItems = list.filter(isSafeCatalogItem);
    catalogHaystacks = catalogItems.map((item) => `${displayNameFor(item)} ${item.file || ''}`.toLowerCase());
    els.catalogSearchWrap.hidden = catalogItems.length === 0;
    applyCatalogFilter();
  } catch (err) {
    catalogItems = [];
    catalogHaystacks = [];
    catalogMatches = [];
    renderCatalogMatches();
    els.catalogStatus.textContent = 'Unavailable';
    els.catalogEmpty.textContent = 'Catalog unavailable. Load a local file instead.';
    els.catalogEmpty.hidden = false;
    showBanner('Could not load ./catalog.json. Open VidConvert from GitHub Pages or a local web server, or load a video from your device.', 'warn', 10000);
  }
}

function initCatalogSearch() {
  if (!els.catalogSearch) return;
  els.catalogSearch.addEventListener('input', () => {
    catalogQuery = els.catalogSearch.value || '';
    applyCatalogFilter();
  });
}

function maybeLoadMoreCatalog() {
  if (catalogRenderedCount >= catalogMatches.length) return;
  const p = els.panels;
  if (p.scrollTop + p.clientHeight >= p.scrollHeight - CATALOG_LOAD_AHEAD) appendCatalogChunk();
}

function initCatalogScroll() {
  els.panels.addEventListener('scroll', () => {
    if (catalogScrollScheduled) return;
    catalogScrollScheduled = true;
    requestAnimationFrame(() => {
      catalogScrollScheduled = false;
      maybeLoadMoreCatalog();
    });
  }, { passive: true });
}

// ---------------------------------------------------------------------------
// Source UI / controls
// ---------------------------------------------------------------------------
function updateSourceUI() {
  const src = state.source;
  if (!src.loaded) {
    els.sourceMeta.hidden = true;
    els.stageBar.classList.add('hidden');
    return;
  }
  els.sourceMeta.hidden = false;
  els.stageBar.classList.remove('hidden');
  els.sourceName.textContent = src.name;
  els.sourceDims.textContent = `${src.w}×${src.h}`;
  els.sourceDuration.textContent = fmtTime(src.duration);
  els.sourceSize.textContent = src.sizeBytes ? formatBytes(src.sizeBytes) : (src.isLocal ? 'Local file' : '—');
  els.timeLabel.textContent = `0:00 / ${fmtTime(src.duration)}`;
  els.seekTime.textContent = `0:00 / ${fmtTime(src.duration)}`;
}

function updateTimeUI() {
  if (!state.source.loaded) return;
  const t = video.currentTime || 0;
  const d = state.source.duration || 0;
  const text = `${fmtTime(t)} / ${fmtTime(d)}`;
  els.timeLabel.textContent = text;
  els.seekTime.textContent = text;
  if (document.activeElement !== els.seekRange) {
    els.seekRange.value = d > 0 ? String(Math.round(clamp(t / d, 0, 1) * 1000)) : '0';
  }
  updateRangeFill(els.seekRange);
}

function initSourceControls() {
  els.fileInput.addEventListener('change', () => {
    const file = els.fileInput.files && els.fileInput.files[0];
    els.fileInput.value = '';
    if (file) loadLocalFile(file);
  });
  els.phUploadBtn.addEventListener('click', () => {
    if (state.exporting) return;
    audioRouter.resume();
    els.fileInput.click();
  });
  els.stage.addEventListener('dragover', (e) => { e.preventDefault(); });
  els.stage.addEventListener('drop', (e) => {
    e.preventDefault();
    if (state.exporting) return;
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) loadLocalFile(f);
  });
  els.loopCheck.addEventListener('change', () => {
    if (state.exporting) { els.loopCheck.checked = state.loop; return; }
    state.loop = els.loopCheck.checked;
    video.loop = state.loop;
  });
  els.seekRange.addEventListener('input', () => {
    if (state.exporting || !state.source.loaded) return;
    const d = state.source.duration || 0;
    const target = (parseFloat(els.seekRange.value) / 1000) * d;
    els.seekTime.textContent = `${fmtTime(target)} / ${fmtTime(d)}`;
    updateRangeFill(els.seekRange);
    try { video.currentTime = target; } catch (err) { /* ignore */ }
  });
}

function loadLocalFile(file) {
  if (!file || state.exporting) return;
  const looksVideo = (file.type && file.type.startsWith('video/')) || /\.(mp4|m4v|webm|mov|mkv|ogv|ogg|avi|3gp)$/i.test(file.name || '');
  if (!looksVideo) {
    showBanner('That file does not look like a video. Choose an MP4, WebM, MOV or MKV file.', 'warn', 7000);
    return;
  }
  activeCatalogIndex = -1;
  pendingThumb = null;
  audioRouter.resume();
  let url;
  try { url = URL.createObjectURL(file); } catch (err) {
    showBanner('Could not open the local file: ' + (err && err.message ? err.message : String(err)), 'error', 8000);
    return;
  }
  loadSource(url, file.name || 'Local video', true, file.size || 0);
  updateCatalogActive();
}

function togglePlay() {
  if (!state.source.loaded || state.exporting) return;
  audioRouter.resume();
  if (video.paused) {
    const p = video.play();
    if (p && typeof p.catch === 'function') p.catch(() => showBanner('Playback was blocked by the browser. Tap Play again.', 'warn', 4000));
  } else {
    video.pause();
  }
}

function toggleMute() {
  if (state.exporting) return;
  state.muted = !state.muted;
  video.muted = state.muted;
  if (!state.muted) audioRouter.resume();
  updatePlayUI();
}

function initStageControls() {
  els.playBtn.addEventListener('click', togglePlay);
  els.muteBtn.addEventListener('click', toggleMute);
  els.canvas.addEventListener('click', () => { if (state.compare.mode !== 'wipe') togglePlay(); });
  els.compareQuick.addEventListener('click', () => {
    if (state.exporting) return;
    state.compare.mode = state.compare.mode === 'wipe' ? 'off' : 'wipe';
    syncCompareUI();
    if (state.source.loaded) renderOnce();
  });
  els.hudToggle.addEventListener('click', () => {
    const hidden = els.hud.classList.toggle('hud-hidden');
    els.hudToggle.setAttribute('aria-pressed', hidden ? 'false' : 'true');
  });
  els.hudHead.addEventListener('click', () => {
    const collapsed = els.hud.classList.toggle('collapsed');
    els.hudHead.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  });
}

// ---------------------------------------------------------------------------
// Compare controls
// ---------------------------------------------------------------------------
function updateCompareUI() {
  const compareOn = state.source.loaded && state.compare.mode !== 'off' && !state.exporting;
  els.wrap.classList.toggle('compare-on', compareOn);
  els.compareHandle.hidden = !(state.source.loaded && state.compare.mode === 'wipe' && !state.exporting);
  els.compareHandle.style.left = `${state.compare.split * 100}%`;
}

function syncCompareUI() {
  els.compareMode.value = state.compare.mode;
  els.compareSplit.value = String(Math.round(state.compare.split * 100));
  els.vCompareSplit.textContent = `${Math.round(state.compare.split * 100)}%`;
  els.compareInclude.checked = state.compare.includeInExport;
  updateRangeFill(els.compareSplit);
  updateCompareUI();
  updatePlayUI();
}

function setCompareSplit(v) {
  state.compare.split = clamp(v, 0.03, 0.97);
  els.compareSplit.value = String(Math.round(state.compare.split * 100));
  els.vCompareSplit.textContent = `${Math.round(state.compare.split * 100)}%`;
  els.compareHandle.style.left = `${state.compare.split * 100}%`;
  updateRangeFill(els.compareSplit);
  if (state.source.loaded && !state.exporting) renderOnce();
}

function initCompareControls() {
  els.compareMode.addEventListener('change', () => {
    if (state.exporting) { els.compareMode.value = state.compare.mode; return; }
    state.compare.mode = els.compareMode.value;
    updateCompareUI();
    updatePlayUI();
    if (state.source.loaded) renderOnce();
  });
  els.compareSplit.addEventListener('input', () => {
    if (state.exporting) return;
    setCompareSplit(parseFloat(els.compareSplit.value) / 100);
  });
  els.compareInclude.addEventListener('change', () => {
    state.compare.includeInExport = els.compareInclude.checked;
    updateEstimateAndInfo();
  });
  els.compareHandle.addEventListener('pointerdown', (e) => {
    if (state.exporting || state.compare.mode !== 'wipe') return;
    dragCompare = true;
    try { els.compareHandle.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    e.preventDefault();
  });
  els.compareHandle.addEventListener('pointermove', (e) => {
    if (!dragCompare) return;
    const rect = els.canvas.getBoundingClientRect();
    if (!rect.width) return;
    const x = (e.clientX - rect.left) / rect.width;
    setCompareSplit(x);
  });
  const endDrag = (e) => {
    if (!dragCompare) return;
    dragCompare = false;
    try { els.compareHandle.releasePointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  };
  els.compareHandle.addEventListener('pointerup', endDrag);
  els.compareHandle.addEventListener('pointercancel', endDrag);
}

// ---------------------------------------------------------------------------
// Tabs / sheet / HUD / play UI
// ---------------------------------------------------------------------------
function switchTab(name) {
  state.tab = name;
  document.querySelectorAll('.tab').forEach((b) => {
    const on = b.dataset.tab === name;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  });
  document.querySelectorAll('.panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${name}`);
  });
  els.sheet.classList.remove('collapsed');
  els.sheetToggle.setAttribute('aria-expanded', 'true');
  els.panels.scrollTop = 0;
}

function initTabs() {
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });
  els.sheetToggle.addEventListener('click', () => {
    const collapsed = els.sheet.classList.toggle('collapsed');
    els.sheetToggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    els.sheetToggle.setAttribute('aria-label', collapsed ? 'Expand controls' : 'Collapse controls');
    requestAnimationFrame(layoutCanvas);
  });
}

function updatePlayUI() {
  const playing = !video.paused && !video.ended && state.playing;
  els.iconPlay.classList.toggle('hidden', playing);
  els.iconPause.classList.toggle('hidden', !playing);
  els.playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  els.iconMuted.classList.toggle('hidden', !state.muted);
  els.iconSound.classList.toggle('hidden', state.muted);
  els.muteBtn.setAttribute('aria-label', state.muted ? 'Unmute' : 'Mute');
  const mode = state.compare.mode;
  els.compareQuick.setAttribute('aria-pressed', mode !== 'off' ? 'true' : 'false');
  els.compareQuick.textContent = mode === 'wipe' ? 'Wipe On' : mode === 'side' ? 'Side-by-Side' : 'Compare';
  updateCompareUI();
}

function updateHudLive() {
  const loaded = state.source.loaded;
  const backend = UNICODE_STYLES.has(state.style)
    ? 'Canvas2D'
    : (state.lastInfo && state.lastInfo.backend ? state.lastInfo.backend : (shaderEngine.available ? 'WebGL2' : 'Canvas2D'));
  let W = state.outW;
  let H = state.outH;
  if (loaded && (!W || !H)) {
    const sz = getOutputSize();
    W = sz.w; H = sz.h;
  }
  const fps = loaded && state.playing ? state.fps : 0;
  els.hudSummary.textContent = loaded ? `${state.playing ? `${fps} fps` : 'Paused'} · ${backend} · ${W}×${H}` : 'No source loaded';
  els.hudFps.textContent = loaded ? (state.playing ? `${fps} fps` : 'paused') : '—';
  if (!shaderEngine.available && !UNICODE_STYLES.has(state.style)) {
    els.hudBackend.textContent = 'Canvas2D (CPU fallback)';
  } else if (UNICODE_STYLES.has(state.style)) {
    els.hudBackend.textContent = 'Canvas2D (text grid)';
  } else {
    els.hudBackend.textContent = loaded ? 'WebGL2 (GPU multi-pass)' : 'WebGL2 ready';
  }
  const capScale = state.captureScale || 1;
  const liveScaled = state.exporting && state.exportMode === 'live' && capScale < 0.999;
  els.hudRes.textContent = loaded ? `${W}×${H} @ ${state.params.resolution}×` + (liveScaled ? ` · live ${Math.round(capScale * 100)}%` : '') : '—';
  let detail = state.lastInfo && loaded ? state.lastInfo.detail : (STYLE_LABELS[state.style] || state.style);
  if (loaded && state.lastInfo && state.lastInfo.fallback) detail += ` · ${state.lastInfo.fallback}`;
  els.hudDetail.textContent = loaded ? detail : '—';
  els.hudGlyphs.textContent = glyphSupportText + (loaded && state.lastInfo && state.lastInfo.fallback ? ` · ${state.lastInfo.fallback}` : '');
  els.hudEstimate.textContent = state.estimateText || '—';
  els.hudToggle.setAttribute('aria-pressed', els.hud.classList.contains('hud-hidden') ? 'false' : 'true');
}

// ---------------------------------------------------------------------------
// Export tab / codec info / progress
// ---------------------------------------------------------------------------
function updateCodecChips(probeResult) {
  els.codecOrder.innerHTML = '';
  probeResult.candidates.forEach((c, i) => {
    const chip = document.createElement('span');
    chip.className = 'codec-chip' + (c.supported ? ' ok' : '') + (probeResult.selected === c ? ' chosen' : '');
    chip.textContent = `${i + 1}. ${c.mime} ${c.supported ? '✓' : '✗'}`;
    els.codecOrder.append(chip);
  });
}

function updateEstimateAndInfo() {
  const probeResult = exportEngine.probeCodecs();
  if (probeResult.selected) {
    els.codec.textContent = `${probeResult.selected.mime} → .${probeResult.selected.ext}`;
  } else if (!probeResult.hasMediaRecorder) {
    els.codec.textContent = 'MediaRecorder unavailable';
  } else {
    els.codec.textContent = 'No supported codec found';
  }
  updateCodecChips(probeResult);
  const fps = Math.round(state.params.targetFps) || 30;
  const mode = els.exportMode.value === 'offline' ? 'offline' : 'live';
  const br = parseFloat(els.exportBitrate.value) || 10;
  const audioKbps = els.exportAudio.checked ? 128 : 0;
  const dur = state.source.loaded ? state.source.duration : 0;
  const est = ((br * 1000 + audioKbps) * 1000 * dur) / 8;
  const loaded = state.source.loaded;
  const sz = loaded ? getOutputSize() : { w: 0, h: 0 };
  els.outputInfo.textContent = loaded ? `${sz.w}×${sz.h} · ${fps} fps · ${br} Mbps` : '—';
  els.estimate.textContent = loaded ? `≈ ${formatBytes(est)} (${dur.toFixed(1)} s)` : '—';
  els.framesInfo.textContent = loaded
    ? (mode === 'offline' ? `${Math.max(1, Math.floor(dur * fps))} frames (1/${fps}s steps)` : `~${Math.round(dur * fps)} captured frames`)
    : '—';
  state.estimateText = loaded ? `${br} Mbps ≈ ${formatBytes(est)}` : '—';
  updateHudLive();
}

function setProgressUI(pct, label, meta, etaText) {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  els.eoFill.style.width = p + '%';
  els.fill.style.width = p + '%';
  els.eoPercent.textContent = p + '%';
  els.percent.textContent = p + '%';
  els.progressBar.setAttribute('aria-valuenow', String(p));
  els.eoTitle.textContent = label;
  els.progressLabel.textContent = label;
  els.eoMeta.textContent = meta;
  els.frameInfo.textContent = meta;
  els.eta.textContent = etaText;
}

function updateExportProgress(info) {
  const pct = (info.progress || 0) * 100;
  let title, meta, eta;
  if (info.phase === 'preparing') {
    title = 'Preparing export…';
    meta = 'Initialising recorder';
    eta = 'ETA —';
  } else if (info.phase === 'mixing') {
    title = 'Mixing original audio';
    meta = `Audio pass ${fmtTime(info.currentTime)} / ${fmtTime(info.duration)}${info.bytes ? ' · ' + formatBytes(info.bytes) : ''}`;
    eta = 'ETA ' + formatEta(info.etaMs);
  } else if (info.mode === 'offline') {
    title = 'Offline frame-step export';
    meta = `Frame ${info.frame}/${info.totalFrames} · ${fmtTime(info.currentTime)} / ${fmtTime(info.duration)}${info.bytes ? ' · ' + formatBytes(info.bytes) : ''}`;
    eta = 'ETA ' + formatEta(info.etaMs);
  } else {
    title = 'Live stream export';
    const resNote = state.captureScale < 0.999 ? ` · ${Math.round(state.captureScale * 100)}% internal res` : '';
    meta = `Recording ${fmtTime(info.currentTime)} / ${fmtTime(info.duration)}${info.bytes ? ' · ' + formatBytes(info.bytes) : ''}${resNote}`;
    eta = 'ETA ' + formatEta(info.etaMs);
  }
  setProgressUI(pct, title, meta, eta);
}

function setExportBusy(busy) {
  els.startBtn.hidden = busy;
  els.startBtn.disabled = busy;
  els.cancelBtn.hidden = !busy;
  els.cancelBtn.disabled = !busy;
  els.exportOverlay.hidden = !busy;
  els.progressWrap.hidden = !busy;
  if (busy) els.result.hidden = true;
  const sel = '[data-param], #style-select, #file-input, #loop-check, #seek-range, #play-btn, #mute-btn, #compare-quick, #compare-handle, #e-mode, #e-bitrate, #e-audio, #s-compareMode, #s-compareSplit, #s-compareExport, .catalog-item, #placeholder-upload';
  document.querySelectorAll(sel).forEach((el) => {
    if (el === els.cancelBtn || el === els.eoCancel) return;
    el.disabled = busy;
  });
  els.sheet.classList.toggle('is-busy', busy);
  if (busy) {
    els.compareHandle.hidden = true;
  } else {
    updateCompareUI();
    updateCatalogActive();
    maybeCaptureThumb();
  }
}

function initExportControls() {
  els.exportMode.addEventListener('change', updateEstimateAndInfo);
  els.exportBitrate.addEventListener('change', updateEstimateAndInfo);
  els.exportAudio.addEventListener('change', updateEstimateAndInfo);
  els.startBtn.addEventListener('click', startExport);
  const cancel = () => { if (state.exporting) exportEngine.cancel(); };
  els.cancelBtn.addEventListener('click', cancel);
  els.eoCancel.addEventListener('click', cancel);
}

// Time one render at a temporary internal-resolution scale.
function measureLiveRenderMs(scale, compareOverride) {
  state.captureScale = scale;
  const t0 = performance.now();
  const info = renderCurrentFrame(compareOverride);
  const ms = performance.now() - t0;
  return info ? ms : 0;
}

// Pick the largest internal render scale that fits inside the frame interval, or
// switch to offline frame-step export when even the minimum scale cannot keep up.
function chooseLiveCapture(fps, compareOverride) {
  const frameMs = 1000 / fps;
  const budget = frameMs * LIVE_FRAME_BUDGET;
  state.captureScale = 1;
  let ms = exportEngine.getRenderSampleMs();
  if (!(ms > 0)) ms = measureLiveRenderMs(1, compareOverride);
  if (!(ms > 0)) {
    state.captureScale = 1;
    return { mode: 'live', scale: 1, ms };
  }
  if (ms <= budget) {
    state.captureScale = 1;
    return { mode: 'live', scale: 1, ms };
  }
  let scale = clamp(Math.sqrt((budget * 0.9) / ms), LIVE_MIN_SCALE, 1);
  ms = measureLiveRenderMs(scale, compareOverride);
  let tries = 0;
  while (ms > budget && scale > LIVE_MIN_SCALE + 1e-6 && tries < 2) {
    const next = clamp(scale * Math.sqrt((budget * 0.85) / ms), LIVE_MIN_SCALE, 1);
    scale = clamp(Math.min(next, scale * 0.92), LIVE_MIN_SCALE, 1);
    ms = measureLiveRenderMs(scale, compareOverride);
    tries++;
  }
  if (ms > frameMs && scale > LIVE_MIN_SCALE + 1e-6) {
    scale = LIVE_MIN_SCALE;
    ms = measureLiveRenderMs(scale, compareOverride);
  }
  if (ms > frameMs) {
    state.captureScale = 1;
    return { mode: 'offline', scale: 1, ms };
  }
  state.captureScale = scale;
  return { mode: 'live', scale, ms };
}

async function startExport() {
  if (state.exporting) return;
  if (!state.source.loaded) {
    showBanner('Load a video before exporting.', 'warn', 5000);
    switchTab('source');
    return;
  }
  if (!exportEngine.canExport()) {
    showBanner('This browser cannot record canvas video (MediaRecorder or canvas.captureStream is missing).', 'error', 9000);
    return;
  }
  const probeResult = exportEngine.probeCodecs();
  if (!probeResult.selected) {
    showBanner('No supported MediaRecorder video format was found in this browser.', 'error', 9000);
    return;
  }
  const requestedMode = els.exportMode.value === 'offline' ? 'offline' : 'live';
  const fps = Math.min(60, Math.max(1, Math.round(state.params.targetFps) || 30));
  const bitrateMbps = parseFloat(els.exportBitrate.value) || 10;
  const includeAudio = els.exportAudio.checked;
  const includeCompare = els.compareInclude.checked;
  const duration = state.source.duration;
  if (!(duration > 0.05)) {
    showBanner('This video has no usable duration for export.', 'error', 7000);
    return;
  }
  const exportCompare = includeCompare
    ? { mode: state.compare.mode, split: state.compare.split }
    : OFF_COMPARE;

  // --- Pick live capture quality, or switch slow styles to offline frame-step export. ---
  let mode = requestedMode;
  let autoOffline = false;
  let liveScale = 1;
  if (requestedMode === 'live') {
    const pick = chooseLiveCapture(fps, exportCompare);
    if (pick.mode === 'offline') {
      mode = 'offline';
      autoOffline = true;
    } else {
      liveScale = pick.scale;
    }
  }
  state.captureScale = mode === 'live' ? liveScale : 1;

  // --- Gesture-time audio unlock and playback start (important for iOS Safari) ---
  const resumePromise = audioRouter.resume();
  if (includeAudio) {
    audioRouter.ensure();
    audioRouter.setMonitor(false);
  }
  if (mode === 'offline') {
    try { video.pause(); } catch (err) { /* ignore */ }
    video.loop = state.loop;
    if (includeAudio) {
      audioRouter.connectElement(audioEl);
      try { audioEl.pause(); audioEl.currentTime = 0; audioEl.muted = false; audioEl.volume = 1; } catch (err) { /* ignore */ }
      try {
        const ap = audioEl.play();
        if (ap && typeof ap.catch === 'function') ap.catch(() => {});
      } catch (err) { /* ignore */ }
    }
  } else {
    try { audioEl.pause(); } catch (err) { /* ignore */ }
    video.loop = false;
    try { video.currentTime = 0; } catch (err) { /* ignore */ }
    video.muted = includeAudio ? false : state.muted;
    if (includeAudio) audioRouter.setMonitor(!state.muted);
    try {
      const pp = video.play();
      if (pp && typeof pp.catch === 'function') pp.catch(() => {});
    } catch (err) { /* ignore */ }
  }

  if (autoOffline) {
    els.exportMode.value = 'offline';
    showBanner('This style is too slow for live capture. Switched to Offline Frame-Step Export so every frame can render.', 'warn', 10000);
  } else if (mode === 'live' && liveScale < 0.999) {
    showBanner(`Live export renders at ${Math.round(liveScale * 100)}% internal resolution to keep every frame moving. Use Offline export for full detail.`, 'info', 9000);
  }

  state.exporting = true;
  state.exportMode = mode;
  state.exportIncludeCompare = includeCompare;
  stopLoop();
  if (mode !== 'live') { try { video.pause(); } catch (err) { /* ignore */ } }
  setExportBusy(true);
  switchTab('export');
  setProgressUI(0, 'Preparing export…', mode === 'offline' ? 'Preparing offline frames' : 'Preparing live capture', 'ETA —');
  updateEstimateAndInfo();

  const opts = {
    mode,
    fps,
    bitrateMbps,
    includeAudio,
    duration,
    onProgress: updateExportProgress,
  };
  if (mode === 'live') {
    opts.prepareLive = async () => {
      // Pause and seek to frame 0 before recording, then render that frame at the chosen
      // internal resolution. Playback starts right after the recorder starts.
      try { video.pause(); } catch (err) { /* ignore */ }
      try { video.currentTime = 0; } catch (err) { /* ignore */ }
      await seekToForExport(0);
      // Make sure the seek really landed at frame 0 before recording starts.
      if (video.seeking || Math.abs(video.currentTime || 0) > 0.002) {
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            video.removeEventListener('seeked', finish);
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(finish, 1500);
          video.addEventListener('seeked', finish, { once: true });
          if (!video.seeking) finish();
        });
      }
      if (!state.source.loaded) throw new Error('The source video is no longer available.');
      resetAllTemporal();
      renderCurrentFrame(exportCompare);
      updateTimeUI();
    };
    opts.onLiveHoldFrame = holdOutputFrame;
    opts.onLiveStart = async () => {
      // The gesture-time play() unlocked the element; start playback from 0 together with recording.
      startLoop();
      if (video.ended) { try { video.currentTime = 0; } catch (err) { /* ignore */ } }
      if (video.paused) {
        try {
          const p = video.play();
          if (p && typeof p.then === 'function') await p;
        } catch (err) {
          throw new Error('The browser blocked video playback. Tap Start Export again.');
        }
      }
      startLoop();
      return performance.now();
    };
    opts.onLiveEnd = async () => {
      stopLoop();
      try { video.pause(); } catch (err) { /* ignore */ }
      video.muted = state.muted;
      video.loop = state.loop;
      audioRouter.setMonitor(true);
    };
  } else {
    opts.seekTo = (t) => seekToForExport(t);
    opts.renderFrame = async () => { renderCurrentFrame(exportCompare); };
  }

  try {
    if (resumePromise && typeof resumePromise.catch === 'function') await resumePromise.catch(() => {});
    const result = await exportEngine.start(opts);
    if (downloadUrl) {
      try { URL.revokeObjectURL(downloadUrl); } catch (err) { /* ignore */ }
    }
    downloadUrl = URL.createObjectURL(result.blob);
    els.downloadLink.href = downloadUrl;
    els.downloadLink.download = `vidconvert-${sanitizeFileName(state.source.name)}.${result.ext}`;
    els.downloadLink.textContent = `Download ${result.ext.toUpperCase()} (${formatBytes(result.size)})`;
    els.resultText.textContent = `Export complete: ${formatBytes(result.size)} · ${result.baseMime} · ${fps} fps · ${bitrateMbps} Mbps`;
    els.result.hidden = false;
    setProgressUI(100, 'Export complete', `${formatBytes(result.size)} written`, 'Done');
    showBanner(`Export finished (${formatBytes(result.size)}). Tap Download to save the file.`, 'success', 8000);
  } catch (err) {
    if (err && (err.name === 'ExportCancelledError' || err instanceof ExportCancelledError)) {
      showBanner('Export cancelled. No file was saved.', 'warn', 5000);
    } else {
      // eslint-disable-next-line no-console
      console.error('[VidConvert] Export failed:', err);
      showBanner('Export failed: ' + (err && err.message ? err.message : String(err)), 'error', 12000);
    }
  } finally {
    stopLoop();
    try { video.pause(); } catch (err) { /* ignore */ }
    video.muted = state.muted;
    video.loop = state.loop;
    audioRouter.setMonitor(true);
    try { audioEl.pause(); audioEl.currentTime = 0; } catch (err) { /* ignore */ }
    state.captureScale = 1;
    state.exporting = false;
    state.exportMode = '';
    setExportBusy(false);
    layoutCanvas();
    resetAllTemporal();
    if (state.source.loaded) renderOnce();
    updateEstimateAndInfo();
    updatePlayUI();
  }
}

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------
function init() {
  video.muted = true;
  video.playsInline = true;
  initGlyphUI();
  initParamControls();
  syncAllControlsFromState();
  syncAllRangeFills();
  initStyleTiles();
  initSourceControls();
  initCatalogSearch();
  initCatalogScroll();
  initStageControls();
  initCompareControls();
  initExportControls();
  initTabs();
  initVideoEvents();
  switchTab('source');
  updateStylePanels();
  syncCompareUI();
  updatePlayUI();
  updateEstimateAndInfo();
  updateSourceUI();
  updateHudLive();
  layoutCanvas();
  if (!shaderEngine.available) {
    showBanner('WebGL2 is not available in this browser. Using the Canvas2D CPU fallback.', 'warn', 9000);
  }
  els.styleSelect.addEventListener('change', () => {
    if (state.exporting) { els.styleSelect.value = state.style; return; }
    applyStyle(els.styleSelect.value);
  });
  window.addEventListener('resize', layoutCanvas);
  window.addEventListener('orientationchange', () => setTimeout(layoutCanvas, 150));
  window.addEventListener('pagehide', () => thumbStore.saveNow());
  document.addEventListener('visibilitychange', () => { if (document.hidden) thumbStore.saveNow(); });
  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => layoutCanvas());
    ro.observe(els.stage);
  }
  // Start with the HUD collapsed so the preview stays clean on every screen size.
  els.hud.classList.add('collapsed');
  els.hudHead.setAttribute('aria-expanded', 'false');
  setInterval(updateTimeUI, 250);
  loadCatalog();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
