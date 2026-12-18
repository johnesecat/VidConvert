// palettes.js — curated retro palettes and scientific heatmap LUTs (shared by GPU + CPU engines).

export function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const v = parseInt(h.length === 3 ? h.split('').map((c) => c + c).join('') : h, 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255];
}

export const PALETTES = {
  gameboy: {
    name: 'Game Boy 4-Color',
    colors: ['#0f380f', '#306230', '#8bac0f', '#9bbc0f'],
  },
  cga: {
    name: 'CGA 16',
    colors: [
      '#000000', '#0000aa', '#00aa00', '#00aaaa', '#aa0000', '#aa00aa', '#aa5500', '#aaaaaa',
      '#555555', '#5555ff', '#55ff55', '#55ffff', '#ff5555', '#ff55ff', '#ffff55', '#ffffff',
    ],
  },
  pico8: {
    name: 'PICO-8',
    colors: [
      '#000000', '#1d2b53', '#7e2553', '#008751', '#ab5236', '#5f574f', '#c2c3c7', '#fff1e8',
      '#ff004d', '#ffa300', '#ffec27', '#00e436', '#29adff', '#83769c', '#ff77a8', '#ffccaa',
    ],
  },
  nes: {
    name: 'NES 54',
    colors: [
      '#59595f', '#00008f', '#18008f', '#3f0077', '#550055', '#550011', '#550000', '#442200',
      '#333300', '#113300', '#003311', '#004444', '#004466', '#000000', '#080808', '#aaaaaa',
      '#0044dd', '#5511ee', '#7700ee', '#9900bb', '#aa0055', '#993300', '#884400', '#666600',
      '#336600', '#006600', '#006655', '#005588', '#eeeeee', '#4488ff', '#7777ff', '#9944ff',
      '#bb44ee', '#cc5599', '#dd6644', '#cc8800', '#bbaa00', '#77bb00', '#22bb22', '#22bb77',
      '#22bbcc', '#444444', '#99ccff', '#aaaaff', '#bb99ff', '#dd99ff', '#ee99dd', '#eeaaaa',
      '#eebb99', '#eedd88', '#bbdd88', '#99dd99', '#99ddbb', '#99ddee',
    ],
  },
  cyberpunk: {
    name: 'Cyberpunk Neon',
    colors: [
      '#05060f', '#0b1026', '#1b1f3b', '#2d1b69', '#4b1d8f', '#6a00f4', '#9d00ff', '#b026ff',
      '#ff2e88', '#ff5e5b', '#ff9f1c', '#ffe66d', '#00f5d4', '#00bbf9', '#00f0ff', '#ffffff',
    ],
  },
  full: {
    name: 'Full Color',
    colors: null, // handled as RGB444 quantisation
  },
};

export const PALETTE_ORDER = ['gameboy', 'cga', 'pico8', 'nes', 'cyberpunk', 'full'];

// ---------------------------------------------------------------------------
// Scientific heatmap LUTs
// ---------------------------------------------------------------------------

// 11-stop Inferno approximation (matplotlib-like, 0..255).
const INFERNO_STOPS = [
  [0, 0, 4], [22, 11, 57], [66, 10, 104], [106, 23, 110], [147, 38, 103], [188, 55, 84],
  [221, 81, 58], [243, 120, 25], [252, 165, 10], [246, 215, 70], [252, 255, 164],
];

const PLASMA_STOPS = [
  [13, 8, 135], [58, 4, 150], [97, 10, 163], [139, 10, 165], [185, 50, 137],
  [219, 92, 104], [244, 136, 73], [254, 188, 43], [240, 249, 33],
];

const IRONBOW_STOPS = [
  [0, 0, 0], [20, 0, 70], [90, 0, 120], [180, 10, 110], [235, 60, 40],
  [250, 140, 10], [255, 225, 60], [255, 255, 255],
];

const NVG_STOPS = [
  [0, 4, 1], [2, 30, 6], [8, 80, 20], [30, 150, 50], [110, 225, 110], [215, 255, 205],
];

export const THERMAL_ORDER = ['inferno', 'ironbow', 'turbo', 'plasma', 'nvg'];

export const THERMAL_LABELS = {
  inferno: 'Inferno',
  ironbow: 'Ironbow',
  turbo: 'Turbo',
  plasma: 'Plasma',
  nvg: 'Night Vision (NVG)',
};

function sampleStops(stops, t) {
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  const a = stops[i];
  const b = stops[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

// Google Turbo polynomial approximation (Anton Mikhailov / Ruofei Du, Apache-2.0).
export function turboColor(t) {
  const x = Math.min(1, Math.max(0, t));
  const x2 = x * x;
  const x3 = x2 * x;
  const x4 = x2 * x2;
  const x5 = x4 * x;
  const r = 0.13572138 + 4.6153926 * x - 42.66032258 * x2 + 132.13108234 * x3 - 152.94239396 * x4 + 59.28637943 * x5;
  const g = 0.09140261 + 2.19418839 * x + 4.84296658 * x2 - 14.18503333 * x3 + 4.27729857 * x4 + 2.82956604 * x5;
  const b = 0.1066733 + 12.64194608 * x - 60.58204836 * x2 + 110.36276771 * x3 - 89.90310912 * x4 + 27.34824973 * x5;
  return [Math.min(255, Math.max(0, r * 255)), Math.min(255, Math.max(0, g * 255)), Math.min(255, Math.max(0, b * 255))];
}

export function thermalColor(name, t) {
  switch (name) {
    case 'inferno': return sampleStops(INFERNO_STOPS, t);
    case 'plasma': return sampleStops(PLASMA_STOPS, t);
    case 'ironbow': return sampleStops(IRONBOW_STOPS, t);
    case 'nvg': return sampleStops(NVG_STOPS, t);
    case 'turbo':
    default: return turboColor(t);
  }
}

// Precomputed 256-entry RGB LUTs for the CPU fallback.
export const THERMAL_LUTS = {};
for (const name of THERMAL_ORDER) {
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const c = thermalColor(name, i / 255);
    lut[i * 3] = Math.round(c[0]);
    lut[i * 3 + 1] = Math.round(c[1]);
    lut[i * 3 + 2] = Math.round(c[2]);
  }
  THERMAL_LUTS[name] = lut;
}

// Palette RGB arrays for the CPU fallback.
export const PALETTE_RGB = {};
for (const key of PALETTE_ORDER) {
  const p = PALETTES[key];
  PALETTE_RGB[key] = p.colors ? p.colors.map(hexToRgb) : null;
}

// Blueprint / neon line colour presets (shared by GPU + CPU).
export const BLUEPRINT_SCHEMES = {
  cyan: { name: 'Blueprint Cyan', line: [0.36, 0.86, 1.0], bg: [0.016, 0.055, 0.12] },
  magenta: { name: 'Neon Magenta', line: [1.0, 0.2, 0.86], bg: [0.04, 0.01, 0.09] },
  green: { name: 'Matrix Green', line: [0.32, 1.0, 0.46], bg: [0.0, 0.04, 0.02] },
  amber: { name: 'Amber Vector', line: [1.0, 0.68, 0.16], bg: [0.06, 0.03, 0.0] },
};
