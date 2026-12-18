// shader-engine.js — WebGL2 multi-pass rendering pipeline (GLSL ES 3.00).
// Passes: Scharr gradient -> (structure tensor | separable Gaussian blurs) -> style shader
//         -> (quarter-res bloom) -> temporal anti-flicker ping-pong -> final copy.
// All FBOs, textures and programs are reused across frames (constant GPU memory).

import { PALETTES, PALETTE_ORDER, BLUEPRINT_SCHEMES, hexToRgb, THERMAL_LUTS } from './palettes.js';

const VERT = `#version 300 es
layout(location = 0) in vec2 aPos;
out vec2 vUV;
void main() {
  vUV = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const HEAD = `#version 300 es
precision highp float;
precision highp int;
in vec2 vUV;
out vec4 outColor;
`;

const LUM = `
float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
`;

const TONE = `
uniform float uBrightness;
uniform float uGamma;
vec3 tone(vec3 c) {
  c = clamp(c + uBrightness, 0.0, 1.0);
  return pow(c, vec3(uGamma));
}
`;

const NOISE = `
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}
float stripe(float coord, float period) {
  float f = abs(fract(coord / period) - 0.5) * 2.0;
  return smoothstep(0.55, 0.85, f);
}
float hatchLayer(vec2 p, float ang, float period, float width) {
  float c = cos(ang), s = sin(ang);
  vec2 q = vec2(p.x * c + p.y * s, -p.x * s + p.y * c);
  q.x += sin(q.y * 0.085) * 1.5 + (vnoise(q * 0.09) - 0.5) * 2.6;
  float f = abs(fract(q.x / period) - 0.5) * 2.0;
  return smoothstep(1.0 - width, 1.0 - width * 0.42, f);
}
float hatchInk(vec2 p, float l, float intensity) {
  if (intensity <= 0.001) return 0.0;
  float w = 0.24 + 0.22 * intensity;
  float t1 = smoothstep(0.78, 0.52, l);
  float t2 = smoothstep(0.55, 0.30, l);
  float t3 = smoothstep(0.32, 0.12, l);
  float h1 = hatchLayer(p, 0.785398, 7.5, w) * t1;
  float h2 = hatchLayer(p, -0.785398, 9.0, w) * t2;
  float h3 = hatchLayer(p, 0.087266, 9.5, w) * t3 * 0.85;
  return max(h1, max(h2, h3)) * clamp(intensity * 1.55, 0.0, 1.0);
}
float paperGrain(vec2 p) {
  float base = vnoise(p * 0.72);
  float fine = vnoise(p * 2.9 + 17.0);
  float fiber = vnoise(vec2(p.x * 0.26, p.y * 2.1)) * 0.6 + vnoise(vec2(p.x * 1.5, p.y * 4.2)) * 0.4;
  return base * 0.55 + fine * 0.25 + fiber * 0.35;
}
`;

const INK = `
uniform sampler2D uGrad;
uniform sampler2D uBlurA;
uniform sampler2D uBlurB;
uniform vec2 uRes;
uniform float uEdgeAlgo;
uniform float uSensitivity;
uniform float uThickness;

float gradMag(vec2 uv) { return texture(uGrad, clamp(uv, 0.0, 1.0)).a; }

float scharrInk(vec2 uv) {
  vec2 px = 1.0 / uRes;
  float r = max(0.0, (uThickness - 1.0) * 1.2);
  float m = gradMag(uv);
  if (r > 0.01) {
    float d = r * 0.7071;
    m = max(m, gradMag(uv + px * vec2(r, 0.0)));
    m = max(m, gradMag(uv + px * vec2(-r, 0.0)));
    m = max(m, gradMag(uv + px * vec2(0.0, r)));
    m = max(m, gradMag(uv + px * vec2(0.0, -r)));
    m = max(m, gradMag(uv + px * vec2(d, d)));
    m = max(m, gradMag(uv + px * vec2(-d, d)));
    m = max(m, gradMag(uv + px * vec2(d, -d)));
    m = max(m, gradMag(uv + px * vec2(-d, -d)));
    if (r > 1.5) {
      float h = r * 0.5;
      float hd = h * 0.7071;
      m = max(m, gradMag(uv + px * vec2(h, 0.0)));
      m = max(m, gradMag(uv + px * vec2(-h, 0.0)));
      m = max(m, gradMag(uv + px * vec2(0.0, h)));
      m = max(m, gradMag(uv + px * vec2(0.0, -h)));
      m = max(m, gradMag(uv + px * vec2(hd, hd)));
      m = max(m, gradMag(uv + px * vec2(-hd, hd)));
      m = max(m, gradMag(uv + px * vec2(hd, -hd)));
      m = max(m, gradMag(uv + px * vec2(-hd, -hd)));
    }
  }
  float thr = 0.52 - 0.45 * uSensitivity;
  float soft = 0.07 + 0.025 * min(6.0, uThickness);
  float a = smoothstep(thr - soft, thr + soft, m);
  return clamp(a * (0.88 + 0.22 * smoothstep(thr, 1.0, m)), 0.0, 1.0);
}

float xdogInk(vec2 uv) {
  float g1 = luma(tone(texture(uBlurA, uv).rgb));
  float g2 = luma(tone(texture(uBlurB, uv).rgb));
  float p = 12.0;
  float u = g1 + p * (g1 - g2);
  float eps = 0.36 - 0.20 * uSensitivity;
  float phi = 20.0 + 16.0 * uSensitivity;
  if (u >= eps) return 0.0;
  float gate = smoothstep(0.012, 0.045, gradMag(uv));
  float ink = smoothstep(0.0, 1.0, clamp((eps - u) * phi, 0.0, 1.0));
  return ink * gate;
}

