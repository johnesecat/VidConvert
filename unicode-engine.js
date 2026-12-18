// unicode-engine.js — Extreme-detail Unicode / ASCII text-grid renderer (Canvas2D backend).
// Six encoders: Braille 2x4, Quadrant 2x2, Half-Block 1x2, Sextant 2x3, Edge-Directional, Luminance Ramps.
// Streaming, constant memory: all typed arrays and canvases are reused across frames.

import {
  FONT_STACK, BRAILLE_CHARS, QUADRANT_CHARS, SEXTANT_CHARS, RAMPS, splitGlyphs, resolveRampKey,
} from './glyph-probe.js';

const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
const CELL_ASPECT = 5 / 3; // terminal cell height / width

const PALETTE_MODES = {
  crt: { fg: [57, 255, 20], bg: [2, 10, 4] },
  amber: { fg: [255, 176, 0], bg: [13, 8, 0] },
  wb: { fg: [255, 255, 255], bg: [0, 0, 0] },
  bw: { fg: [0, 0, 0], bg: [255, 255, 255] },
};

const CP_STR = new Map();
function cpStr(cp) {
  let s = CP_STR.get(cp);
  if (s === undefined) {
    s = String.fromCodePoint(cp);
    CP_STR.set(cp, s);
  }
  return s;
}

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function smoothstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}
function pack15(r, g, b) {
  const ri = clamp(Math.round(r), 0, 255) >> 3;
  const gi = clamp(Math.round(g), 0, 255) >> 3;
  const bi = clamp(Math.round(b), 0, 255) >> 3;
  return (ri << 10) | (gi << 5) | bi;
}

const MODE_LABELS = {
  braille: 'Braille 2×4',
  quadrant: 'Quadrant 2×2',
  halfblock: 'Half-Block 1×2',
  sextant: 'Sextant 2×3',
  edge: 'Edge-Directional ASCII',
  ramp: 'Luminance Ramp',
};

