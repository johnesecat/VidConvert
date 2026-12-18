// cpu-engine.js — Canvas2D pixel-buffer fallback for every WebGL2 style.
// Uses real image-processing math (Scharr, XDoG, anisotropic Kuwahara, CMYK halftone,
// heatmap LUTs, Bayer palette dithering, blueprint bloom) with reused typed arrays.

import { THERMAL_LUTS, PALETTE_RGB, BLUEPRINT_SCHEMES } from './palettes.js';

const RAD = Math.PI / 180;

function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
function sstep(a, b, x) {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
}
function lerp(a, b, t) { return a + (b - a) * t; }

function hash2(ix, iy) {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}
function valueNoise(x, y) {
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  const u = fx * fx * (3 - 2 * fx), v = fy * fy * (3 - 2 * fy);
  const a = hash2(ix, iy), b = hash2(ix + 1, iy), c = hash2(ix, iy + 1), d = hash2(ix + 1, iy + 1);
  return lerp(lerp(a, b, u), lerp(c, d, u), v);
}

function makeBayer(n) {
  if (n === 1) return [[0]];
  const half = makeBayer(n / 2);
  const h = n / 2;
  const m = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < h; x++) {
      const v = half[y][x] * 4;
      m[y][x] = v;
      m[y][x + h] = v + 2;
      m[y + h][x] = v + 3;
      m[y + h][x + h] = v + 1;
    }
  }
  return m;
}
const BAYER_NORM = {};
for (const n of [2, 4, 8]) {
  const m = makeBayer(n);
  const f = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) f[y * n + x] = (m[y][x] + 0.5) / (n * n);
  BAYER_NORM[n] = f;
}

// Direction offsets (8 directions at given radius) for cheap morphological dilation.
function dirOffsets(radius) {
  const out = [[0, 0]];
  if (radius <= 0.01) return out;
  const diag = radius * 0.7071;
  out.push([radius, 0], [-radius, 0], [0, radius], [0, -radius]);
  out.push([diag, diag], [-diag, diag], [diag, -diag], [-diag, -diag]);
  if (radius > 1.5) {
    const h = radius * 0.5;
    const hd = h * 0.7071;
    out.push([h, 0], [-h, 0], [0, h], [0, -h], [hd, hd], [-hd, hd], [hd, -hd], [-hd, -hd]);
  }
  return out;
}

function stripe(coord, period) {
  let f = coord / period;
  f = f - Math.floor(f);
  const tri = Math.abs(f - 0.5) * 2;
  return sstep(0.55, 0.85, tri);
}

function hatchLayer(x, y, ang, period, width) {
  const c = Math.cos(ang), s = Math.sin(ang);
  let qx = x * c + y * s;
  const qy = -x * s + y * c;
  qx += Math.sin(qy * 0.085) * 1.5 + (valueNoise(qx * 0.09, qy * 0.09) - 0.5) * 2.6;
  const f = Math.abs((qx / period - Math.floor(qx / period)) - 0.5) * 2;
  return sstep(1 - width, 1 - width * 0.42, f);
}

function hatchInk(x, y, l, intensity) {
  if (intensity <= 0.001) return 0;
  const w = 0.24 + 0.22 * intensity;
  const t1 = sstep(0.78, 0.52, l);
  const t2 = sstep(0.55, 0.30, l);
  const t3 = sstep(0.32, 0.12, l);
  const h1 = hatchLayer(x, y, 0.785398, 7.5, w) * t1;
  const h2 = hatchLayer(x, y, -0.785398, 9.0, w) * t2;
  const h3 = hatchLayer(x, y, 0.087266, 9.5, w) * t3 * 0.85;
  return Math.max(h1, h2, h3) * clamp(intensity * 1.55, 0, 1);
}

function paperGrain(x, y) {
  const base = valueNoise(x * 0.72, y * 0.72);
  const fine = valueNoise(x * 2.9 + 17, y * 2.9 + 17);
  const fiber = valueNoise(x * 0.26, y * 2.1) * 0.6 + valueNoise(x * 1.5, y * 4.2) * 0.4;
  return base * 0.55 + fine * 0.25 + fiber * 0.35;
}

const XDOG_P = 12.0;
function xdogEps(sens) { return 0.36 - 0.20 * sens; }
function xdogPhi(sens) { return 20.0 + 16.0 * sens; }
function xdogInkRaw(g1, g2, eps, phi) {
  const u = g1 + XDOG_P * (g1 - g2);
  if (u >= eps) return 0;
  return clamp((eps - u) * phi, 0, 1);
}

export class CpuEngine {
  constructor() {
    this.canvas = document.createElement('canvas');
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.srcCanvas = document.createElement('canvas');
    this.sctx = this.srcCanvas.getContext('2d', { willReadFrequently: true });
    this.W = 0;
    this.H = 0;
    this.needReset = true;
    this.toneLut = new Uint8Array(256);
    this.toneKey = '';
    this.qAcc = new Float32Array(24);
  }

  resetTemporal() { this.needReset = true; }

  updateToneLut(brightness, gamma) {
    const key = `${brightness.toFixed(3)}|${gamma.toFixed(3)}`;
    if (key === this.toneKey) return;
    this.toneKey = key;
    for (let i = 0; i < 256; i++) {
      let v = clamp(i / 255 + brightness, 0, 1);
      v = Math.pow(v, gamma);
      this.toneLut[i] = Math.round(v * 255);
    }
  }