float edgeInk(vec2 uv) {
  if (uEdgeAlgo > 0.5) return xdogInk(uv);
  return scharrInk(uv);
}
`;

// ---------------------------------------------------------------------------
// Fragment shaders
// ---------------------------------------------------------------------------

const FS_GRAD = HEAD + LUM + TONE + `
uniform sampler2D uSrc;
uniform vec2 uRes;
float L(vec2 uv) { return luma(tone(texture(uSrc, clamp(uv, 0.0, 1.0)).rgb)); }
void main() {
  vec2 px = 1.0 / uRes;
  vec2 uv = vUV;
  float tl = L(uv + px * vec2(-1.0, -1.0));
  float tm = L(uv + px * vec2(0.0, -1.0));
  float tr = L(uv + px * vec2(1.0, -1.0));
  float ml = L(uv + px * vec2(-1.0, 0.0));
  float mc = L(uv);
  float mr = L(uv + px * vec2(1.0, 0.0));
  float bl = L(uv + px * vec2(-1.0, 1.0));
  float bm = L(uv + px * vec2(0.0, 1.0));
  float br = L(uv + px * vec2(1.0, 1.0));
  float gx = ((3.0 * tr + 10.0 * mr + 3.0 * br) - (3.0 * tl + 10.0 * ml + 3.0 * bl)) / 16.0;
  float gy = ((3.0 * bl + 10.0 * bm + 3.0 * br) - (3.0 * tl + 10.0 * tm + 3.0 * tr)) / 16.0;
  float mag = sqrt(gx * gx + gy * gy);
  outColor = vec4(clamp(gx * 0.5 + 0.5, 0.0, 1.0), clamp(gy * 0.5 + 0.5, 0.0, 1.0), clamp(mc, 0.0, 1.0), clamp(mag, 0.0, 1.0));
}`;

const FS_TENSOR = HEAD + `
uniform sampler2D uGrad;
uniform vec2 uRes;
void main() {
  vec2 px = 1.0 / uRes;
  float jxx = 0.0, jyy = 0.0, jxy = 0.0, ws = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      float w = (i == 0 ? 2.0 : 1.0) * (j == 0 ? 2.0 : 1.0);
      vec2 g = texture(uGrad, vUV + vec2(float(i), float(j)) * px).rg * 2.0 - 1.0;
      jxx += g.x * g.x * w;
      jyy += g.y * g.y * w;
      jxy += g.x * g.y * w;
      ws += w;
    }
  }
  jxx /= ws; jyy /= ws; jxy /= ws;
  float trace = jxx + jyy;
  float diff = jxx - jyy;
  float disc = sqrt(diff * diff + 4.0 * jxy * jxy);
  float l1 = 0.5 * (trace + disc);
  float l2 = 0.5 * (trace - disc);
  float aniso = (l1 - l2) / (l1 + l2 + 1e-5);
  float gradAng = 0.5 * atan(2.0 * jxy, diff);
  float tang = gradAng + 1.5707963;
  outColor = vec4(fract(tang / 3.14159265), clamp(aniso, 0.0, 1.0), clamp(sqrt(l1 + l2), 0.0, 1.0), 1.0);
}`;

const FS_BLUR = HEAD + `
uniform sampler2D uTex;
uniform vec2 uDir;
uniform float uSigma;
void main() {
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  float s2 = max(0.04, uSigma * uSigma);
  for (int i = -6; i <= 6; i++) {
    float fi = float(i);
    float w = exp(-0.5 * fi * fi / s2);
    acc += texture(uTex, clamp(vUV + uDir * fi, 0.0, 1.0)).rgb * w;
    wsum += w;
  }
  outColor = vec4(acc / wsum, 1.0);
}`;

const FS_OUTLINE = HEAD + LUM + TONE + NOISE + INK + `
uniform sampler2D uSrc;
uniform float uHatch;
uniform float uPaper;
void main() {
  vec2 uv = vUV;
  float ink = edgeInk(uv);
  vec3 srcC = tone(texture(uSrc, uv).rgb);
  float l = luma(srcC);
  float hatch = hatchInk(gl_FragCoord.xy, l, uHatch);
  ink = clamp(max(ink, hatch * 0.82), 0.0, 1.0);
  // Fine paper grain, fibers and a warm vignette.
  float g = paperGrain(gl_FragCoord.xy) * uPaper;
  vec3 paper = vec3(0.972, 0.955, 0.915) - g * vec3(0.40, 0.41, 0.38);
  vec2 q = uv - 0.5;
  paper *= 1.0 - dot(q, q) * 0.30;
  vec3 inkC = vec3(0.070, 0.076, 0.110) + g * vec3(0.24, 0.24, 0.22);
  outColor = vec4(mix(paper, inkC, ink), 1.0);
}`;

const FS_FULLCOLOR = HEAD + LUM + TONE + NOISE + INK + `
uniform sampler2D uSrc;
uniform sampler2D uTensor;
uniform float uRadius;
uniform float uQuant;
uniform float uSoft;
uniform float uSat;
uniform float uHatch;
uniform float uPaper;
void main() {
  vec2 uv = vUV;
  vec2 px = 1.0 / uRes;
  vec4 tb = texture(uTensor, uv);
  float ang = tb.r * 3.14159265;
  float an = tb.g;
  vec2 tang = vec2(cos(ang), sin(ang));
  vec2 nrm = vec2(-tang.y, tang.x);
  float r = uRadius;
  float sPar = max(0.6, r * 0.9);
  float sPerp = max(0.55, r * (1.0 - 0.85 * an));
  float w0 = 0.0, w1 = 0.0, w2 = 0.0, w3 = 0.0;
  vec3 c0 = vec3(0.0), c1 = vec3(0.0), c2 = vec3(0.0), c3 = vec3(0.0);
  float l0 = 0.0, l1 = 0.0, l2 = 0.0, l3 = 0.0;
  float q0 = 0.0, q1 = 0.0, q2 = 0.0, q3 = 0.0;
  for (int j = -5; j <= 5; j++) {
    for (int i = -5; i <= 5; i++) {
      float fi = float(i);
      float fj = float(j);
      if (abs(fi) > r || abs(fj) > r) continue;
      if (fi * fi + fj * fj > r * r + 0.5) continue;
      float par = fi * tang.x + fj * tang.y;
      float perp = fi * nrm.x + fj * nrm.y;
      float w = exp(-0.5 * ((par * par) / (sPar * sPar) + (perp * perp) / (sPerp * sPerp)));
      if (w < 0.03) continue;
      vec3 c = tone(texture(uSrc, clamp(uv + vec2(fi, fj) * px, 0.0, 1.0)).rgb);
      float l = luma(c);
      if (i >= 0 && j >= 0) { w0 += w; c0 += c * w; l0 += l * w; q0 += l * l * w; }
      else if (i < 0 && j >= 0) { w1 += w; c1 += c * w; l1 += l * w; q1 += l * l * w; }
      else if (i >= 0 && j < 0) { w2 += w; c2 += c * w; l2 += l * w; q2 += l * l * w; }
      else { w3 += w; c3 += c * w; l3 += l * w; q3 += l * l * w; }
    }
  }
  vec3 col = vec3(0.0);
  float wsum = 0.0;
  if (w0 > 1e-5) { float m = l0 / w0; float v = max(0.0, q0 / w0 - m * m); float wq = w0 / ((v + 1e-4) * (v + 1e-4)); col += (c0 / w0) * wq; wsum += wq; }
  if (w1 > 1e-5) { float m = l1 / w1; float v = max(0.0, q1 / w1 - m * m); float wq = w1 / ((v + 1e-4) * (v + 1e-4)); col += (c1 / w1) * wq; wsum += wq; }
  if (w2 > 1e-5) { float m = l2 / w2; float v = max(0.0, q2 / w2 - m * m); float wq = w2 / ((v + 1e-4) * (v + 1e-4)); col += (c2 / w2) * wq; wsum += wq; }
  if (w3 > 1e-5) { float m = l3 / w3; float v = max(0.0, q3 / w3 - m * m); float wq = w3 / ((v + 1e-4) * (v + 1e-4)); col += (c3 / w3) * wq; wsum += wq; }
  col /= max(wsum, 1e-6);
  // Soft-step colour quantisation.
  vec3 qc = col * uQuant;
  vec3 fl = floor(qc);
  vec3 fr = qc - fl;
  vec3 st = mix(step(vec3(0.5), fr), smoothstep(vec3(0.35), vec3(0.65), fr), uSoft);
  col = clamp((fl + st) / uQuant, 0.0, 1.0);
  // Saturation boost.
  float lc = luma(col);
  col = clamp(vec3(lc) + (col - vec3(lc)) * (1.0 + uSat), 0.0, 1.0);
  // Ink outline (multiply) + tone-aware cross-hatching.
  float ink = edgeInk(uv);
  float l = luma(tone(texture(uSrc, uv).rgb));
  float hatch = hatchInk(gl_FragCoord.xy, l, uHatch);
  ink = max(ink, hatch * 0.72);
  col *= 1.0 - clamp(ink * 0.95, 0.0, 1.0);
  // Paper grain, fibers and a soft warm vignette.
  float g = paperGrain(gl_FragCoord.xy) * uPaper;
  col = clamp(col * (1.0 - g * 0.34) + g * 0.05, 0.0, 1.0);
  vec2 q = uv - 0.5;
  col *= 1.0 - dot(q, q) * 0.22 * (0.35 + uPaper);
  outColor = vec4(col, 1.0);
}`;

const FS_COMIC = HEAD + LUM + TONE + NOISE + INK + `
uniform sampler2D uSrc;
uniform float uCelLevels;
uniform float uHalftoneScale;
uniform float uHalftoneStrength;
uniform float uComicSat;
float dotCov(float v, vec2 p, float ang, float scale, vec2 off) {
  if (v <= 0.004) return 0.0;
  float c = cos(ang), s = sin(ang);
  vec2 q = p + off;
  vec2 r = vec2(q.x * c + q.y * s, -q.x * s + q.y * c) / scale;
  vec2 f = fract(r) - 0.5;
  float d = length(f);
  float rad = sqrt(v / 3.14159265) * 1.08 + v * 0.025;
  float aa = 1.0 / scale;
  return clamp((rad - d) / aa + 0.5, 0.0, 1.0);
}
void main() {
  vec3 c = tone(texture(uSrc, vUV).rgb);
  float l = luma(c);
  c = clamp(vec3(l) + (c - vec3(l)) * (1.3 + uComicSat * 0.6), 0.0, 1.0);
  c = floor(c * uCelLevels + 0.5) / uCelLevels;
  float K = 1.0 - max(c.r, max(c.g, c.b));
  float den = 1.0 - K + 1e-5;
  float C = (1.0 - c.r - K) / den;
  float M = (1.0 - c.g - K) / den;
  float Y = (1.0 - c.b - K) / den;
  vec2 p = gl_FragCoord.xy;
  float S = uHalftoneScale;
  float mis = S / 7.0;
  // Subtle CMYK plate misregistration, like a real print run.
  float covC = dotCov(C, p, 0.261799, S, vec2(0.9, -0.35) * mis);   // Cyan 15 deg
  float covM = dotCov(M, p, 1.308997, S, vec2(-0.55, 0.45) * mis);  // Magenta 75 deg
  float covY = dotCov(Y, p, 0.0, S, vec2(0.35, 0.8) * mis);         // Yellow 0 deg
  float covK = dotCov(K, p, 0.785398, S, vec2(0.0, 0.0));           // Black 45 deg
  vec3 h = vec3(0.98, 0.97, 0.94);
  h.r *= 1.0 - covC * 0.86;
  h.g *= 1.0 - covM * 0.86;
  h.b *= 1.0 - covY * 0.86;
  h *= 1.0 - covK * 0.82;
  vec3 col = mix(c, h, uHalftoneStrength);
  float ink = scharrInk(vUV);
  col *= 1.0 - clamp(ink * 0.96, 0.0, 1.0);
  vec2 px = 1.0 / uRes;
  float mOff = texture(uGrad, clamp(vUV + vec2(-2.0, 2.0) * px, 0.0, 1.0)).a;
  float thr = 0.52 - 0.45 * uSensitivity;
  float rim = smoothstep(thr, thr + 0.18, mOff) * smoothstep(0.5, 0.8, l) * (1.0 - ink);
  col = mix(col, vec3(1.0), rim * 0.66);
  // Newsprint grain and soft vignette.
  float g = paperGrain(gl_FragCoord.xy);
  col = clamp(col * (1.0 - g * 0.065) + (g - 0.5) * 0.03, 0.0, 1.0);
  vec2 q = vUV - 0.5;
  col *= 1.0 - dot(q, q) * 0.20;
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

const FS_THERMAL = HEAD + LUM + TONE + `
uniform sampler2D uSrc;
uniform sampler2D uGrad;
uniform sampler2D uHeatTex;
uniform vec2 uRes;
uniform float uContours;
uniform float uContourDensity;
vec3 heat(float t) {
  float u = (clamp(t, 0.0, 1.0) * 255.0 + 0.5) / 256.0;
  return texture(uHeatTex, vec2(u, 0.5)).rgb;
}
void main() {
  vec2 uv = vUV;
  vec2 px = 1.0 / uRes;
  float l0 = clamp(luma(tone(texture(uSrc, uv).rgb)), 0.0, 1.0);
  // 3x3 local mean for detail-enhanced thermal contrast.
  float local = 0.0;
  float wsum = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      float w = (i == 0 ? 2.0 : 1.0) * (j == 0 ? 2.0 : 1.0);
      vec2 o = vec2(float(i), float(j)) * px * 2.6;
      local += clamp(luma(tone(texture(uSrc, clamp(uv + o, 0.0, 1.0)).rgb)), 0.0, 1.0) * w;
      wsum += w;
    }
  }
  local /= wsum;
  float l = clamp(l0 + (l0 - local) * 1.6, 0.0, 1.0);
  vec3 col = heat(l);
  // Hot-spot glow.
  col += heat(min(1.0, l + 0.12)) * smoothstep(0.72, 1.0, l) * 0.16;
  if (uContours > 0.5) {
    float ft = l * uContourDensity;
    float dist = abs(fract(ft + 0.5) - 0.5);
    float iso = (1.0 - smoothstep(0.0, 0.04, dist)) * smoothstep(0.02, 0.08, l);
    float ft2 = ft * 2.0;
    float dist2 = abs(fract(ft2 + 0.5) - 0.5);
    float iso2 = (1.0 - smoothstep(0.0, 0.055, dist2)) * 0.32 * smoothstep(0.05, 0.16, l);
    float edge = smoothstep(0.32, 0.55, texture(uGrad, clamp(uv, 0.0, 1.0)).a);
    float line = clamp(max(iso * 0.8, max(iso2, edge * 0.85)), 0.0, 1.0);
    vec3 lineCol = mix(vec3(1.0), heat(min(1.0, l + 0.1)), 0.3);
    col = mix(col, lineCol, line * 0.78);
  }
  vec2 q = uv - 0.5;
  col *= 1.0 - dot(q, q) * 0.26;
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

const FS_PIXEL = HEAD + LUM + TONE + `
uniform sampler2D uSrc;
uniform sampler2D uPaletteTex;
uniform vec2 uRes;
uniform float uPixelSize;
uniform float uBayerSize;
uniform float uPaletteCount;
uniform float uDither;
float b2i(vec2 p) {
  vec2 q = mod(floor(p), 2.0);
  if (q.x < 0.5 && q.y < 0.5) return 0.0;
  if (q.x > 0.5 && q.y < 0.5) return 2.0;
  if (q.x < 0.5 && q.y > 0.5) return 3.0;
  return 1.0;
}
float b4i(vec2 p) { return 4.0 * b2i(mod(p, 2.0)) + b2i(floor(p / 2.0)); }
float b8i(vec2 p) { return 4.0 * b4i(mod(p, 4.0)) + b2i(floor(p / 4.0)); }
float bayerVal(vec2 p, float n) {
  if (n < 2.5) return (b2i(p) + 0.5) / 4.0;
  if (n < 5.5) return (b4i(p) + 0.5) / 16.0;
  return (b8i(p) + 0.5) / 64.0;
}
void main() {
  float P = uPixelSize;
  vec2 block = floor(gl_FragCoord.xy / P);
  vec2 baseUV = (block + 0.5) * P / uRes;
  vec2 px = 1.0 / uRes;
  vec3 c = vec3(0.0);
  float wsum = 0.0;
  for (int j = -1; j <= 1; j++) {
    for (int i = -1; i <= 1; i++) {
      float w = (i == 0 ? 2.0 : 1.0) * (j == 0 ? 2.0 : 1.0);
      vec2 o = vec2(float(i), float(j)) * P * 0.3 * px;
      c += tone(texture(uSrc, clamp(baseUV + o, 0.0, 1.0)).rgb) * w;
      wsum += w;
    }
  }
  c /= wsum;
  // Gentle contrast + vibrance after area averaging.
  c = clamp((c - 0.5) * 1.06 + 0.5, 0.0, 1.0);
  float lg = luma(c);
  c = clamp(vec3(lg) + (c - vec3(lg)) * 1.08, 0.0, 1.0);
  float bv = bayerVal(block, uBayerSize);
  c = clamp(c + (bv - 0.5) * uDither * 0.42, 0.0, 1.0);
  vec3 outc;
  if (uPaletteCount < 0.5) {
    outc = floor(c * 15.0 + 0.5) / 15.0;
  } else {
    float best = 1e9;
    outc = vec3(0.0);
    int cnt = int(uPaletteCount);
    for (int i = 0; i < 64; i++) {
      if (i >= cnt) break;
      vec3 pc = texelFetch(uPaletteTex, ivec2(i, 0), 0).rgb;
      vec3 d = c - pc;
      float dist = 2.0 * d.r * d.r + 4.0 * d.g * d.g + 3.0 * d.b * d.b;
      if (dist < best) { best = dist; outc = pc; }
    }
  }
  outColor = vec4(outc, 1.0);
}`;

const FS_BLUEPRINT = HEAD + LUM + TONE + NOISE + INK + `
uniform vec3 uLineColor;
uniform vec3 uBgColor;
uniform float uGridSize;
uniform float uGridOpacity;
void main() {
  vec2 p = gl_FragCoord.xy;
  vec2 uv = vUV;
  float G = uGridSize;
  vec2 gm = abs(fract(p / G - 0.5) - 0.5) * G;
  vec2 lineM = 1.0 - smoothstep(vec2(0.0), vec2(1.15), gm);
  float minor = max(lineM.x, lineM.y);
  vec2 gmaj = abs(fract(p / (G * 4.0) - 0.5) - 0.5) * (G * 4.0);
  vec2 lineB = 1.0 - smoothstep(vec2(0.0), vec2(1.5), gmaj);
  float maj = max(lineB.x, lineB.y);
  // Crosshair ticks on major intersections.
  vec2 mc = mod(p, vec2(G * 4.0));
  vec2 md = min(mc, vec2(G * 4.0) - mc);
  float tickH = (1.0 - smoothstep(0.0, 1.5, md.y)) * (1.0 - smoothstep(5.0, 7.0, md.x));
  float tickV = (1.0 - smoothstep(0.0, 1.5, md.x)) * (1.0 - smoothstep(5.0, 7.0, md.y));
  float plus = max(tickH, tickV);
  // Corner registration brackets.
  vec2 dp = min(p, uRes - p);
  float m0 = min(uRes.x, uRes.y);
  float inset = m0 * 0.028;
  float arm = m0 * 0.085;
  float brT = max(1.2, m0 * 0.0032);
  float onX = 1.0 - smoothstep(brT, brT + 1.2, abs(dp.x - inset));
  float onY = 1.0 - smoothstep(brT, brT + 1.2, abs(dp.y - inset));
  float withinY = smoothstep(inset - 1.0, inset + 1.0, dp.y) * (1.0 - smoothstep(inset + arm - 2.0, inset + arm, dp.y));
  float withinX = smoothstep(inset - 1.0, inset + 1.0, dp.x) * (1.0 - smoothstep(inset + arm - 2.0, inset + arm, dp.x));
  float bracket = max(onX * withinY, onY * withinX);
  float gcol = (minor * 0.14 + maj * 0.28 + plus * 0.6 + bracket * (0.55 + 0.35 * uGridOpacity)) * uGridOpacity;
  float k = edgeInk(uv);
  float gm2 = texture(uGrad, clamp(uv, 0.0, 1.0)).a;
  float core = clamp(k * (0.72 + 0.55 * smoothstep(0.35, 1.0, gm2)), 0.0, 1.0);
  vec3 col = uBgColor + uLineColor * (gcol + core * 1.5 + core * core * 0.75);
  col = mix(col, vec3(1.0), smoothstep(0.55, 1.0, core) * 0.38);
  vec2 q = uv - 0.5;
  col = col * (1.0 - dot(q, q) * 0.42) + (vnoise(p * 0.65) - 0.5) * 0.018;
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

const FS_BLOOM_BRIGHT = HEAD + `
uniform sampler2D uTex;
void main() {
  vec3 c = texture(uTex, vUV).rgb;
  float l = max(c.r, max(c.g, c.b));
  float k = smoothstep(0.25, 0.75, l);
  outColor = vec4(c * k, 1.0);
}`;

const FS_TEMPORAL = HEAD + LUM + `
uniform sampler2D uCur;
uniform sampler2D uHist;
uniform sampler2D uBloom;
uniform sampler2D uBloomWide;
uniform float uStrength;
uniform float uReset;
uniform float uUseBloom;
uniform float uBloomStrength;
uniform float uBloomWideStrength;
void main() {
  vec3 cur = texture(uCur, vUV).rgb;
  if (uUseBloom > 0.5) {
    cur += texture(uBloom, vUV).rgb * uBloomStrength;
    cur += texture(uBloomWide, vUV).rgb * uBloomWideStrength;
  }
  cur = clamp(cur, 0.0, 1.0);
  if (uReset > 0.5 || uStrength <= 0.0005) {
    outColor = vec4(cur, 1.0);
    return;
  }
  vec3 prev = texture(uHist, vUV).rgb;
  float d = abs(luma(cur) - luma(prev));
  float gate = 1.0 - smoothstep(0.035, 0.16, d);
  outColor = vec4(mix(cur, prev, uStrength * gate), 1.0);
}`;

const FS_FINAL = HEAD + `
uniform sampler2D uTex;
uniform float uInvert;
void main() {
  vec3 c = texture(uTex, vUV).rgb;
  if (uInvert > 0.5) c = 1.0 - c;
  outColor = vec4(c, 1.0);
}`;

// ---------------------------------------------------------------------------
// GL helpers
// ---------------------------------------------------------------------------

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error('Shader compile error: ' + log);
  }
  return sh;
}