export class UnicodeEngine {
  constructor(probe) {
    this.probe = probe;
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { alpha: false });
    this.W = 0;
    this.H = 0;
    this.gridKey = '';
    this.needReset = true;
    this.lastModeKey = '';
    this.cssCache = new Array(32768).fill(null);
    this.sampleCanvas = document.createElement('canvas');
    this.sctx = this.sampleCanvas.getContext('2d', { willReadFrequently: true });
    this.glowCanvas = document.createElement('canvas');
    this.glowCtx = this.glowCanvas.getContext('2d', { willReadFrequently: true });
    this.scanPattern = null;
    this.scanPatternKey = '';
    this.toneLut = new Uint8Array(256);
    this.toneKey = '';
    this.rampCache = { key: '', chars: [], cps: [] };
  }

  resetTemporal() {
    this.needReset = true;
  }

  css(idx) {
    let s = this.cssCache[idx];
    if (s) return s;
    const r5 = idx >> 10;
    const g5 = (idx >> 5) & 31;
    const b5 = idx & 31;
    const r = (r5 << 3) | (r5 >> 2);
    const g = (g5 << 3) | (g5 >> 2);
    const b = (b5 << 3) | (b5 >> 2);
    s = `rgb(${r},${g},${b})`;
    this.cssCache[idx] = s;
    return s;
  }

  updateToneLut(brightness, gamma) {
    const key = `${brightness.toFixed(3)}|${gamma.toFixed(3)}`;
    if (key === this.toneKey) return;
    this.toneKey = key;
    const lut = this.toneLut;
    for (let i = 0; i < 256; i++) {
      let v = i / 255 + brightness;
      v = v < 0 ? 0 : v > 1 ? 1 : v;
      v = Math.pow(v, gamma);
      lut[i] = Math.round(v * 255);
    }
  }

  getRamp(rampKey, customRamp) {
    let key = rampKey;
    let str;
    if (rampKey === 'custom') {
      str = customRamp && customRamp.length ? customRamp : RAMPS.standard;
      key = `custom:${str}`;
    } else {
      str = RAMPS[rampKey] || RAMPS.standard;
    }
    if (this.rampCache.key !== key) {
      const chars = splitGlyphs(str);
      if (!chars.length) chars.push(' ');
      this.rampCache = { key, chars, cps: chars.map((c) => c.codePointAt(0)) };
    }
    return this.rampCache;
  }

  resolve(params) {
    const sup = this.probe.supported;
    let mode = params.style.replace('unicode-', '');
    let fallback = null;
    if (mode === 'sextant' && !sup.sextant) {
      mode = sup.quadrant ? 'quadrant' : sup.halfblock ? 'halfblock' : 'ramp';
      fallback = 'Sextant glyphs unavailable — using ' + MODE_LABELS[mode];
    }
    if (mode === 'quadrant' && !sup.quadrant) {
      mode = sup.halfblock ? 'halfblock' : 'ramp';
      fallback = 'Quadrant glyphs unavailable — using ' + MODE_LABELS[mode];
    }
    if (mode === 'braille' && !sup.braille) {
      mode = sup.halfblock ? 'halfblock' : 'ramp';
      fallback = 'Braille glyphs unavailable — using ' + MODE_LABELS[mode];
    }
    if (mode === 'halfblock' && !sup.halfblock) {
      mode = 'ramp';
      fallback = 'Half-block glyphs unavailable — using ' + MODE_LABELS[mode];
    }
    let rampKey = 'standard';
    if (mode === 'ramp' || mode === 'edge') {
      rampKey = resolveRampKey(params.rampSet, this.probe);
      if (mode === 'ramp' && rampKey !== params.rampSet) {
        fallback = 'Ramp glyphs unavailable — using Standard ramp';
      }
    }
    const useBox = mode === 'edge' ? sup.box : false;
    const useDiag = mode === 'edge' ? sup.box && sup.diagonals : false;
    if (mode === 'edge' && !sup.box) fallback = 'Box-drawing glyphs unavailable — using ASCII edges';
    return { mode, rampKey, useBox, useDiag, fallback };
  }

  ensureGrid(outW, outH, mode, cellSize) {
    const cellW = clamp(cellSize, 4, 64);
    const cols = Math.max(1, Math.floor(outW / cellW));
    const rows = Math.max(1, Math.floor(outH / (cellW * CELL_ASPECT)));
    let sc = 1, sr = 1;
    if (mode === 'braille') { sc = 2; sr = 4; }
    else if (mode === 'quadrant') { sc = 2; sr = 2; }
    else if (mode === 'sextant') { sc = 2; sr = 3; }
    else if (mode === 'halfblock') { sc = 1; sr = 2; }
    const sw = cols * sc;
    const sh = rows * sr;
    const key = `${outW}x${outH}|${mode}|${cols}x${rows}`;
    if (key !== this.gridKey) {
      this.gridKey = key;
      this.cols = cols; this.rows = rows;
      this.cw = outW / cols; this.ch = outH / rows;
      this.sc = sc; this.sr = sr;
      this.sw = sw; this.sh = sh;
      this.cells = cols * rows;
      this.samples = sw * sh;
      this.sampleCanvas.width = sw;
      this.sampleCanvas.height = sh;
      this.lum = new Float32Array(this.samples);
      this.prevLum = new Float32Array(this.samples);
      this.errBuf = new Float32Array(this.samples);
      this.bits = new Uint8Array(this.samples);
      this.sum = new Float64Array((sw + 1) * (sh + 1));
      this.chars = new Uint32Array(this.cells);
      this.fg = new Uint16Array(this.cells);
      this.bg = new Uint16Array(this.cells);
      this.magBuf = new Float32Array(this.cells);
      this.tanBuf = new Float32Array(this.cells);
      this.claheLuts = new Float32Array(64 * 256);
      this.claheHist = new Int32Array(256);
      this.needReset = true;
    }
    return { cols, rows, sw, sh, cw: this.cw, ch: this.ch };
  }

  // -------------------------------------------------------------------------
  // CLAHE (contrast limited adaptive histogram equalisation) on luminance
  // -------------------------------------------------------------------------
  applyCLAHE(lum, w, h) {
    const tilesX = clamp(Math.floor(w / 12), 2, 8);
    const tilesY = clamp(Math.floor(h / 12), 2, 8);
    const tileW = Math.ceil(w / tilesX);
    const tileH = Math.ceil(h / tilesY);
    const luts = this.claheLuts;
    const hist = this.claheHist;
    const clipFactor = 2.5;
    for (let ty = 0; ty < tilesY; ty++) {
      const y0 = ty * tileH;
      const y1 = Math.min(h, y0 + tileH);
      for (let tx = 0; tx < tilesX; tx++) {
        const x0 = tx * tileW;
        const x1 = Math.min(w, x0 + tileW);
        hist.fill(0);
        let count = 0;
        for (let y = y0; y < y1; y++) {
          let idx = y * w + x0;
          for (let x = x0; x < x1; x++, idx++) {
            const b = clamp(Math.round(lum[idx] * 255), 0, 255);
            hist[b]++;
            count++;
          }
        }
        const limit = Math.max(1, Math.floor((count / 256) * clipFactor));
        let excess = 0;
        for (let b = 0; b < 256; b++) {
          if (hist[b] > limit) { excess += hist[b] - limit; hist[b] = limit; }
        }
        const add = Math.floor(excess / 256);
        let rem = excess - add * 256;
        let cdf = 0;
        const base = (ty * tilesX + tx) * 256;
        for (let b = 0; b < 256; b++) {
          let v = hist[b] + add + (rem > 0 ? 1 : 0);
          if (rem > 0) rem--;
          cdf += v;
          luts[base + b] = count > 0 ? cdf / count : b / 255;
        }
      }
    }
    // Bilinear interpolation between tile LUTs.
    for (let y = 0; y < h; y++) {
      const fy = clamp(((y + 0.5) / h) * tilesY - 0.5, 0, tilesY - 1);
      const ty0 = Math.floor(fy);
      const ty1 = Math.min(tilesY - 1, ty0 + 1);
      const wy = fy - ty0;
      for (let x = 0; x < w; x++) {
        const idx = y * w + x;
        const bin = clamp(Math.round(lum[idx] * 255), 0, 255);
        const fx = clamp(((x + 0.5) / w) * tilesX - 0.5, 0, tilesX - 1);
        const tx0 = Math.floor(fx);
        const tx1 = Math.min(tilesX - 1, tx0 + 1);
        const wx = fx - tx0;
        const l00 = luts[(ty0 * tilesX + tx0) * 256 + bin];
        const l10 = luts[(ty0 * tilesX + tx1) * 256 + bin];
        const l01 = luts[(ty1 * tilesX + tx0) * 256 + bin];
        const l11 = luts[(ty1 * tilesX + tx1) * 256 + bin];
        const top = l00 + (l10 - l00) * wx;
        const bot = l01 + (l11 - l01) * wx;
        lum[idx] = top + (bot - top) * wy;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Main render
  // -------------------------------------------------------------------------
  render(frame) {
    const { video, outW, outH, params } = frame;
    const resolved = this.resolve(params);
    const { mode, rampKey, useBox, useDiag, fallback } = resolved;
    if (outW !== this.W || outH !== this.H) {
      this.W = outW; this.H = outH;
      this.canvas.width = outW;
      this.canvas.height = outH;
      this.needReset = true;
    }
    const grid = this.ensureGrid(outW, outH, mode, params.cellSize);
    const { cols, rows, sw, sh, cw, ch } = grid;
    const modeKey = `${mode}|${rampKey}|${params.rampSet}|${params.customRamp}`;
    if (modeKey !== this.lastModeKey) {
      this.lastModeKey = modeKey;
      this.needReset = true;
    }
    const temporal = clamp(params.temporal || 0, 0, 0.85);
    const reset = this.needReset || frame.resetTemporal;
    this.needReset = false;

    this.updateToneLut(params.brightness || 0, params.gamma || 1);
    const lut = this.toneLut;

    // 1. Sample the current video frame into the small grid canvas.
    const sctx = this.sctx;
    sctx.imageSmoothingEnabled = true;
    try { sctx.imageSmoothingQuality = 'high'; } catch (_) { /* optional */ }
    sctx.drawImage(video, 0, 0, sw, sh);
    const img = sctx.getImageData(0, 0, sw, sh);
    const data = img.data;

    // 2. Luminance (tone-adjusted).
    const lum = this.lum;
    const n = sw * sh;
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      lum[i] = (0.299 * lut[data[p]] + 0.587 * lut[data[p + 1]] + 0.114 * lut[data[p + 2]]) / 255;
    }

    // 3. Adaptive contrast (CLAHE).
    if (params.clahe) this.applyCLAHE(lum, sw, sh);

    // 4. Temporal anti-flicker: single previous-frame luminance buffer (EMA gated by motion).
    const prev = this.prevLum;
    if (temporal > 0.0005 && !reset) {
      for (let i = 0; i < n; i++) {
        const cur = lum[i];
        const pv = prev[i];
        const d = Math.abs(cur - pv);
        const gate = 1 - smoothstep(0.035, 0.16, d);
        const out = cur + (pv - cur) * (temporal * gate);
        lum[i] = out;
        prev[i] = out;
      }
    } else {
      for (let i = 0; i < n; i++) prev[i] = lum[i];
    }

    // 5. Polarity (invert + black-on-white ink polarity) -> workLum stored in lum.
    const effInvert = !!params.invert;
    const bwFlip = params.colorMode === 'bw';
    for (let i = 0; i < n; i++) {
      let v = effInvert ? 1 - lum[i] : lum[i];
      if (bwFlip) v = 1 - v;
      lum[i] = v;
    }

    // 6. Mode-specific encoding.
    const colorMode = params.colorMode || 'fullrgb';
    const pal = PALETTE_MODES[colorMode] || null;
    const ramp = this.getRamp(rampKey, params.customRamp);
    let uniformBg = 0;
    let perCellBg = false;
    let setKey = 'ramp';

    if (mode === 'braille' || mode === 'quadrant' || mode === 'sextant') {
      setKey = mode;
      this.computeBits(params, sw, sh);
      if (pal) {
        uniformBg = pack15(pal.bg[0], pal.bg[1], pal.bg[2]);
        perCellBg = false;
        this.encodeBlocks(mode, cols, rows, data, lut, colorMode, pal, uniformBg, false);
      } else {
        perCellBg = true;
        uniformBg = 0;
        this.encodeBlocks(mode, cols, rows, data, lut, colorMode, null, uniformBg, perCellBg);
      }
    } else if (mode === 'halfblock') {
      setKey = 'halfblock';
      perCellBg = true;
      uniformBg = 0;
      this.encodeHalfBlocks(cols, rows, data, lut, colorMode, pal);
    } else if (mode === 'ramp') {
      setKey = 'ramp';
      this.encodeRamp(cols, rows, data, lut, params, ramp, colorMode, pal);
      if (pal) { uniformBg = pack15(pal.bg[0], pal.bg[1], pal.bg[2]); perCellBg = false; }
      else { uniformBg = 0; perCellBg = colorMode !== 'fullrgb'; }
    } else {
      // edge
      setKey = useBox ? 'edge' : 'asciiEdge';
      this.encodeEdge(cols, rows, data, lut, params, ramp, colorMode, pal, useBox, useDiag);
      if (pal) { uniformBg = pack15(pal.bg[0], pal.bg[1], pal.bg[2]); perCellBg = false; }
      else { uniformBg = 0; perCellBg = colorMode !== 'fullrgb'; }
    }

    // 7. Draw glyphs.
    this.drawGrid(mode, setKey, cols, rows, cw, ch, uniformBg, perCellBg, params);

    // 8. Optional CRT glow (real blurred bloom) and scanlines.
    if (params.glow > 0.01) this.applyGlow(params.glow);
    if (params.scanlines) this.applyScanlines();

    return {
      backend: 'Canvas2D',
      detail: `${MODE_LABELS[mode]} · ${cols}×${rows} cells`,
      fallback,
    };
  }

  // -------------------------------------------------------------------------
  // Thresholding / dithering -> bits
  // -------------------------------------------------------------------------
  computeBits(params, sw, sh) {
    const lum = this.lum;
    const bits = this.bits;
    const dither = params.dither || 'none';
    const adaptive = params.threshold === 'adaptive';
    const n = sw * sh;
    const sum = this.sum;
    const stride = sw + 1;
    if (adaptive) {
      sum.fill(0);
      for (let y = 0; y < sh; y++) {
        let rowSum = 0;
        const rowBase = (y + 1) * stride;
        const prevBase = y * stride;
        for (let x = 0; x < sw; x++) {
          rowSum += lum[y * sw + x];
          sum[rowBase + x + 1] = sum[prevBase + x + 1] + rowSum;
        }
      }
    }
    const R = 2;
    const thresholdAt = (x, y, val) => {
      if (!adaptive) return 0.5;
      const x0 = x - R < 0 ? 0 : x - R;
      const x1 = x + R >= sw ? sw - 1 : x + R;
      const y0 = y - R < 0 ? 0 : y - R;
      const y1 = y + R >= sh ? sh - 1 : y + R;
      const a = sum[y1 * stride + x1 + 1] - sum[y0 * stride + x1 + 1] - sum[y1 * stride + x0] + sum[y0 * stride + x0];
      const lm = a / ((x1 - x0 + 1) * (y1 - y0 + 1));
      return Math.abs(val - lm) < 0.02 ? 0.5 : lm;
    };

    if (dither === 'none') {
      for (let y = 0, i = 0; y < sh; y++) {
        for (let x = 0; x < sw; x++, i++) {
          const v = lum[i];
          bits[i] = v >= thresholdAt(x, y, v) ? 1 : 0;
        }
      }
    } else if (dither === 'bayer') {
      for (let y = 0, i = 0; y < sh; y++) {
        const by = (y & 3) * 4;
        for (let x = 0; x < sw; x++, i++) {
          const v = lum[i];
          const t = thresholdAt(x, y, v);
          const bv = (BAYER4[by + (x & 3)] + 0.5) / 16;
          bits[i] = v >= t - 0.5 + bv ? 1 : 0;
        }
      }
    } else {
      // Error diffusion (Atkinson or Floyd-Steinberg).
      const err = this.errBuf;
      err.set(lum);
      const atkinson = dither === 'atkinson';
      for (let y = 0; y < sh; y++) {
        const row = y * sw;
        for (let x = 0; x < sw; x++) {
          const i = row + x;
          const v = err[i];
          const t = thresholdAt(x, y, v);
          const bit = v >= t ? 1 : 0;
          bits[i] = bit;
          const e = v - bit;
          if (atkinson) {
            const e8 = e * 0.125;
            if (x + 1 < sw) err[i + 1] += e8;
            if (x + 2 < sw) err[i + 2] += e8;
            if (y + 1 < sh) {
              if (x > 0) err[i + sw - 1] += e8;
              err[i + sw] += e8;
              if (x + 1 < sw) err[i + sw + 1] += e8;
            }
            if (y + 2 < sh) err[i + 2 * sw] += e8;
          } else {
            if (x + 1 < sw) err[i + 1] += e * 0.4375;
            if (y + 1 < sh) {
              if (x > 0) err[i + sw - 1] += e * 0.1875;
              err[i + sw] += e * 0.3125;
              if (x + 1 < sw) err[i + sw + 1] += e * 0.0625;
            }
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Block encoders (Braille / Quadrant / Sextant)
  // -------------------------------------------------------------------------
  encodeBlocks(mode, cols, rows, data, lut, colorMode, pal, uniformBg, perCellBg) {
    const sc = this.sc, sr = this.sr, sw = this.sw;
    const bits = this.bits;
    const chars = this.chars, fg = this.fg, bg = this.bg;
    const palFg = pal ? pack15(pal.fg[0], pal.fg[1], pal.fg[2]) : 0;
    const palBg = pal ? pack15(pal.bg[0], pal.bg[1], pal.bg[2]) : 0;
    const needColors = !pal;
    const subCount = sc * sr;
    for (let cy = 0; cy < rows; cy++) {
      for (let cx = 0; cx < cols; cx++) {
        const c = cy * cols + cx;
        let mask = 0;
        let tr = 0, tg = 0, tb = 0, onR = 0, onG = 0, onB = 0, offR = 0, offG = 0, offB = 0, onN = 0, offN = 0;
        for (let sy = 0; sy < sr; sy++) {
          const srow = (cy * sr + sy) * sw + cx * sc;
          for (let sx = 0; sx < sc; sx++) {
            const si = srow + sx;
            const bit = bits[si];
            if (mode === 'braille') {
              // left column: sy 0..3 -> bits 0,1,2,6 ; right column: sy 0..3 -> bits 3,4,5,7
              if (bit) mask |= 1 << (sx === 0 ? [0, 1, 2, 6][sy] : [3, 4, 5, 7][sy]);
            } else if (mode === 'quadrant') {
              // bit0 TL, bit1 TR, bit2 BL, bit3 BR
              if (bit) mask |= 1 << (sy * 2 + sx);
            } else {
              // sextant: bit = col*3 + row (left col bits 0..2, right col bits 3..5)
              if (bit) mask |= 1 << (sx * 3 + sy);
            }
            if (needColors) {
              const p = si * 4;
              const r = lut[data[p]], g = lut[data[p + 1]], b = lut[data[p + 2]];
              tr += r; tg += g; tb += b;
              if (bit) { onR += r; onG += g; onB += b; onN++; }
              else { offR += r; offG += g; offB += b; offN++; }
            }
          }
        }
        if (mode === 'braille') chars[c] = 0x2800 | mask;
        else if (mode === 'quadrant') chars[c] = QUADRANT_CHARS[mask].codePointAt(0);
        else chars[c] = SEXTANT_CHARS[mask].codePointAt(0);

        if (pal) {
          fg[c] = palFg;
          bg[c] = palBg;
          continue;
        }
                const inv = 1 / subCount;
        const ar = tr * inv, ag = tg * inv, ab = tb * inv;
        const onInv = onN > 0 ? 1 / onN : 0;
        const offInv = offN > 0 ? 1 / offN : 0;

        if (mode === 'braille' && colorMode === 'fullrgb') {
          // Full-color Braille: dot color = mean of ON sub-pixels, cell background = mean of OFF sub-pixels.
          // The extra contrast lift keeps every dot crisp while the background carries the true image color.
          const fr = onN > 0 ? onR * onInv : ar;
          const fgg = onN > 0 ? onG * onInv : ag;
          const fb = onN > 0 ? onB * onInv : ab;
          const br = offN > 0 ? offR * offInv : ar;
          const bgg = offN > 0 ? offG * offInv : ag;
          const bb = offN > 0 ? offB * offInv : ab;
          fg[c] = pack15(fr + (255 - fr) * 0.10, fgg + (255 - fgg) * 0.10, fb + (255 - fb) * 0.10);
          bg[c] = pack15(br * 0.90, bgg * 0.90, bb * 0.90);
          continue;
        }

        let fr, fgg, fb, br, bgg, bb;
        if (mode === 'braille') {
          fr = ar; fgg = ag; fb = ab;
          br = ar; bgg = ag; bb = ab;
        } else {
          fr = onN > 0 ? onR * onInv : ar;
          fgg = onN > 0 ? onG * onInv : ag;
          fb = onN > 0 ? onB * onInv : ab;
          br = offN > 0 ? offR * offInv : ar;
          bgg = offN > 0 ? offG * offInv : ag;
          bb = offN > 0 ? offB * offInv : ab;
        }
        if (colorMode === 'fullrgb') {
          fg[c] = pack15(fr, fgg, fb);
          bg[c] = pack15(br, bgg, bb);
        } else if (colorMode === 'dualtone') {
          fg[c] = pack15(fr + (255 - fr) * 0.35, fgg + (255 - fgg) * 0.35, fb + (255 - fb) * 0.35);
          bg[c] = pack15(br * 0.22, bgg * 0.22, bb * 0.22);
        } else {
          // tint
          fg[c] = pack15(fr + (255 - fr) * 0.7, fgg + (255 - fgg) * 0.7, fb + (255 - fb) * 0.7);
          bg[c] = pack15(br * 0.28, bgg * 0.28, bb * 0.28);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Half-block encoder (1x2, top RGB = text, bottom RGB = cell background)
  // -------------------------------------------------------------------------
  encodeHalfBlocks(cols, rows, data, lut, colorMode, pal) {
    const sw = this.sw;
    const lum = this.lum;
    const chars = this.chars, fg = this.fg, bg = this.bg;
    const palFg = pal ? pack15(pal.fg[0], pal.fg[1], pal.fg[2]) : 0;
    const palBg = pal ? pack15(pal.bg[0], pal.bg[1], pal.bg[2]) : 0;
    const topCp = 0x2580; // ▀
    for (let cy = 0; cy < rows; cy++) {
      const rowTop = (cy * 2) * sw;
      const rowBot = (cy * 2 + 1) * sw;
      for (let cx = 0; cx < cols; cx++) {
        const c = cy * cols + cx;
        chars[c] = topCp;
        const ti = rowTop + cx;
        const bi = rowBot + cx;
        if (pal) {
          const topOn = lum[ti] >= 0.5;
          const botOn = lum[bi] >= 0.5;
          fg[c] = topOn ? palFg : palBg;
          bg[c] = botOn ? palFg : palBg;
          continue;
        }
        const tp = ti * 4, bp = bi * 4;
        const tr = lut[data[tp]], tg = lut[data[tp + 1]], tb = lut[data[tp + 2]];
        const br = lut[data[bp]], bgc = lut[data[bp + 1]], bb = lut[data[bp + 2]];
        if (colorMode === 'fullrgb') {
          fg[c] = pack15(tr, tg, tb);
          bg[c] = pack15(br, bgc, bb);
        } else if (colorMode === 'dualtone') {
          const ar = (tr + br) * 0.5, ag = (tg + bgc) * 0.5, ab = (tb + bb) * 0.5;
          const dr = ar * 0.22, dg = ag * 0.22, db = ab * 0.22;
          const lr = ar + (255 - ar) * 0.45, lg = ag + (255 - ag) * 0.45, lb = ab + (255 - ab) * 0.45;
          const tl = lum[ti], bl = lum[bi];
          fg[c] = pack15(dr + (lr - dr) * tl, dg + (lg - dg) * tl, db + (lb - db) * tl);
          bg[c] = pack15(dr + (lr - dr) * bl, dg + (lg - dg) * bl, db + (lb - db) * bl);
        } else {
          // tint
          fg[c] = pack15(tr + (255 - tr) * 0.65, tg + (255 - tg) * 0.65, tb + (255 - tb) * 0.65);
          bg[c] = pack15(br * 0.28, bgc * 0.28, bb * 0.28);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Luminance ramp encoder
  // -------------------------------------------------------------------------
  encodeRamp(cols, rows, data, lut, params, ramp, colorMode, pal) {
    const lum = this.lum;
    const chars = this.chars, fg = this.fg, bg = this.bg;
    const cps = ramp.cps;
    const levels = cps.length - 1;
    const dither = params.dither || 'none';
    const palFg = pal ? pack15(pal.fg[0], pal.fg[1], pal.fg[2]) : 0;
    const palBg = pal ? pack15(pal.bg[0], pal.bg[1], pal.bg[2]) : 0;
    const idxBuf = this.errBuf;
    const cells = cols * rows;

    if (dither === 'atkinson' || dither === 'floyd') {
      for (let i = 0; i < cells; i++) idxBuf[i] = clamp(lum[i] * levels, 0, levels);
      const atkinson = dither === 'atkinson';
      for (let y = 0; y < rows; y++) {
        const row = y * cols;
        for (let x = 0; x < cols; x++) {
          const i = row + x;
          const v = clamp(idxBuf[i], 0, levels);
          const q = clamp(Math.round(v), 0, levels);
          const e = v - q;
          idxBuf[i] = q;
          if (atkinson) {
            const e8 = e * 0.125;
            if (x + 1 < cols) idxBuf[i + 1] += e8;
            if (x + 2 < cols) idxBuf[i + 2] += e8;
            if (y + 1 < rows) {
              if (x > 0) idxBuf[i + cols - 1] += e8;
              idxBuf[i + cols] += e8;
              if (x + 1 < cols) idxBuf[i + cols + 1] += e8;
            }
            if (y + 2 < rows) idxBuf[i + 2 * cols] += e8;
          } else {
            if (x + 1 < cols) idxBuf[i + 1] += e * 0.4375;
            if (y + 1 < rows) {
              if (x > 0) idxBuf[i + cols - 1] += e * 0.1875;
              idxBuf[i + cols] += e * 0.3125;
              if (x + 1 < cols) idxBuf[i + cols + 1] += e * 0.0625;
            }
          }
        }
      }
    }

    for (let y = 0; y < rows; y++) {
      const by = (y & 3) * 4;
      for (let x = 0; x < cols; x++) {
        const c = y * cols + x;
        const v = lum[c];
        let idx;
        if (dither === 'bayer') {
          const bv = (BAYER4[by + (x & 3)] + 0.5) / 16;
          idx = clamp(Math.floor(v * levels + bv), 0, levels);
        } else if (dither === 'atkinson' || dither === 'floyd') {
          idx = clamp(idxBuf[c], 0, levels);
        } else {
          idx = clamp(Math.round(v * levels), 0, levels);
        }
        chars[c] = cps[idx];
        if (pal) {
          fg[c] = palFg;
          bg[c] = palBg;
          continue;
        }
        const p = c * 4;
        const r = lut[data[p]], g = lut[data[p + 1]], b = lut[data[p + 2]];
        if (colorMode === 'fullrgb') {
          fg[c] = pack15(r, g, b);
          bg[c] = 0;
        } else if (colorMode === 'dualtone') {
          fg[c] = pack15(r + (255 - r) * 0.35, g + (255 - g) * 0.35, b + (255 - b) * 0.35);
          bg[c] = pack15(r * 0.22, g * 0.22, b * 0.22);
        } else {
          fg[c] = pack15(r + (255 - r) * 0.7, g + (255 - g) * 0.7, b + (255 - b) * 0.7);
          bg[c] = pack15(r * 0.28, g * 0.28, b * 0.28);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Edge-directional structure ASCII (Sobel gradient -> contour glyphs)
  // -------------------------------------------------------------------------
  encodeEdge(cols, rows, data, lut, params, ramp, colorMode, pal, useBox, useDiag) {
    const lum = this.lum;
    const mag = this.magBuf;
    const tan = this.tanBuf;
    const chars = this.chars, fg = this.fg, bg = this.bg;
    const cps = ramp.cps;
    const levels = cps.length - 1;
    const palFg = pal ? pack15(pal.fg[0], pal.fg[1], pal.fg[2]) : 0;
    const palBg = pal ? pack15(pal.bg[0], pal.bg[1], pal.bg[2]) : 0;
    const L = (x, y) => {
      const xx = x < 0 ? 0 : x >= cols ? cols - 1 : x;
      const yy = y < 0 ? 0 : y >= rows ? rows - 1 : y;
      return lum[yy * cols + xx];
    };
    // Pass 1: Sobel gradient per cell.
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const tl = L(x - 1, y - 1), tm = L(x, y - 1), tr = L(x + 1, y - 1);
        const ml = L(x - 1, y), mr = L(x + 1, y);
        const bl = L(x - 1, y + 1), bm = L(x, y + 1), br = L(x + 1, y + 1);
        const gx = (tr + 2 * mr + br) - (tl + 2 * ml + bl);
        const gy = (bl + 2 * bm + br) - (tl + 2 * tm + tr);
        const c = y * cols + x;
        mag[c] = Math.sqrt(gx * gx + gy * gy);
        // Gradient angle theta = atan2(Gy, Gx); edge tangent = theta + 90 degrees.
        let t = Math.atan2(gy, gx) + Math.PI / 2;
        t = ((t % Math.PI) + Math.PI) % Math.PI;
        tan[c] = t;
      }
    }
    const sens = clamp(params.edgeSensitivity ?? 0.5, 0, 1);
    const thr = 0.06 + Math.pow(1 - sens, 1.6) * 1.1;
    const isEdge = (x, y) => {
      if (x < 0 || y < 0 || x >= cols || y >= rows) return false;
      return mag[y * cols + x] > thr;
    };
    // Box-drawing glyphs from edge connectivity: bits 1=L, 2=R, 4=U, 8=D.
    const BOX = {
      1: '─', 2: '─', 3: '─', 4: '│', 5: '┘', 6: '└', 7: '┴', 8: '│',
      9: '┐', 10: '┌', 11: '┬', 12: '│', 13: '┤', 14: '├', 15: '┼',
    };
    const BOX_BOLD = {
      1: '━', 2: '━', 3: '━', 4: '┃', 5: '┛', 6: '┗', 7: '┻', 8: '┃',
      9: '┓', 10: '┏', 11: '┳', 12: '┃', 13: '┫', 14: '┣', 15: '╋',
    };
    // Pass 2: choose glyphs.
    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < cols; x++) {
        const c = y * cols + x;
        const m = mag[c];
        let cp;
        if (m > thr) {
          const up = isEdge(x, y - 1), down = isEdge(x, y + 1);
          const left = isEdge(x - 1, y), right = isEdge(x + 1, y);
          const f = clamp((m - thr) / (thr * 1.6 + 0.15), 0, 1);
          const bits = (left ? 1 : 0) | (right ? 2 : 0) | (up ? 4 : 0) | (down ? 8 : 0);
          const deg = (tan[c] * 180) / Math.PI;
          if (useBox && bits) {
            // Connected contours become clean single or bold box-drawing lines, corners and tees.
            const table = f > 0.6 ? BOX_BOLD : BOX;
            cp = (table[bits] || '┼').codePointAt(0);
          } else if (useBox) {
            // Isolated edge cell: use its tangent direction.
            if (deg < 22.5 || deg >= 157.5) cp = (f > 0.6 ? '━' : '─').codePointAt(0);
            else if (deg >= 67.5 && deg < 112.5) cp = (f > 0.6 ? '┃' : '│').codePointAt(0);
            else if (deg >= 22.5 && deg < 67.5) cp = (useDiag ? '╲' : '\\').codePointAt(0);
            else cp = (useDiag ? '╱' : '/').codePointAt(0);
          } else if (bits) {
            // Plain ASCII connectivity fallback.
            const hasH = left || right;
            const hasV = up || down;
            if (hasH && hasV) cp = 0x2b; // +
            else if (hasH) cp = (f < 0.3 ? '_' : f < 0.65 ? '-' : '=').codePointAt(0);
            else cp = 0x7c; // |
          } else {
            if (deg < 22.5 || deg >= 157.5) cp = (f < 0.3 ? '_' : f < 0.65 ? '-' : '=').codePointAt(0);
            else if (deg >= 67.5 && deg < 112.5) cp = 0x7c; // |
            else if (deg >= 22.5 && deg < 67.5) cp = 0x5c; // \\
            else cp = 0x2f; // /
          }
        } else {
          const idx = clamp(Math.round(lum[c] * levels), 0, levels);
          cp = cps[idx];
        }
        chars[c] = cp;
        if (pal) {
          fg[c] = palFg;
          bg[c] = palBg;
          continue;
        }
        const p = c * 4;
        const r = lut[data[p]], g = lut[data[p + 1]], b = lut[data[p + 2]];
        if (colorMode === 'fullrgb') {
          fg[c] = pack15(r, g, b);
          bg[c] = 0;
        } else if (colorMode === 'dualtone') {
          fg[c] = pack15(r + (255 - r) * 0.35, g + (255 - g) * 0.35, b + (255 - b) * 0.35);
          bg[c] = pack15(r * 0.22, g * 0.22, b * 0.22);
        } else {
          fg[c] = pack15(r + (255 - r) * 0.7, g + (255 - g) * 0.7, b + (255 - b) * 0.7);
          bg[c] = pack15(r * 0.28, g * 0.28, b * 0.28);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Glyph drawing (run-batched rows, exact cell pitch via transform)
  // -------------------------------------------------------------------------
  drawGrid(mode, setKey, cols, rows, cw, ch, uniformBg, perCellBg, params) {
    const ctx = this.ctx;
    const W = this.W, H = this.H;
    const chars = this.chars, fg = this.fg, bg = this.bg;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';
    ctx.shadowBlur = 0;
    ctx.fillStyle = this.css(uniformBg);
    ctx.fillRect(0, 0, W, H);

    const weight = params.bold ? 700 : 400;
    const m = this.probe.getMetrics(setKey, weight);
    const sx = cw / m.advance;
    const sy = ch / m.height;
    const txBase = -m.inkLeft * sx;
    const tyBase = m.ascent * sy;
    ctx.font = `${weight} 100px ${FONT_STACK}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';

    const braille = mode === 'braille';
    const glyphOf = braille ? (cp) => BRAILLE_CHARS[cp & 0xff] : cpStr;
    const isBlank = braille ? (cp) => cp === 0x2800 : (cp) => cp === 0x20 || cp === 0x00a0;

    // Ramp sets such as Geometric Mix can contain narrow and wide symbols. When widths differ,
    // draw each glyph centered in its own cell so mixed-width ramps stay aligned.
    let mixedRamp = false;
    if (mode === 'ramp' || mode === 'edge') {
      const rc = this.rampCache.chars;
      if (rc.length) {
        let wMin = Infinity, wMax = 0;
        for (let k = 0; k < rc.length; k++) {
          const w = this.glyphWidth(rc[k], weight);
          if (w < wMin) wMin = w;
          if (w > wMax) wMax = w;
        }
        mixedRamp = wMax - wMin > 0.5;
      }
    }
    if (mixedRamp) {
      const sBase = Math.min(sy, sx);
      for (let r = 0; r < rows; r++) {
        const rowBase = r * cols;
        const yTop = r * ch;
        if (perCellBg) {
          let c = 0;
          while (c < cols) {
            const col = bg[rowBase + c];
            let c1 = c + 1;
            while (c1 < cols && bg[rowBase + c1] === col) c1++;
            ctx.fillStyle = this.css(col);
            ctx.fillRect(c * cw, yTop, (c1 - c) * cw + 0.6, ch + 0.6);
            c = c1;
          }
        }
        for (let c = 0; c < cols; c++) {
          const cp = chars[rowBase + c];
          if (isBlank(cp)) continue;
          const chStr = glyphOf(cp);
          const w = this.glyphWidth(chStr, weight);
          const s = Math.min(sBase, cw / Math.max(0.01, w));
          const x = c * cw + (cw - w * s) / 2;
          ctx.fillStyle = this.css(fg[rowBase + c]);
          ctx.setTransform(s, 0, 0, s, x, yTop + tyBase);
          ctx.fillText(chStr, 0, 0);
        }
      }
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      return;
    }

    for (let r = 0; r < rows; r++) {
      const rowBase = r * cols;
      const yTop = r * ch;
      // Background runs.
      if (perCellBg) {
        let c = 0;
        while (c < cols) {
          const col = bg[rowBase + c];
          let c1 = c + 1;
          while (c1 < cols && bg[rowBase + c1] === col) c1++;
          ctx.fillStyle = this.css(col);
          ctx.fillRect(c * cw, yTop, (c1 - c) * cw + 0.6, ch + 0.6);
          c = c1;
        }
      }
      // Glyph runs.
      let c = 0;
      while (c < cols) {
        const col = fg[rowBase + c];
        let c1 = c + 1;
        while (c1 < cols && fg[rowBase + c1] === col) c1++;
        let run = '';
        let ink = false;
        for (let k = c; k < c1; k++) {
          const cp = chars[rowBase + k];
          if (!ink && !isBlank(cp)) ink = true;
          run += glyphOf(cp);
        }
        if (ink) {
          ctx.fillStyle = this.css(col);
          ctx.setTransform(sx, 0, 0, sy, c * cw + txBase, yTop + tyBase);
          ctx.fillText(run, 0, 0);
        }
        c = c1;
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
  }

  // -------------------------------------------------------------------------
  // Post effects
  // -------------------------------------------------------------------------
  glyphWidth(ch, weight) {
    if (!this.glyphWidths) this.glyphWidths = new Map();
    const key = `${weight}|${ch}`;
    let w = this.glyphWidths.get(key);
    if (w === undefined) {
      w = this.ctx.measureText(ch).width || 1;
      this.glyphWidths.set(key, w);
    }
    return w;
  }

  applyGlow(strength) {
    const W = this.W, H = this.H;
    const gw = Math.max(2, Math.round(W / 4));
    const gh = Math.max(2, Math.round(H / 4));
    const gc = this.glowCanvas;
    if (gc.width !== gw || gc.height !== gh) {
      gc.width = gw;
      gc.height = gh;
      this.glowBuf = new Uint8ClampedArray(gw * gh * 4);
      this.glowTmp = new Uint8ClampedArray(gw * gh * 4);
    }
    const gctx = this.glowCtx;
    gctx.setTransform(1, 0, 0, 1, 0, 0);
    gctx.globalCompositeOperation = 'source-over';
    gctx.imageSmoothingEnabled = true;
    gctx.drawImage(this.canvas, 0, 0, gw, gh);
    const img = gctx.getImageData(0, 0, gw, gh);
    const src = img.data;
    // Keep only bright pixels so dark backgrounds do not wash out the glow.
    for (let i = 0; i < src.length; i += 4) {
      const lum = (0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2]) / 255;
      const gain = lum <= 0.18 ? 0 : Math.min(1, (lum - 0.18) / 0.55);
      src[i] *= gain; src[i + 1] *= gain; src[i + 2] *= gain; src[i + 3] = 255;
    }
    const tmp = this.glowTmp;
    const blurPass = (radius) => {
      // horizontal src -> tmp (sliding window)
      for (let y = 0; y < gh; y++) {
        const row = y * gw;
        let rSum = 0, gSum = 0, bSum = 0, count = 0;
        for (let k = 0; k <= radius && k < gw; k++) {
          const p = (row + k) * 4;
          rSum += src[p]; gSum += src[p + 1]; bSum += src[p + 2]; count++;
        }
        for (let x = 0; x < gw; x++) {
          const q = (row + x) * 4;
          tmp[q] = rSum / count; tmp[q + 1] = gSum / count; tmp[q + 2] = bSum / count; tmp[q + 3] = 255;
          const add = x + radius + 1;
          if (add < gw) {
            const p = (row + add) * 4;
            rSum += src[p]; gSum += src[p + 1]; bSum += src[p + 2]; count++;
          }
          const sub = x - radius;
          if (sub >= 0) {
            const p = (row + sub) * 4;
            rSum -= src[p]; gSum -= src[p + 1]; bSum -= src[p + 2]; count--;
          }
        }
      }
      // vertical tmp -> src (sliding window)
      for (let x = 0; x < gw; x++) {
        let rSum = 0, gSum = 0, bSum = 0, count = 0;
        for (let k = 0; k <= radius && k < gh; k++) {
          const p = (k * gw + x) * 4;
          rSum += tmp[p]; gSum += tmp[p + 1]; bSum += tmp[p + 2]; count++;
        }
        for (let y = 0; y < gh; y++) {
          const q = (y * gw + x) * 4;
          src[q] = rSum / count; src[q + 1] = gSum / count; src[q + 2] = bSum / count; src[q + 3] = 255;
          const add = y + radius + 1;
          if (add < gh) {
            const p = (add * gw + x) * 4;
            rSum += tmp[p]; gSum += tmp[p + 1]; bSum += tmp[p + 2]; count++;
          }
          const sub = y - radius;
          if (sub >= 0) {
            const p = (sub * gw + x) * 4;
            rSum -= tmp[p]; gSum -= tmp[p + 1]; bSum -= tmp[p + 2]; count--;
          }
        }
      }
    };
    blurPass(2);
    blurPass(4);
    gctx.putImageData(img, 0, 0);
    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'lighter';
    ctx.imageSmoothingEnabled = true;
    ctx.globalAlpha = Math.min(1, strength * 0.85);
    ctx.drawImage(gc, 0, 0, W, H);
    ctx.globalAlpha = Math.min(1, strength * 0.35);
    ctx.drawImage(gc, 0, 0, W, H);
    ctx.restore();
  }

  applyScanlines() {
    const W = this.W, H = this.H;
    const key = `${W}x${H}`;
    if (this.scanPatternKey !== key || !this.scanPattern) {
      const pc = document.createElement('canvas');
      pc.width = 1;
      pc.height = 3;
      const pctx = pc.getContext('2d');
      pctx.fillStyle = 'rgba(0,0,0,0.30)';
      pctx.fillRect(0, 0, 1, 1);
      this.scanPattern = this.ctx.createPattern(pc, 'repeat');
      this.scanPatternKey = key;
    }
    const ctx = this.ctx;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
    ctx.globalAlpha = 1;
    ctx.fillStyle = this.scanPattern;
    ctx.fillRect(0, 0, W, H);
    ctx.restore();
  }
}