  ensureSize(W, H) {
    if (W === this.W && H === this.H) return;
    this.W = W; this.H = H;
    const n = W * H;
    this.canvas.width = W; this.canvas.height = H;
    this.srcCanvas.width = W; this.srcCanvas.height = H;
    this.frameData = this.ctx.createImageData(W, H);
    this.pix = this.frameData.data;
    this.histA = new Uint8ClampedArray(n * 4);
    this.histB = new Uint8ClampedArray(n * 4);
    this.histRead = this.histA;
    this.histWrite = this.histB;
    this.lum = new Float32Array(n);
    this.buf1 = new Float32Array(n);
    this.buf2 = new Float32Array(n);
    this.buf3 = new Float32Array(n);
    this.mag = new Float32Array(n);
    this.ink = new Float32Array(n);
    this.gxA = new Float32Array(n);
    this.gyA = new Float32Array(n);
    this.aniso = new Float32Array(n);
    this.tanx = new Float32Array(n);
    this.tany = new Float32Array(n);
    this.needReset = true;
  }

  // -------------------------------------------------------------------------
  render(frame) {
    const { video, outW, outH, params } = frame;
    this.ensureSize(outW, outH);
    const W = this.W, H = this.H;
    this.updateToneLut(params.brightness || 0, params.gamma || 1);
    const sctx = this.sctx;
    sctx.imageSmoothingEnabled = true;
    sctx.drawImage(video, 0, 0, W, H);
    const img = sctx.getImageData(0, 0, W, H);
    const src = img.data;
    const lut = this.toneLut;
    // Luminance (tone-adjusted).
    const lum = this.lum;
    for (let i = 0, p = 0; i < W * H; i++, p += 4) {
      lum[i] = (0.299 * lut[src[p]] + 0.587 * lut[src[p + 1]] + 0.114 * lut[src[p + 2]]) / 255;
    }
    const style = params.style;
    let detail = '';
    if (style === 'draw-outline') {
      this.styleDrawOutline(src, params, W, H);
      detail = 'Outline Only (CPU)';
    } else if (style === 'draw-color') {
      this.styleDrawColor(src, params, W, H);
      detail = 'Full Color Kuwahara (CPU)';
    } else if (style === 'comic') {
      this.styleComic(src, params, W, H);
      detail = 'CMYK Halftone (CPU)';
    } else if (style === 'thermal') {
      this.styleThermal(params, W, H);
      detail = 'Heatmap (CPU)';
    } else if (style === 'pixel') {
      this.stylePixel(src, params, W, H);
      detail = 'Pixel Art (CPU)';
    } else {
      this.styleBlueprint(src, params, W, H);
      detail = 'Vector Edge (CPU)';
    }
    this.finishFrame(params);
    return { backend: 'Canvas2D', detail: detail + ' · fallback', fallback: null };
  }

  // -------------------------------------------------------------------------
  // Shared helpers
  // -------------------------------------------------------------------------
  computeScharr(W, H) {
    const lum = this.lum, mag = this.mag, gxA = this.gxA, gyA = this.gyA;
    for (let y = 0; y < H; y++) {
      const y0 = y > 0 ? y - 1 : 0;
      const y2 = y < H - 1 ? y + 1 : H - 1;
      const r0 = y0 * W, r1 = y * W, r2 = y2 * W;
      for (let x = 0; x < W; x++) {
        const x0 = x > 0 ? x - 1 : 0;
        const x2 = x < W - 1 ? x + 1 : W - 1;
        const tl = lum[r0 + x0], tm = lum[r0 + x], tr = lum[r0 + x2];
        const ml = lum[r1 + x0], mr = lum[r1 + x2];
        const bl = lum[r2 + x0], bm = lum[r2 + x], br = lum[r2 + x2];
        const gx = ((3 * tr + 10 * mr + 3 * br) - (3 * tl + 10 * ml + 3 * bl)) / 16;
        const gy = ((3 * bl + 10 * bm + 3 * br) - (3 * tl + 10 * tm + 3 * tr)) / 16;
        const i = r1 + x;
        gxA[i] = gx;
        gyA[i] = gy;
        mag[i] = Math.sqrt(gx * gx + gy * gy);
      }
    }
  }