class GLProgram {
  constructor(gl, fsSource) {
    this.gl = gl;
    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSource);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(prog);
      gl.deleteProgram(prog);
      throw new Error('Program link error: ' + log);
    }
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    this.prog = prog;
    this.loc = new Map();
    const n = gl.getProgramParameter(prog, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) {
      const info = gl.getActiveUniform(prog, i);
      if (!info) continue;
      const name = info.name.replace(/\[0\]$/, '');
      this.loc.set(name, gl.getUniformLocation(prog, info.name));
    }
  }
  use() { this.gl.useProgram(this.prog); return this; }
  f(name, v) { const l = this.loc.get(name); if (l) this.gl.uniform1f(l, v); return this; }
  i(name, v) { const l = this.loc.get(name); if (l) this.gl.uniform1i(l, v); return this; }
  v2(name, x, y) { const l = this.loc.get(name); if (l) this.gl.uniform2f(l, x, y); return this; }
  v3(name, x, y, z) { const l = this.loc.get(name); if (l) this.gl.uniform3f(l, x, y, z); return this; }
  tex(name, texture, unit) {
    const l = this.loc.get(name);
    if (!l) return this;
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.uniform1i(l, unit);
    return this;
  }
}

const THERMAL_INDEX = { inferno: 0, ironbow: 1, turbo: 2, plasma: 3, nvg: 4 };

