// glyph-probe.js — runtime Unicode glyph support probe, font metrics and glyph tables.
// Zero dependencies. Runs once at startup (and can be re-run on demand).

export const FONT_STACK = 'ui-monospace, Menlo, "Cascadia Mono", Consolas, monospace';

// ---------------------------------------------------------------------------
// Glyph tables
// ---------------------------------------------------------------------------

// Braille Patterns U+2800..U+28FF. Bit layout (per spec):
// left column top-to-bottom = d0,d1,d2,d3 ; right column = d4,d5,d6,d7
// codePoint = 0x2800 | (d0<<0)|(d1<<1)|(d2<<2)|(d3<<6)|(d4<<3)|(d5<<4)|(d6<<5)|(d7<<7)
export const BRAILLE_CHARS = new Array(256);
for (let m = 0; m < 256; m++) BRAILLE_CHARS[m] = String.fromCodePoint(0x2800 | m);

// Full 16-state quadrant block set. Index bits: 1=TL, 2=TR, 4=BL, 8=BR.
export const QUADRANT_CHARS = Array.from(' ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█');

// Sextant / Legacy Computing blocks U+1FB00..U+1FB3B (2 columns x 3 rows).
// Sub-cell bit layout: bit0=upper-left, bit1=middle-left, bit2=lower-left,
// bit3=upper-right, bit4=middle-right, bit5=lower-right.
// Values 0, 21, 42, 63 reuse existing block characters (space, ▌, ▐, █).
export const SEXTANT_CHARS = new Array(64);
for (let v = 0; v < 64; v++) {
  let cp;
  if (v === 0) cp = 0x20;
  else if (v === 21) cp = 0x258c; // ▌
  else if (v === 42) cp = 0x2590; // ▐
  else if (v === 63) cp = 0x2588; // █
  else if (v < 21) cp = 0x1fb00 + (v - 1);
  else if (v < 42) cp = 0x1fb00 + (v - 2);
  else cp = 0x1fb00 + (v - 3);
  SEXTANT_CHARS[v] = String.fromCodePoint(cp);
}

export const HALFBLOCK_TOP = '\u2580'; // ▀
export const HALFBLOCK_BOTTOM = '\u2584'; // ▄

// Classic luminance ramps (verbatim from the specification).
export const RAMPS = {
  standard: ' .:-=+*#%@',
  extended: " .'`^\",:;Il!i><~+_-?][}{1)(|\\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$",
  blocks: ' ░▒▓█',
  stipple: ' ·•●◉█',
  geometric: ' ·∙∘○◎●◐◑◒◓◕█',
};

export const RAMP_LABELS = {
  standard: 'Standard (10)',
  extended: 'Extended (70)',
  blocks: 'Dense Shading Blocks',
  stipple: 'Dot / Stipple',
  geometric: 'Geometric Mix',
  custom: 'Custom Ramp',
};

export const RAMP_FALLBACK = {
  blocks: 'standard',
  stipple: 'standard',
  geometric: 'standard',
};

export function splitGlyphs(str) {
  return Array.from(str || '');
}

// ---------------------------------------------------------------------------
// Probe
// ---------------------------------------------------------------------------

const PROBE_FONT_PX = 64;
const PROBE_W = 120;
const PROBE_H = 120;

function makeProbeContext() {
  const canvas = document.createElement('canvas');
  canvas.width = PROBE_W;
  canvas.height = PROBE_H;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  return { canvas, ctx };
}