  gaussianBlur(src, dst, tmp, W, H, sigma) {
    const radius = clamp(Math.ceil(sigma * 2.5), 1, 12);
    const wts = new Float32Array(radius * 2 + 1);
    let sum = 0;
    for (let i = -radius; i <= radius; i++) {
      const w = Math.exp(-0.5 * (i * i) / (sigma * sigma));
      wts[i + radius] = w;
      sum += w;
    }
    for (let i = 0; i < wts.length; i++) wts[i] /= sum;
    // horizontal src -> tmp
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        let a = 0;
        for (let k = -radius; k <= radius; k++) {
          let xx = x + k;
          if (xx < 0) xx = 0; else if (xx >= W) xx = W - 1;
          a += src[row + xx] * wts[k + radius];
        }
        tmp[row + x] = a;
      }
    }
    // vertical tmp -> dst
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let a = 0;
        for (let k = -radius; k <= radius; k++) {
          let yy = y + k;
          if (yy < 0) yy = 0; else if (yy >= H) yy = H - 1;
          a += tmp[yy * W + x] * wts[k + radius];
        }
        dst[y * W + x] = a;
      }
    }
  }

  // Compute XDoG blur levels into buf1 (G_sigma) and buf2 (G_sqrt2 sigma).
  prepareXDoG(W, H, sigma) {
    const lum = this.lum;
    this.gaussianBlur(lum, this.buf1, this.buf3, W, H, sigma);
    this.gaussianBlur(this.buf1, this.buf2, this.buf3, W, H, sigma);
  }

  // Build ink mask (0..1) into this.ink for Scharr (with dilation) or XDoG.
  buildInk(W, H, algo, sigma, sensitivity, dilateRadius) {
    const ink = this.ink;
    if (algo === 'xdog') {
      this.prepareXDoG(W, H, sigma);
      this.computeScharr(W, H);
      const b1 = this.buf1, b2 = this.buf2, mag = this.mag;
      const eps = xdogEps(sensitivity);
      const phi = xdogPhi(sensitivity);
      for (let i = 0; i < W * H; i++) ink[i] = xdogInkRaw(b1[i], b2[i], eps, phi) * sstep(0.012, 0.045, mag[i]);
      return;
    }
    this.computeScharr(W, H);
    const mag = this.mag;
    const thr = 0.52 - 0.45 * sensitivity;
    const soft = 0.07 + 0.025 * Math.min(6, dilateRadius + 1);
    const offs = dirOffsets(dilateRadius);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let m = 0;
        for (let k = 0; k < offs.length; k++) {
          let xx = Math.round(x + offs[k][0]);
          let yy = Math.round(y + offs[k][1]);
          if (xx < 0) xx = 0; else if (xx >= W) xx = W - 1;
          if (yy < 0) yy = 0; else if (yy >= H) yy = H - 1;
          const v = mag[yy * W + xx];
          if (v > m) m = v;
        }
        ink[y * W + x] = sstep(thr - soft, thr + soft, m);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Drawn Art — Outline Only
  // -------------------------------------------------------------------------
  styleDrawOutline(src, p, W, H) {
    const lum = this.lum, ink = this.ink, pix = this.pix, lut = this.toneLut;
    const thickness = p.lineThickness || 2;
    const xdog = p.edgeAlgo === 'xdog';
    const sigma = clamp(0.5 + thickness * 0.55, 0.6, 3.6);
    const dil = xdog ? 0 : clamp((thickness - 1) * 1.2, 0, 6);
    this.buildInk(W, H, p.edgeAlgo || 'scharr', sigma, clamp(p.edgeSensitivity ?? 0.5, 0, 1), dil);
    const hatch = clamp(p.crossHatch ?? 0.25, 0, 1);
    const grainAmt = clamp(p.paperGrain ?? 0.35, 0, 1);
    for (let y = 0; y < H; y++) {
      const vy = (y + 0.5) / H - 0.5;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const l = lum[i];
        const hk = hatchInk(x, y, l, hatch) * 0.82;
        const k = clamp(Math.max(ink[i], hk), 0, 1);
        const g = paperGrain(x, y) * grainAmt;
        const vx = (x + 0.5) / W - 0.5;
        const vig = 1 - (vx * vx + vy * vy) * 0.30;
        const pr = (0.972 - g * 0.40) * vig, pg = (0.955 - g * 0.41) * vig, pb = (0.915 - g * 0.38) * vig;
        const ir = 0.070 + g * 0.24, ig = 0.076 + g * 0.24, ib = 0.110 + g * 0.22;
        const o = i * 4;
        pix[o] = (pr + (ir - pr) * k) * 255;
        pix[o + 1] = (pg + (ig - pg) * k) * 255;
        pix[o + 2] = (pb + (ib - pb) * k) * 255;
        pix[o + 3] = 255;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Drawn Art — Full Color (Anisotropic Kuwahara)
  // -------------------------------------------------------------------------
  styleDrawColor(src, p, W, H) {
    const lum = this.lum, pix = this.pix, lut = this.toneLut;
    const radius = clamp(Math.round(p.kuwaharaRadius || 3), 1, 5);
    const thickness = p.lineThickness || 2;
    const xdog = p.edgeAlgo === 'xdog';
    const sigma = clamp(0.5 + thickness * 0.55, 0.6, 3.6);
    // Structure tensor (3x3 Gaussian-smoothed Scharr gradients).
    this.computeScharr(W, H);
    const gxA = this.gxA, gyA = this.gyA;
    const aniso = this.aniso, tanx = this.tanx, tany = this.tany;
    for (let y = 0; y < H; y++) {
      const y0 = y > 0 ? y - 1 : 0, y2 = y < H - 1 ? y + 1 : H - 1;
      for (let x = 0; x < W; x++) {
        const x0 = x > 0 ? x - 1 : 0, x2 = x + 1 < W ? x + 1 : W - 1;
        let jxx = 0, jyy = 0, jxy = 0, ws = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= H) continue;
          const wy = dy === 0 ? 2 : 1;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= W) continue;
            const w = wy * (dx === 0 ? 2 : 1);
            const i = yy * W + xx;
            const a = gxA[i], b = gyA[i];
            jxx += a * a * w; jyy += b * b * w; jxy += a * b * w; ws += w;
          }
        }
        jxx /= ws; jyy /= ws; jxy /= ws;
        const trace = jxx + jyy;
        const diff = jxx - jyy;
        const disc = Math.sqrt(diff * diff + 4 * jxy * jxy);
        const l1 = 0.5 * (trace + disc), l2 = 0.5 * (trace - disc);
        const an = (l1 - l2) / (l1 + l2 + 1e-6);
        const gradAng = 0.5 * Math.atan2(2 * jxy, diff);
        const tang = gradAng + Math.PI / 2;
        const i = y * W + x;
        aniso[i] = an;
        tanx[i] = Math.cos(tang);
        tany[i] = Math.sin(tang);
      }
    }
    this.buildInk(W, H, p.edgeAlgo || 'scharr', sigma, clamp(p.edgeSensitivity ?? 0.5, 0, 1), xdog ? 0 : clamp((thickness - 1) * 1.2, 0, 6));
    const ink = this.ink;
    const levels = clamp(Math.round(p.colorLevels || 8), 2, 32);
    const softQ = p.softQuant !== false;
    const sat = clamp(p.saturation ?? 0.25, 0, 1.5);
    const hatch = clamp(p.crossHatch ?? 0.25, 0, 1);
    const grainAmt = clamp(p.paperGrain ?? 0.35, 0, 1);
    const Q = this.qAcc;
    const r = radius;
    const r2 = r * r;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const an = aniso[i];
        const tx = tanx[i], ty = tany[i];
        const nx = -ty, ny = tx;
        const sPar = Math.max(0.6, r * 0.9);
        const sPerp = Math.max(0.55, r * (1 - 0.85 * an));
        Q.fill(0);
        const yMin = y - r < 0 ? 0 : y - r;
        const yMax = y + r >= H ? H - 1 : y + r;
        const xMin = x - r < 0 ? 0 : x - r;
        const xMax = x + r >= W ? W - 1 : x + r;
        for (let yy = yMin; yy <= yMax; yy++) {
          const dy = yy - y;
          for (let xx = xMin; xx <= xMax; xx++) {
            const dx = xx - x;
            if (dx * dx + dy * dy > r2 + 0.5) continue;
            const par = dx * tx + dy * ty;
            const perp = dx * nx + dy * ny;
            const w = Math.exp(-0.5 * ((par * par) / (sPar * sPar) + (perp * perp) / (sPerp * sPerp)));
            if (w < 0.03) continue;
            const q = ((dx >= 0 ? 1 : 0) + (dy >= 0 ? 2 : 0)) * 6;
            const sp = (yy * W + xx) * 4;
            const cr = lut[src[sp]] / 255, cg = lut[src[sp + 1]] / 255, cb = lut[src[sp + 2]] / 255;
            const l = 0.299 * cr + 0.587 * cg + 0.114 * cb;
            Q[q] += w;
            Q[q + 1] += cr * w; Q[q + 2] += cg * w; Q[q + 3] += cb * w;
            Q[q + 4] += l * w; Q[q + 5] += l * l * w;
          }
        }
        let wr = 0, wg = 0, wb = 0, wsum = 0;
        for (let qi = 0; qi < 4; qi++) {
          const q = qi * 6;
          const sw = Q[q];
          if (sw < 1e-5) continue;
          const mr = Q[q + 1] / sw, mg = Q[q + 2] / sw, mb = Q[q + 3] / sw;
          const ml = Q[q + 4] / sw;
          const vr = Math.max(0, Q[q + 5] / sw - ml * ml);
          const wq = sw / ((vr + 1e-4) * (vr + 1e-4));
          wr += mr * wq; wg += mg * wq; wb += mb * wq; wsum += wq;
        }
        let cr = wr / wsum, cg = wg / wsum, cb = wb / wsum;
        // Soft-step quantisation.
        const qr = cr * levels, qg = cg * levels, qb = cb * levels;
        const fr = qr - Math.floor(qr), fg = qg - Math.floor(qg), fb = qb - Math.floor(qb);
        const sr = softQ ? sstep(0.35, 0.65, fr) : fr >= 0.5 ? 1 : 0;
        const sg = softQ ? sstep(0.35, 0.65, fg) : fg >= 0.5 ? 1 : 0;
        const sb = softQ ? sstep(0.35, 0.65, fb) : fb >= 0.5 ? 1 : 0;
        cr = clamp((Math.floor(qr) + sr) / levels, 0, 1);
        cg = clamp((Math.floor(qg) + sg) / levels, 0, 1);
        cb = clamp((Math.floor(qb) + sb) / levels, 0, 1);
        // Saturation boost.
        const lc = 0.299 * cr + 0.587 * cg + 0.114 * cb;
        const sf = 1 + sat;
        cr = clamp(lc + (cr - lc) * sf, 0, 1);
        cg = clamp(lc + (cg - lc) * sf, 0, 1);
        cb = clamp(lc + (cb - lc) * sf, 0, 1);
        // Ink multiply + tone-aware cross-hatching.
        const l0 = lum[i];
        const hk = hatchInk(x, y, l0, hatch) * 0.72;
        const k = clamp(Math.max(ink[i], hk) * 0.95, 0, 1);
        const mul = 1 - k;
        cr *= mul; cg *= mul; cb *= mul;
        // Paper grain, fibers and soft vignette.
        if (grainAmt > 0.001) {
          const g = paperGrain(x, y) * grainAmt;
          cr = clamp(cr * (1 - g * 0.34) + g * 0.05, 0, 1);
          cg = clamp(cg * (1 - g * 0.34) + g * 0.05, 0, 1);
          cb = clamp(cb * (1 - g * 0.34) + g * 0.05, 0, 1);
        }
        const vx = (x + 0.5) / W - 0.5, vy = (y + 0.5) / H - 0.5;
        const vig = 1 - (vx * vx + vy * vy) * 0.22 * (0.35 + grainAmt);
        cr = clamp(cr * vig, 0, 1); cg = clamp(cg * vig, 0, 1); cb = clamp(cb * vig, 0, 1);
        const o = i * 4;
        pix[o] = cr * 255; pix[o + 1] = cg * 255; pix[o + 2] = cb * 255; pix[o + 3] = 255;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Comic / CMYK Halftone
  // -------------------------------------------------------------------------
  styleComic(src, p, W, H) {
    const pix = this.pix, lut = this.toneLut, lum = this.lum;
    const celL = clamp(Math.round(p.celLevels || 4), 2, 8);
    const S = clamp(p.halftoneScale || 7, 2, 16);
    const strength = clamp(p.halftoneStrength ?? 0.85, 0, 1);
    const inkSens = clamp(p.comicInk ?? 0.5, 0, 1);
    const sat = 1.3 + clamp(p.comicSaturation ?? 0.35, 0, 1) * 0.6;
    const invS = 1 / S;
    const angles = [15 * RAD, 75 * RAD, 0, 45 * RAD];
    const ca = angles.map(Math.cos), sa = angles.map(Math.sin);
    const mis = S / 7;
    const offX = [0.9 * mis, -0.55 * mis, 0.35 * mis, 0];
    const offY = [-0.35 * mis, 0.45 * mis, 0.8 * mis, 0];
    this.buildInk(W, H, 'scharr', 1, inkSens, 1.6);
    const ink = this.ink, mag = this.mag;
    const thr = 0.52 - 0.45 * inkSens;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const sp = i * 4;
        let r = lut[src[sp]] / 255, g = lut[src[sp + 1]] / 255, b = lut[src[sp + 2]] / 255;
        let l = 0.299 * r + 0.587 * g + 0.114 * b;
        r = clamp(l + (r - l) * sat, 0, 1);
        g = clamp(l + (g - l) * sat, 0, 1);
        b = clamp(l + (b - l) * sat, 0, 1);
        // Cel shading (posterised channels).
        r = Math.round(r * celL) / celL;
        g = Math.round(g * celL) / celL;
        b = Math.round(b * celL) / celL;
        // CMYK conversion.
        const maxc = Math.max(r, g, b);
        const K = 1 - maxc;
        const denom = 1 - K + 1e-5;
        const C = (1 - r - K) / denom;
        const M = (1 - g - K) / denom;
        const Y = (1 - b - K) / denom;
        const vals = [C, M, Y, K];
        let hr = 0.98, hg = 0.97, hb = 0.94;
        const aa = invS;
        for (let c = 0; c < 4; c++) {
          const v = vals[c];
          if (v <= 0.004) continue;
          const pxp = x + offX[c], pyp = y + offY[c];
          const rx = pxp * ca[c] + pyp * sa[c];
          const ry = -pxp * sa[c] + pyp * ca[c];
          const fx = rx * invS - Math.floor(rx * invS) - 0.5;
          const fy = ry * invS - Math.floor(ry * invS) - 0.5;
          const d = Math.sqrt(fx * fx + fy * fy);
          const rad = Math.sqrt(v / Math.PI) * 1.08 + v * 0.025;
          const cov = clamp((rad - d) / aa + 0.5, 0, 1);
          if (c === 0) hr *= 1 - cov * 0.86;
          else if (c === 1) hg *= 1 - cov * 0.86;
          else if (c === 2) hb *= 1 - cov * 0.86;
          else { hr *= 1 - cov * 0.82; hg *= 1 - cov * 0.82; hb *= 1 - cov * 0.82; }
        }
        let cr = lerp(r, hr, strength), cg = lerp(g, hg, strength), cb = lerp(b, hb, strength);
        // Bold ink contours.
        const kInk = ink[i] * 0.96;
        cr *= 1 - kInk; cg *= 1 - kInk; cb *= 1 - kInk;
        // White rim highlights next to contours on bright cel regions.
        const xx = clamp(x - 2, 0, W - 1), yy = clamp(y - 2, 0, H - 1);
        const mOff = mag[yy * W + xx];
        const rim = sstep(thr, thr + 0.18, mOff) * sstep(0.5, 0.8, lum[i]) * (1 - ink[i]);
        if (rim > 0.001) {
          cr = lerp(cr, 1, rim * 0.66);
          cg = lerp(cg, 1, rim * 0.66);
          cb = lerp(cb, 1, rim * 0.66);
        }
        // Newsprint grain and soft vignette.
        const g2 = paperGrain(x, y);
        const dark = 1 - g2 * 0.065;
        const lift = (g2 - 0.5) * 0.03;
        const vx = (x + 0.5) / W - 0.5, vy = (y + 0.5) / H - 0.5;
        const vig = 1 - (vx * vx + vy * vy) * 0.20;
        const o = i * 4;
        pix[o] = clamp(clamp(cr, 0, 1) * dark + lift, 0, 1) * vig * 255;
        pix[o + 1] = clamp(clamp(cg, 0, 1) * dark + lift, 0, 1) * vig * 255;
        pix[o + 2] = clamp(clamp(cb, 0, 1) * dark + lift, 0, 1) * vig * 255;
        pix[o + 3] = 255;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Thermal / Scientific Heatmap
  // -------------------------------------------------------------------------
  styleThermal(p, W, H) {
    const pix = this.pix, lum = this.lum;
    const lut = THERMAL_LUTS[p.thermalPalette] || THERMAL_LUTS.inferno;
    const contours = !!p.thermalContours;
    const density = clamp(p.contourDensity || 12, 3, 32);
    let mag = null;
    if (contours) { this.computeScharr(W, H); mag = this.mag; }
    // 3x3 local mean for detail-enhanced thermal contrast (matches GPU pass).
    const local = this.buf2;
    for (let y = 0; y < H; y++) {
      const y0 = y > 0 ? y - 1 : 0, y2 = y < H - 1 ? y + 1 : H - 1;
      const r0 = y0 * W, r1 = y * W, r2 = y2 * W;
      for (let x = 0; x < W; x++) {
        const x0 = x > 0 ? x - 1 : 0, x2 = x < W - 1 ? x + 1 : W - 1;
        local[r1 + x] = (
          lum[r0 + x0] + 2 * lum[r0 + x] + lum[r0 + x2] +
          2 * lum[r1 + x0] + 4 * lum[r1 + x] + 2 * lum[r1 + x2] +
          lum[r2 + x0] + 2 * lum[r2 + x] + lum[r2 + x2]
        ) / 16;
      }
    }
    const cA = [0, 0, 0], cB = [0, 0, 0];
    const heatAt = (t, out) => {
      const idx = Math.round(clamp(t, 0, 1) * 255) * 3;
      out[0] = lut[idx]; out[1] = lut[idx + 1]; out[2] = lut[idx + 2];
    };
    for (let y = 0; y < H; y++) {
      const vy = (y + 0.5) / H - 0.5;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const l0 = lum[i];
        const l = clamp(l0 + (l0 - local[i]) * 1.6, 0, 1);
        heatAt(l, cA);
        let r = cA[0], g = cA[1], b = cA[2];
        // Hot-spot glow.
        const gl = sstep(0.72, 1.0, l) * 0.16;
        if (gl > 0.001) {
          heatAt(Math.min(1, l + 0.12), cB);
          r += cB[0] * gl; g += cB[1] * gl; b += cB[2] * gl;
        }
        if (contours) {
          const ft = l * density;
          const dist = Math.abs(ft - Math.round(ft));
          const iso = (1 - sstep(0.0, 0.04, dist)) * sstep(0.02, 0.08, l);
          const ft2 = ft * 2;
          const dist2 = Math.abs(ft2 - Math.round(ft2));
          const iso2 = (1 - sstep(0.0, 0.055, dist2)) * 0.32 * sstep(0.05, 0.16, l);
          const edge = sstep(0.32, 0.55, mag[i]) * 0.85;
          const line = clamp(Math.max(iso * 0.8, Math.max(iso2, edge)), 0, 1);
          if (line > 0.001) {
            heatAt(Math.min(1, l + 0.1), cB);
            const lr = 255 + (cB[0] - 255) * 0.3;
            const lg = 255 + (cB[1] - 255) * 0.3;
            const lb = 255 + (cB[2] - 255) * 0.3;
            const a = line * 0.78;
            r += (lr - r) * a; g += (lg - g) * a; b += (lb - b) * a;
          }
        }
        const vx = (x + 0.5) / W - 0.5;
        const vig = 1 - (vx * vx + vy * vy) * 0.26;
        const o = i * 4;
        pix[o] = clamp(r * vig, 0, 255);
        pix[o + 1] = clamp(g * vig, 0, 255);
        pix[o + 2] = clamp(b * vig, 0, 255);
        pix[o + 3] = 255;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Pixel Art / Retro Dither
  // -------------------------------------------------------------------------
  stylePixel(src, p, W, H) {
    const pix = this.pix, lut = this.toneLut;
    const P = clamp(Math.round(p.pixelSize || 6), 1, 32);
    const N = p.bayerSize === 2 ? 2 : p.bayerSize === 8 ? 8 : 4;
    const bayer = BAYER_NORM[N];
    const dither = clamp(p.pixelDither ?? 0.75, 0, 1);
    const palKey = p.palette || 'pico8';
    const pal = palKey === 'full' ? null : PALETTE_RGB[palKey] || PALETTE_RGB.pico8;
    const bw = Math.ceil(W / P), bh = Math.ceil(H / P);
    const nCols = pal ? pal.length : 0;
    const w3 = [1, 2, 1];
    const o3 = [-0.3, 0, 0.3];
    for (let by = 0; by < bh; by++) {
      const cy = (by + 0.5) * P;
      for (let bx = 0; bx < bw; bx++) {
        const cx = (bx + 0.5) * P;
        let r = 0, g = 0, b = 0, wsum = 0;
        for (let j = -1; j <= 1; j++) {
          let sy = Math.floor(cy + o3[j + 1] * P);
          if (sy < 0) sy = 0; else if (sy >= H) sy = H - 1;
          const rowBase = sy * W;
          for (let i = -1; i <= 1; i++) {
            let sx = Math.floor(cx + o3[i + 1] * P);
            if (sx < 0) sx = 0; else if (sx >= W) sx = W - 1;
            const w = w3[j + 1] * w3[i + 1];
            const sp = (rowBase + sx) * 4;
            r += lut[src[sp]] * w; g += lut[src[sp + 1]] * w; b += lut[src[sp + 2]] * w;
            wsum += w;
          }
        }
        r = r / wsum / 255; g = g / wsum / 255; b = b / wsum / 255;
        // Gentle contrast + vibrance after area averaging.
        r = clamp((r - 0.5) * 1.06 + 0.5, 0, 1);
        g = clamp((g - 0.5) * 1.06 + 0.5, 0, 1);
        b = clamp((b - 0.5) * 1.06 + 0.5, 0, 1);
        const lg = 0.299 * r + 0.587 * g + 0.114 * b;
        r = clamp(lg + (r - lg) * 1.08, 0, 1);
        g = clamp(lg + (g - lg) * 1.08, 0, 1);
        b = clamp(lg + (b - lg) * 1.08, 0, 1);
        const off = (bayer[(by % N) * N + (bx % N)] - 0.5) * dither * 0.42;
        r = clamp(r + off, 0, 1);
        g = clamp(g + off, 0, 1);
        b = clamp(b + off, 0, 1);
        let or, og, ob;
        if (!pal) {
          // Full colour: RGB444 quantisation (16 levels/channel).
          or = Math.round(r * 15) * 17;
          og = Math.round(g * 15) * 17;
          ob = Math.round(b * 15) * 17;
        } else {
          let best = 0, bestD = Infinity;
          for (let i = 0; i < nCols; i++) {
            const c = pal[i];
            const dr = r * 255 - c[0], dg = g * 255 - c[1], db = b * 255 - c[2];
            // Low-cost perceptual weighting.
            const d = 2 * dr * dr + 4 * dg * dg + 3 * db * db;
            if (d < bestD) { bestD = d; best = i; }
          }
          or = pal[best][0]; og = pal[best][1]; ob = pal[best][2];
        }
        const x0 = bx * P, y0 = by * P;
        const x1 = Math.min(W, x0 + P), y1 = Math.min(H, y0 + P);
        for (let yy = y0; yy < y1; yy++) {
          let o = (yy * W + x0) * 4;
          for (let xx = x0; xx < x1; xx++, o += 4) {
            pix[o] = or; pix[o + 1] = og; pix[o + 2] = ob; pix[o + 3] = 255;
          }
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Blueprint / Neon Vector Edge
  // -------------------------------------------------------------------------
  boxBlurInPlace(arr, tmp, W, H, rad) {
    const r = Math.max(1, Math.round(rad));
    for (let y = 0; y < H; y++) {
      const row = y * W;
      let sum = 0, count = 0;
      for (let k = 0; k <= r && k < W; k++) { sum += arr[row + k]; count++; }
      for (let x = 0; x < W; x++) {
        tmp[row + x] = sum / count;
        const add = x + r + 1;
        if (add < W) { sum += arr[row + add]; count++; }
        const sub = x - r;
        if (sub >= 0) { sum -= arr[row + sub]; count--; }
      }
    }
    for (let x = 0; x < W; x++) {
      let sum = 0, count = 0;
      for (let k = 0; k <= r && k < H; k++) { sum += tmp[k * W + x]; count++; }
      for (let y = 0; y < H; y++) {
        arr[y * W + x] = sum / count;
        const add = y + r + 1;
        if (add < H) { sum += tmp[add * W + x]; count++; }
        const sub = y - r;
        if (sub >= 0) { sum -= tmp[sub * W + x]; count--; }
      }
    }
  }

  styleBlueprint(src, p, W, H) {
    const pix = this.pix;
    const scheme = BLUEPRINT_SCHEMES[p.bpColor] || BLUEPRINT_SCHEMES.cyan;
    const lc = scheme.line, bg = scheme.bg;
    const sens = clamp(p.bpSensitivity ?? 0.5, 0, 1);
    const thick = clamp(p.bpThickness ?? 1.5, 0.5, 4);
    const xdog = p.bpEdgeAlgo === 'xdog';
    const sigma = clamp(0.5 + thick * 0.6, 0.6, 3.6);
    this.buildInk(W, H, p.bpEdgeAlgo || 'scharr', sigma, sens, xdog ? 0 : clamp((thick - 0.5) * 1.3, 0, 5));
    const ink = this.ink, mag = this.mag;
    const G = Math.max(8, p.bpGridSize || 48);
    const gridOp = clamp(p.bpGridOpacity ?? 0.5, 0, 1);
    const bloomStr = clamp(p.bpBloom ?? 0.6, 0, 1);
    const n = W * H;
    // Dual-tier bloom: tight core halo + wide atmospheric glow.
    const tight = this.buf1, wide = this.buf2, tmp = this.buf3;
    for (let i = 0; i < n; i++) { tight[i] = ink[i]; wide[i] = ink[i]; }
    const radT = clamp(Math.round(Math.min(W, H) / 170), 1, 6);
    const radW = clamp(Math.round(Math.min(W, H) / 55), 3, 16);
    this.boxBlurInPlace(tight, tmp, W, H, radT);
    this.boxBlurInPlace(tight, tmp, W, H, radT);
    this.boxBlurInPlace(wide, tmp, W, H, radW);
    this.boxBlurInPlace(wide, tmp, W, H, radW);
    this.boxBlurInPlace(wide, tmp, W, H, radW);
    // Grid lines, crosshair ticks, corner registration brackets.
    const major = G * 4;
    const m0 = Math.min(W, H);
    const inset = m0 * 0.028, arm = m0 * 0.085, brT = Math.max(1.2, m0 * 0.0032);
    for (let y = 0; y < H; y++) {
      const my = y % G;
      const dyM = Math.min(my, (G - my) % G);
      const minorY = clamp(1 - dyM, 0, 1);
      const my4 = y % major;
      const dyB = Math.min(my4, major - my4);
      const majorY = clamp(1 - dyB, 0, 1);
      const tickVY = 1 - sstep(0.0, 1.5, dyB);
      const tickHY = 1 - sstep(5.0, 7.0, dyB);
      const dpY = Math.min(y, H - y);
      const onY = 1 - sstep(brT, brT + 1.2, Math.abs(dpY - inset));
      const withinY = sstep(inset - 1, inset + 1, dpY) * (1 - sstep(inset + arm - 2, inset + arm, dpY));
      const vy = (y + 0.5) / H - 0.5;
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const mx = x % G;
        const dxM = Math.min(mx, (G - mx) % G);
        const minor = Math.max(clamp(1 - dxM, 0, 1), minorY);
        const mx4 = x % major;
        const dxB = Math.min(mx4, major - mx4);
        const maj = Math.max(clamp(1 - dxB, 0, 1), majorY);
        const tickH = tickVY * (1 - sstep(5.0, 7.0, dxB));
        const tickV = (1 - sstep(0.0, 1.5, dxB)) * tickHY;
        const plus = Math.max(tickH, tickV);
        const dpX = Math.min(x, W - x);
        const onX = 1 - sstep(brT, brT + 1.2, Math.abs(dpX - inset));
        const withinX = sstep(inset - 1, inset + 1, dpX) * (1 - sstep(inset + arm - 2, inset + arm, dpX));
        const bracket = Math.max(onX * withinY, onY * withinX);
        const gcol = (minor * 0.14 + maj * 0.28 + plus * 0.6 + bracket * (0.55 + 0.35 * gridOp)) * gridOp;
        const k = ink[i];
        const core = clamp(k * (0.72 + 0.55 * sstep(0.35, 1.0, mag[i])), 0, 1);
        const glow = tight[i] * bloomStr * 1.5 + wide[i] * bloomStr * 1.9;
        const whiten = sstep(0.55, 1.0, core) * 0.38;
        const base = gcol + core * 1.5 + core * core * 0.75 + glow;
        let r = bg[0] + lc[0] * base;
        let g = bg[1] + lc[1] * base;
        let b = bg[2] + lc[2] * base;
        r += (1 - r) * whiten; g += (1 - g) * whiten; b += (1 - b) * whiten;
        const vx = (x + 0.5) / W - 0.5;
        const vig = 1 - (vx * vx + vy * vy) * 0.42;
        const noise = (valueNoise(x * 0.65, y * 0.65) - 0.5) * 0.018;
        const o = i * 4;
        pix[o] = clamp((r * vig + noise) * 255, 0, 255);
        pix[o + 1] = clamp((g * vig + noise) * 255, 0, 255);
        pix[o + 2] = clamp((b * vig + noise) * 255, 0, 255);
        pix[o + 3] = 255;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Temporal anti-flicker + invert + output
  // -------------------------------------------------------------------------
  finishFrame(params) {
    const W = this.W, H = this.H, n = W * H;
    const strength = clamp(params.temporal || 0, 0, 0.85);
    const reset = this.needReset;
    this.needReset = false;
    const pix = this.pix;
    const out = this.frameData.data;
    const read = this.histRead, write = this.histWrite;
    const invert = !!params.invert;
    if (reset || strength <= 0.0005) {
      for (let i = 0, o = 0; i < n; i++, o += 4) {
        const r = pix[o], g = pix[o + 1], b = pix[o + 2];
        write[o] = r; write[o + 1] = g; write[o + 2] = b; write[o + 3] = 255;
        if (invert) { out[o] = 255 - r; out[o + 1] = 255 - g; out[o + 2] = 255 - b; }
        else { out[o] = r; out[o + 1] = g; out[o + 2] = b; }
        out[o + 3] = 255;
      }
    } else {
      for (let i = 0, o = 0; i < n; i++, o += 4) {
        const r = pix[o], g = pix[o + 1], b = pix[o + 2];
        const pr = read[o], pg = read[o + 1], pb = read[o + 2];
        const lc = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
        const lp = (0.299 * pr + 0.587 * pg + 0.114 * pb) / 255;
        const gate = 1 - sstep(0.035, 0.16, Math.abs(lc - lp));
        const w = strength * gate;
        const mr = r + (pr - r) * w, mg = g + (pg - g) * w, mb = b + (pb - b) * w;
        write[o] = mr; write[o + 1] = mg; write[o + 2] = mb; write[o + 3] = 255;
        if (invert) { out[o] = 255 - mr; out[o + 1] = 255 - mg; out[o + 2] = 255 - mb; }
        else { out[o] = mr; out[o + 1] = mg; out[o + 2] = mb; }
        out[o + 3] = 255;
      }
    }
    this.histRead = write;
    this.histWrite = read;
    this.ctx.putImageData(this.frameData, 0, 0);
  }
}