export class ShaderEngine {
  constructor() {
    this.available = false;
    this.reason = '';
    this.onContextLost = null;
    this.canvas = document.createElement('canvas');
    this.W = 0;
    this.H = 0;
    this.needReset = true;
    this.paletteKey = '';
    this.paletteCount = 0;
    try {
      this.init();
      this.available = true;
    } catch (err) {
      this.reason = err && err.message ? err.message : String(err);
      this.available = false;
      // eslint-disable-next-line no-console
      console.warn('[VidConvert] WebGL2 unavailable, using Canvas2D fallback:', this.reason);
    }
  }

  init() {
    const gl = this.canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      premultipliedAlpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    if (!gl) throw new Error('WebGL2 context not available');
    this.gl = gl;
    this.canvas.addEventListener('webglcontextlost', (e) => {
      e.preventDefault();
      this.available = false;
      if (typeof this.onContextLost === 'function') this.onContextLost();
    });
    this.programs = {
      grad: new GLProgram(gl, FS_GRAD),
      tensor: new GLProgram(gl, FS_TENSOR),
      blur: new GLProgram(gl, FS_BLUR),
      outline: new GLProgram(gl, FS_OUTLINE),
      fullcolor: new GLProgram(gl, FS_FULLCOLOR),
      comic: new GLProgram(gl, FS_COMIC),
      thermal: new GLProgram(gl, FS_THERMAL),
      pixel: new GLProgram(gl, FS_PIXEL),
      blueprint: new GLProgram(gl, FS_BLUEPRINT),
      bloomBright: new GLProgram(gl, FS_BLOOM_BRIGHT),
      temporal: new GLProgram(gl, FS_TEMPORAL),
      final: new GLProgram(gl, FS_FINAL),
    };
    // Fullscreen quad VAO.
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    // Source video texture.
    this.srcTex = this.createTexture();
    // Palette texture (64 x 1).
    this.paletteTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 64, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(64 * 4));
    // Thermal LUT texture (256 x 1, shared by every heatmap palette).
    this.thermalTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.thermalTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(256 * 4));
    gl.bindTexture(gl.TEXTURE_2D, null);
    this.thermalKey = '';
    this.targets = null;
    this.histRead = null;
    this.histWrite = null;
  }

  createTexture() {
    const gl = this.gl;
    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return tex;
  }

  createTarget(w, h) {
    const gl = this.gl;
    const tex = this.createTexture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    const fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Framebuffer incomplete: 0x' + status.toString(16));
    return { tex, fbo, w, h };
  }

  destroyTargets() {
    if (!this.targets) return;
    const gl = this.gl;
    for (const t of Object.values(this.targets)) {
      if (!t) continue;
      gl.deleteFramebuffer(t.fbo);
      gl.deleteTexture(t.tex);
    }
    this.targets = null;
  }

  ensureSize(W, H) {
    if (W === this.W && H === this.H && this.targets) return;
    this.destroyTargets();
    this.W = W; this.H = H;
    this.canvas.width = W;
    this.canvas.height = H;
    const w4 = Math.max(1, Math.floor(W / 4));
    const h4 = Math.max(1, Math.floor(H / 4));
    this.targets = {
      grad: this.createTarget(W, H),
      auxA: this.createTarget(W, H),
      auxB: this.createTarget(W, H),
      auxC: this.createTarget(W, H),
      style: this.createTarget(W, H),
      histA: this.createTarget(W, H),
      histB: this.createTarget(W, H),
      bloomA: this.createTarget(w4, h4),
      bloomB: this.createTarget(w4, h4),
      bloomC: this.createTarget(w4, h4),
      bloomD: this.createTarget(w4, h4),
    };
    this.histRead = this.targets.histA;
    this.histWrite = this.targets.histB;
    this.needReset = true;
  }

  resetTemporal() { this.needReset = true; }

  updateThermalTex(key) {
    const name = THERMAL_LUTS[key] ? key : 'inferno';
    if (name === this.thermalKey) return;
    this.thermalKey = name;
    const gl = this.gl;
    const lut = THERMAL_LUTS[name];
    const data = new Uint8Array(256 * 4);
    for (let i = 0; i < 256; i++) {
      data[i * 4] = lut[i * 3];
      data[i * 4 + 1] = lut[i * 3 + 1];
      data[i * 4 + 2] = lut[i * 3 + 2];
      data[i * 4 + 3] = 255;
    }
    gl.bindTexture(gl.TEXTURE_2D, this.thermalTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  }

  updatePalette(key) {
    if (key === this.paletteKey) return;
    this.paletteKey = key;
    const gl = this.gl;
    const data = new Uint8Array(64 * 4);
    const pal = PALETTES[key];
    let count = 0;
    if (pal && pal.colors) {
      count = Math.min(64, pal.colors.length);
      for (let i = 0; i < count; i++) {
        const c = hexToRgb(pal.colors[i]);
        data[i * 4] = c[0]; data[i * 4 + 1] = c[1]; data[i * 4 + 2] = c[2]; data[i * 4 + 3] = 255;
      }
    }
    this.paletteCount = count;
    gl.bindTexture(gl.TEXTURE_2D, this.paletteTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 64, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
  }

  pass(program, target, w, h, setup) {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? target.fbo : null);
    gl.viewport(0, 0, w, h);
    program.use();
    setup(program);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  blurPass(srcTex, target, dirX, dirY, sigma) {
    this.pass(this.programs.blur, target, target.w, target.h, (p) => {
      p.tex('uTex', srcTex, 0).v2('uDir', dirX / target.w, dirY / target.h).f('uSigma', sigma);
    });
  }

  render(frame) {
    const gl = this.gl;
    if (!this.available || gl.isContextLost()) throw new Error('WebGL2 context lost');
    const { video, outW, outH, params } = frame;
    this.ensureSize(outW, outH);
    const W = this.W, H = this.H;
    const T = this.targets;
    const P = this.programs;
    const style = params.style;
    const bright = params.brightness || 0;
    const gamma = params.gamma || 1;

    // Upload the current video frame as the source texture.
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.bindVertexArray(this.vao);
    gl.disable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.SCISSOR_TEST);

    // 1. Scharr gradient pass.
    this.pass(P.grad, T.grad, W, H, (p) => {
      p.tex('uSrc', this.srcTex, 0).v2('uRes', W, H).f('uBrightness', bright).f('uGamma', gamma);
    });

    const edgeAlgo = style === 'blueprint' ? params.bpEdgeAlgo : params.edgeAlgo;
    const xdog = edgeAlgo === 'xdog';
    const thickness = style === 'blueprint' ? (params.bpThickness ?? 1.5) : (params.lineThickness ?? 2);
    const sigma = style === 'blueprint'
      ? Math.min(3.6, Math.max(0.6, 0.5 + thickness * 0.6))
      : Math.min(3.6, Math.max(0.6, 0.5 + thickness * 0.55));

    // 2. XDoG pre-blur passes (separable Gaussian, two scales).
    if (xdog) {
      this.blurPass(this.srcTex, T.style, 1, 0, sigma);
      this.blurPass(T.style.tex, T.auxA, 0, 1, sigma);
      this.blurPass(T.auxA.tex, T.style, 1, 0, sigma);
      this.blurPass(T.style.tex, T.auxB, 0, 1, sigma);
    }

    // 3. Structure tensor pass for the anisotropic Kuwahara filter.
    if (style === 'draw-color') {
      this.pass(P.tensor, T.auxC, W, H, (p) => {
        p.tex('uGrad', T.grad.tex, 0).v2('uRes', W, H);
      });
    }

    // 4. Style pass.
    let detail = '';
    if (style === 'draw-outline') {
      detail = 'Outline Only · ' + (xdog ? 'XDoG' : 'Scharr');
      this.pass(P.outline, T.style, W, H, (p) => {
        p.tex('uSrc', this.srcTex, 0).tex('uGrad', T.grad.tex, 1).tex('uBlurA', T.auxA.tex, 2).tex('uBlurB', T.auxB.tex, 3);
        p.v2('uRes', W, H).f('uEdgeAlgo', xdog ? 1 : 0).f('uSensitivity', params.edgeSensitivity ?? 0.5).f('uThickness', thickness);
        p.f('uBrightness', bright).f('uGamma', gamma).f('uHatch', params.crossHatch ?? 0.25).f('uPaper', params.paperGrain ?? 0.35);
      });
    } else if (style === 'draw-color') {
      detail = 'Full Color · Anisotropic Kuwahara · ' + (xdog ? 'XDoG' : 'Scharr') + ' ink';
      this.pass(P.fullcolor, T.style, W, H, (p) => {
        p.tex('uSrc', this.srcTex, 0).tex('uGrad', T.grad.tex, 1).tex('uBlurA', T.auxA.tex, 2).tex('uBlurB', T.auxB.tex, 3).tex('uTensor', T.auxC.tex, 4);
        p.v2('uRes', W, H).f('uEdgeAlgo', xdog ? 1 : 0).f('uSensitivity', params.edgeSensitivity ?? 0.5).f('uThickness', thickness);
        p.f('uBrightness', bright).f('uGamma', gamma);
        p.f('uRadius', Math.min(5, Math.max(1, params.kuwaharaRadius ?? 3))).f('uQuant', Math.min(32, Math.max(2, params.colorLevels ?? 8)));
        p.f('uSoft', params.softQuant === false ? 0 : 1).f('uSat', params.saturation ?? 0.25);
        p.f('uHatch', params.crossHatch ?? 0.25).f('uPaper', params.paperGrain ?? 0.35);
      });
    } else if (style === 'comic') {
      detail = 'Comic · CMYK Halftone';
      this.pass(P.comic, T.style, W, H, (p) => {
        p.tex('uSrc', this.srcTex, 0).tex('uGrad', T.grad.tex, 1).tex('uBlurA', T.auxA.tex, 2).tex('uBlurB', T.auxB.tex, 3);
        p.v2('uRes', W, H).f('uEdgeAlgo', 0).f('uSensitivity', params.comicInk ?? 0.5).f('uThickness', 2.6);
        p.f('uBrightness', bright).f('uGamma', gamma);
        p.f('uCelLevels', Math.min(8, Math.max(2, params.celLevels ?? 4))).f('uHalftoneScale', Math.min(16, Math.max(2, params.halftoneScale ?? 7)));
        p.f('uHalftoneStrength', params.halftoneStrength ?? 0.85).f('uComicSat', params.comicSaturation ?? 0.35);
      });
    } else if (style === 'thermal') {
      detail = 'Thermal · ' + (params.thermalPalette || 'inferno');
      this.updateThermalTex(params.thermalPalette || 'inferno');
      this.pass(P.thermal, T.style, W, H, (p) => {
        p.tex('uSrc', this.srcTex, 0).tex('uGrad', T.grad.tex, 1).tex('uHeatTex', this.thermalTex, 2).v2('uRes', W, H);
        p.f('uBrightness', bright).f('uGamma', gamma).f('uContours', params.thermalContours ? 1 : 0).f('uContourDensity', params.contourDensity ?? 12);
      });
    } else if (style === 'pixel') {
      const palKey = params.palette || 'pico8';
      this.updatePalette(palKey);
      detail = 'Pixel Art · ' + (PALETTES[palKey] ? PALETTES[palKey].name : palKey);
      this.pass(P.pixel, T.style, W, H, (p) => {
        p.tex('uSrc', this.srcTex, 0).tex('uPaletteTex', this.paletteTex, 1).v2('uRes', W, H);
        p.f('uBrightness', bright).f('uGamma', gamma);
        p.f('uPixelSize', Math.min(32, Math.max(1, params.pixelSize ?? 6))).f('uBayerSize', params.bayerSize ?? 4);
        p.f('uPaletteCount', this.paletteCount).f('uDither', params.pixelDither ?? 0.75);
      });
    } else {
      // blueprint
      const scheme = BLUEPRINT_SCHEMES[params.bpColor] || BLUEPRINT_SCHEMES.cyan;
      detail = 'Vector Edge · ' + (xdog ? 'XDoG' : 'Scharr') + ' + bloom';
      this.pass(P.blueprint, T.style, W, H, (p) => {
        p.tex('uSrc', this.srcTex, 0).tex('uGrad', T.grad.tex, 1).tex('uBlurA', T.auxA.tex, 2).tex('uBlurB', T.auxB.tex, 3);
        p.v2('uRes', W, H).f('uEdgeAlgo', xdog ? 1 : 0).f('uSensitivity', params.bpSensitivity ?? 0.5).f('uThickness', thickness);
        p.f('uBrightness', bright).f('uGamma', gamma);
        p.v3('uLineColor', scheme.line[0], scheme.line[1], scheme.line[2]).v3('uBgColor', scheme.bg[0], scheme.bg[1], scheme.bg[2]);
        p.f('uGridSize', Math.min(200, Math.max(8, params.bpGridSize ?? 48))).f('uGridOpacity', params.bpGridOpacity ?? 0.5);
      });
    }

    // 5. Multi-pass bloom for the blueprint/neon style.
    const bloomStrength = style === 'blueprint' ? Math.min(1, Math.max(0, params.bpBloom ?? 0.6)) : 0;
    const useBloom = bloomStrength > 0.001;
    if (useBloom) {
      const A = T.bloomA, B = T.bloomB, C = T.bloomC, D = T.bloomD;
      this.pass(P.bloomBright, A, A.w, A.h, (p) => { p.tex('uTex', T.style.tex, 0); });
      // Tight halo.
      this.blurPass(A.tex, B, 1, 0, 1.3);
      this.blurPass(B.tex, A, 0, 1, 1.3);
      // Wide halo.
      this.blurPass(A.tex, C, 1, 0, 2.2);
      this.blurPass(C.tex, D, 0, 1, 2.2);
      this.blurPass(D.tex, C, 1, 0, 2.2);
      this.blurPass(C.tex, D, 0, 1, 2.2);
    }

    // 6. Temporal anti-flicker pass (single ping-pong history buffer).
    const strength = Math.min(0.85, Math.max(0, params.temporal || 0));
    const reset = this.needReset || frame.resetTemporal;
    this.needReset = false;
    this.pass(P.temporal, this.histWrite, W, H, (p) => {
      p.tex('uCur', T.style.tex, 0).tex('uHist', this.histRead.tex, 1).tex('uBloom', T.bloomA.tex, 2).tex('uBloomWide', T.bloomD.tex, 3);
      p.f('uStrength', strength).f('uReset', reset ? 1 : 0).f('uUseBloom', useBloom ? 1 : 0)
        .f('uBloomStrength', bloomStrength * 1.5).f('uBloomWideStrength', bloomStrength * 1.9);
    });
    const tmp = this.histRead;
    this.histRead = this.histWrite;
    this.histWrite = tmp;

    // 7. Final copy to the WebGL canvas (with optional invert).
    this.pass(P.final, null, W, H, (p) => {
      p.tex('uTex', this.histRead.tex, 0).f('uInvert', params.invert ? 1 : 0);
    });
    gl.bindVertexArray(null);

    return { backend: 'WebGL2', detail, fallback: null };
  }
}