function renderGlyph(ctx, ch, weight) {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, PROBE_W, PROBE_H);
  ctx.font = `${weight} ${PROBE_FONT_PX}px ${FONT_STACK}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(ch, 12, 88);
  const img = ctx.getImageData(0, 0, PROBE_W, PROBE_H).data;
  let ink = 0;
  for (let i = 3; i < img.length; i += 4) if (img[i] > 24) ink++;
  return { data: img, ink };
}

function pixelDiffCount(a, b) {
  let diff = 0;
  for (let i = 3; i < a.length; i += 4) {
    if (Math.abs(a[i] - b[i]) > 24) diff++;
  }
  return diff;
}

/**
 * Probe Unicode glyph support with a canvas ink + width test.
 * A glyph set is supported only when:
 *  - every sample glyph draws ink,
 *  - its raster is not identical to the missing-glyph "tofu" raster,
 *  - all sample glyphs share a consistent monospace advance width.
 */
export function probeGlyphs() {
  const { ctx } = makeProbeContext();
  const tofuRefs = [];
  for (const missing of ['\u{10FFFD}', '\uE123', '\u0378']) {
    const r = renderGlyph(ctx, missing, 400);
    if (r.ink > 0) tofuRefs.push(r);
  }
  const blank = renderGlyph(ctx, ' ', 400);

  function isTofu(r) {
    if (r.ink === 0) return true;
    if (blank.ink > 0 && pixelDiffCount(r.data, blank.data) < Math.max(4, r.ink * 0.02)) return true;
    for (const t of tofuRefs) {
      const d = pixelDiffCount(r.data, t.data);
      if (d < Math.max(6, Math.min(r.ink, t.ink) * 0.06)) return true;
    }
    return false;
  }

  function measureWidth(ch, weight) {
    ctx.font = `${weight} ${PROBE_FONT_PX}px ${FONT_STACK}`;
    return ctx.measureText(ch).width;
  }

  function probeSet(samples, weight = 400, allowMixedWidth = false) {
    const widths = [];
    for (const ch of samples) {
      const r = renderGlyph(ctx, ch, weight);
      if (isTofu(r)) return { ok: false, reason: 'missing glyph' };
      widths.push(measureWidth(ch, weight));
    }
    const min = Math.min(...widths);
    const max = Math.max(...widths);
    if (!(min > 0)) return { ok: false, reason: 'missing glyph' };
    if (!allowMixedWidth && max - min > 1.5) return { ok: false, reason: 'inconsistent width' };
    return { ok: true, width: widths[0] };
  }

  const sets = {
    braille: probeSet(['\u28FF', '\u2801', '\u28A0']),
    quadrant: probeSet(['\u259B', '\u259A', '\u259F', '\u2588']),
    halfblock: probeSet(['\u2580', '\u2584', '\u2588']),
    sextant: probeSet(['\u{1FB00}', '\u{1FB0B}', '\u{1FB3B}']),
    box: probeSet(['\u2500', '\u2502', '\u256D', '\u256E', '\u2570', '\u256F', '\u253C', '\u2550', '\u2551', '\u2554']),
    diagonals: probeSet(['\u2571', '\u2572']),
    shade: probeSet(['\u2591', '\u2592', '\u2593', '\u2588']),
    // Ramp glyph sets may mix narrow and wide symbols; the renderer centers each glyph per cell.
    stipple: probeSet(['\u00B7', '\u2022', '\u25CF', '\u25C9', '\u2588'], 400, true),
    geometric: probeSet(['\u00B7', '\u2219', '\u2218', '\u25CB', '\u25CE', '\u25CF', '\u25D0', '\u25D1', '\u25D2', '\u25D3', '\u25D5', '\u2588'], 400, true),
  };

  const supported = {};
  const reasons = {};
  for (const [k, v] of Object.entries(sets)) {
    supported[k] = v.ok;
    if (!v.ok) reasons[k] = v.reason;
  }
  // ASCII fallbacks are always available.
  supported.ascii = true;

  // Metric cache: measured at 100px, scaled by transforms at draw time.
  const metricCache = new Map();
  const REF_CHARS = {
    braille: '\u28FF',
    quadrant: '\u2588',
    halfblock: '\u2588',
    sextant: '\u{1FB3B}',
    edge: '\u2588',
    asciiEdge: '\u2588',
    ramp: '\u2588',
  };

  function getMetrics(setKey, weight = 400) {
    const key = `${setKey}|${weight}`;
    let m = metricCache.get(key);
    if (m) return m;
    const ref = REF_CHARS[setKey] || '\u2588';
    ctx.font = `${weight} 100px ${FONT_STACK}`;
    const tm = ctx.measureText(ref);
    const advance = tm.width > 0 ? tm.width : 60;
    const ascent = Number.isFinite(tm.actualBoundingBoxAscent) ? tm.actualBoundingBoxAscent : 76;
    const descent = Number.isFinite(tm.actualBoundingBoxDescent) ? tm.actualBoundingBoxDescent : 24;
    const inkLeft = Number.isFinite(tm.actualBoundingBoxLeft) ? -tm.actualBoundingBoxLeft : 0;
    m = {
      advance,
      ascent: Math.max(1, ascent),
      descent: Math.max(1, descent),
      inkLeft,
      height: Math.max(1, ascent + descent),
    };
    metricCache.set(key, m);
    return m;
  }

  return { supported, reasons, getMetrics };
}

/** Resolve the effective ramp key for a requested ramp set. */
export function resolveRampKey(rampKey, probe) {
  if (rampKey === 'custom') return 'custom';
  if (rampKey === 'blocks' && !probe.supported.shade) return 'standard';
  if (rampKey === 'stipple' && !probe.supported.stipple) return 'standard';
  if (rampKey === 'geometric' && !probe.supported.geometric) return 'standard';
  if (!RAMPS[rampKey]) return 'standard';
  return rampKey;
}
