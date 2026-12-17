# AGENTS.md — VidConvert (High-Detail Client-Side Video Style Converter)

## 1. Mission & Non-Negotiable Constraints
You are building **VidConvert**, a 100% client-side, zero-backend, zero-dependency (vanilla HTML5/CSS3/ES2022 JS + WebGL2/Canvas2D) web application hosted on **GitHub Pages (`main` branch)** that converts videos in real time or offline frame-by-frame into ultra-high-detail stylized art renders.

- **Deployment Target:** GitHub Pages (`main` branch, root directory). All paths MUST be relative (`./...`), never root-relative (`/Video Catalog/...`).
- **Primary Browser Target:** **iOS Mobile Safari** (plus desktop fallback). Touch targets ≥ 44×44px, respect `env(safe-area-inset-*)`, and `<video>` elements MUST include `playsinline`, `webkit-playsinline`, and `crossorigin="anonymous"`.
- **No Video Length Limits:** NEVER decode an entire video into RAM, frame arrays, or giant `Blob` buffers. Use a **streaming frame-by-frame pipeline** (process frame `t`, render to canvas / push to `MediaRecorder`, immediately discard frame data).
- **Zero Stubs / Zero Placeholders:** Every rendering mode must implement real mathematical image processing (WebGL2 GLSL fragment shaders with automatic Canvas2D pixel-buffer fallback). No fake CSS filters masquerading as art converters.

---

## 2. Repository Directory Rules (STRICT)
- **`./Video Catalog/`** — User-facing videos indexed in `./catalog.json`. Always support local file upload (`<input type="file" accept="video/*">`) for any format (`.mp4` preferred; `.webm`, `.mov`, `.mkv`, `.ogg` supported via browser decoder with clear error UI if Safari lacks a codec).
- **`./Sample Video/`** — **AGENT-ONLY SANDBOX.** You (the AI agent) are **STRICTLY FORBIDDEN** from using videos in `./Video Catalog/` for testing, verification, or debugging. Use **ONLY** files inside `./Sample Video/`. Never expose `./Sample Video/` in `./catalog.json` or the UI.

---

## 3. Architecture & Streaming Pipeline (Unlimited Length)
1. **Source Layer (`<video>` element):**
   - Hidden `<video>` element with `playsinline`, `muted` (until user unmutes), and `preload="metadata"`.
   - Use `video.requestVideoFrameCallback()` when available (Safari 15.4+), falling back to `requestAnimationFrame()` gated by `video.currentTime !== lastFrameTime`.
2. **Processing Layer (Dual Backend + Precision Scaling):**
   - **Primary (GPU):** WebGL2 multi-pass pipeline (FBO ping-pong textures) for 30–60fps on iPhone GPUs.
   - **Fallback (CPU / Text-Grid):** Canvas2D `getImageData` / `putImageData` using precomputed `Uint8ClampedArray` lookup tables (LUTs) to eliminate per-pixel GC allocations.
   - **Internal Resolution Multiplier:** User-selectable `0.25x`, `0.5x`, `0.75x`, `1.0x`, `1.5x (Supersampled)` for trading speed vs. razor-sharp detail.
3. **Temporal Anti-Flicker (Frame Coherence):**
   - Maintain a **single** previous-frame luminance/output ping-pong buffer (constant memory, never grows with video length).
   - Provide a **Temporal Stabilization** slider (`0%–85%`): blends current frame edge/luminance values with the previous frame via exponential moving average (`EMA`) *only* where pixel delta is below a motion threshold, eliminating shimmering/flickering in drawn lines, ASCII characters, and dithering on video compression noise.
4. **Export Layer (Streaming, Memory-Safe):**
   - `canvas.captureStream(targetFPS)` + original audio track (routed via a **single** shared `AudioContext` `MediaStreamDestination`) fed into `MediaRecorder`.
   - **Mandatory Codec Probe (`MediaRecorder.isTypeSupported()`):**
     1. `video/mp4;codecs=avc1.42E01E,mp4a.40.2`
     2. `video/mp4`
     3. `video/webm;codecs=vp9,opus`
     4. `video/webm;codecs=vp8,opus`
     5. `video/webm`
   - Provide **Live Stream Export** and **Offline Frame-Step Export** (seeks `1/fps` per frame, waits for `seeked`, renders, captures) so even heavy high-detail modes (Braille 2×4, Kuwahara, DoG) export cleanly without dropped frames.
   - Allow user-selectable **Bitrate Quality**: `Standard (4 Mbps)`, `High (10 Mbps)`, `Ultra (20 Mbps)`, `Lossless-ish (35 Mbps)`.
   - Flush chunks continuously (`mediaRecorder.start(1000)`) and use `navigator.wakeLock.request('screen')` (wrapped in `try/catch`) during export.

---

## 4. Ultra-Detail Rendering Styles & Mathematical Specs

### 1. Extreme-Detail ASCII & Unicode Engine
Do NOT settle for basic 10-character ASCII. Implement **six distinct Unicode encoding engines** with crisp monospace font rendering (`ui-monospace, Menlo, "Cascadia Mono", Consolas, monospace`) and optional `ctx.font` bold/weight toggling:

- **Mode A — Unicode Braille Sub-Pixel (`U+2800`–`U+28FF`, 2×4 Dots Per Cell = 8× Detail):**
  - Sample a `2 × 4` pixel sub-grid inside each character cell.
  - Threshold each sub-pixel (using global threshold, adaptive local mean, or **Floyd-Steinberg / Atkinson error diffusion** for razor-sharp gradients).
  - Map the 8 binary dots to the exact Unicode Braille bitmask:
    `codePoint = 0x2800 | (d0<<0) | (d1<<1) | (d2<<2) | (d3<<6) | (d4<<3) | (d5<<4) | (d6<<5) | (d7<<7)`
    *(where left column top-to-bottom is `d0,d1,d2,d3` and right column is `d4,d5,d6,d7`).*
  - Produces extreme fine detail, hair strands, and crisp silhouettes even on small iPhone screens.
- **Mode B — Quadrant Blocks (`2 × 2` Sub-Pixel):**
  - Uses full 16-state Unicode quadrant block set:
    `" ▘▝▀▖▌▞▛▗▚▐▜▄▙▟█"`
  - Computes dominant foreground & background RGB per cell (k-means or min/max luminance split) so every single cell renders **2 independent colors**.
- **Mode C — True-Color Half-Blocks (`1 × 2` Vertical Sub-Pixel):**
  - Uses `▀` (`U+2580`) and `▄` (`U+2584`) with the **top pixel RGB as text color** and **bottom pixel RGB as cell background fill**, effectively doubling vertical resolution in pure Unicode.
- **Mode D — Sextant / Legacy Computing Blocks (`2 × 3` Sub-Pixel, optional toggle):**
  - Uses Unicode Symbols for Legacy Computing (`U+1FB00`–`U+1FB3B`) when glyph support is detected via canvas width probe, automatically falling back to Quadrant Blocks if the device font lacks glyphs.
- **Mode E — Edge-Directional Structure ASCII (Contour-Aware):**
  - Run a Sobel gradient (`Gx`, `Gy`) per cell. If gradient magnitude exceeds threshold, choose a **directional glyph** matching the edge tangent angle `θ = atan2(Gy, Gx)`:
    - Horizontal (`|θ|` near 0°/180°): `_ - = ═ ─`
    - Vertical (`|θ|` near 90°): `| ¦ ║ │`
    - Diagonal `/`: `/ ╱`
    - Diagonal `\`: `\ ╲`
    - Corners / Junctions: `+ ┼ ╭ ╮ ╰ ╯`
  - Otherwise fall back to luminance ramp characters for interior shading.
- **Mode F — Classic Luminance Ramps (Selectable Sets):**
  - Standard (10): `" .:-=+*#%@"`
  - Extended (70): `" .'`^",:;Il!i><~+_-?][}{1)(|\/tfjrxnuvczXYUJCLQ0OZmwqpdbkhao*#MW&8%B@$"`
  - Dense Shading Blocks: `" ░▒▓█"`
  - Dot / Stipple: `" ·•●◉█"`
  - Geometric Mix: `" ·∙∘○◎●◐◑◒◓◕█"`
  - Custom User Ramp: Editable text input allowing users to paste any Unicode string.

- **Unicode Engine Controls:**
  - Mode selector (Braille / Quadrant / Half-Block / Sextant / Edge-Directional / Luminance Ramp)
  - Cell Width / Density (from giant poster blocks down to micro-detail `4px` cells)
  - Dithering Method (`None`, `4×4 Bayer Ordered`, `Atkinson`, `Floyd-Steinberg`)
  - Color Mode (`Full RGB`, `Dual-Tone FG/BG`, `CRT Green #39FF14`, `Amber #FFB000`, `White on Black`, `Black on White`, `Original Background Tint`)
  - Adaptive Contrast (`CLAHE` / local histogram stretch), Gamma, Brightness, Invert, Glow/Bloom intensity (for CRT look), Optional Scanlines.

---

### 2. Smooth Drawn Art (Multi-Pass Ink / Pencil / Cel / Watercolor)
- **Sub-mode A — Outline Only (Pure Line Art):**
  - Compute luminance (`0.299R + 0.587G + 0.114B`).
  - Support **two selectable edge detectors**:
    1. **Sobel 3×3 / Scharr 3×3** (crisp, clean geometric lines).
    2. **Difference of Gaussians (DoG) / XDoG** (organic, smooth, artistic ink & pencil strokes that suppress noise).
  - Apply anti-aliased `smoothstep` thresholding, configurable stroke width, and optional **paper grain + pencil hatching** (diagonal cross-hatch layers keyed to dark shadow regions).
- **Sub-mode B — Full Color (Smooth Drawing / Anime / Painterly):**
  - **Anisotropic Kuwahara Filter** (true edge-preserving painterly smoothing — flattens textures into smooth brush/marker regions while keeping object edges razor-sharp).
  - Color quantization (`2–32` levels) with optional smooth **soft-step** blending (eliminates ugly banding when desired).
  - Composite the **DoG/Scharr Ink Outline** pass over the smoothed color pass using Multiply blend.
  - **Optional Paper Texture:** Procedural simplex/value noise paper grain composited cleanly in screen/multiply space.
- **Controls:** Mode (`Outline Only` / `Full Color`), Edge Algorithm (`Scharr` / `XDoG`), Line Thickness, Edge Sensitivity, Kuwahara Radius, Color Quantization Levels, Cross-Hatching Intensity, Paper Grain, Color Saturation Boost, Invert.

---

### 3. Additional High-Detail Styles
- **Comic / CMYK Halftone:** Quantized cel-shading + multi-angle halftone dot screening (Cyan 15°, Magenta 75°, Yellow 0°, Black 45°) + bold ink contours + white rim highlights.
- **Thermal / Scientific Heatmap:** Luminance mapped through perceptually uniform LUTs (`Inferno`, `Ironbow`, `Turbo`, `Plasma`, `Night Vision NVG`) with optional hot-edge contour lines.
- **Pixel Art / Retro Dither:** Nearest-neighbor downscale + selectable `2×2`, `4×4`, or `8×8` Bayer ordered dithering + curated palettes (`Game Boy 4-Color`, `CGA`, `PICO-8`, `NES 54`, `Cyberpunk Neon`, `Full Color`).
- **Blueprint / Neon Vector Edge:** Scharr/XDoG edge magnitude rendered as glowing neon/cyan/magenta vector lines with multi-pass bloom over a customizable architectural grid.
- **Split-Screen Wipe & Side-by-Side:** Touch/mouse draggable vertical divider comparing `Original` vs `Styled` output in real time (with option to hide the divider during export).

---

## 5. Quality & Performance Safeguards (Mobile Safari)
- **Zero-Allocation Hot Loop:** Reuse `CanvasRenderingContext2D`, WebGL2 textures, FBOs, and typed arrays (`Uint8ClampedArray` / `Float32Array`) across frames. Never call `new Uint8Array(...)` inside the render loop.
- **Glyph Atlas / Support Probe:** On startup, probe whether the device renders Braille (`\u28FF`), Quadrant (`\u259B`), and Sextant (`\u1FB00`) glyphs with consistent monospace width. Auto-hide or substitute unsupported Unicode sets so users never see ugly missing-glyph boxes (`□`).
- **Live Quality HUD (Collapsible):** Show real-time FPS, internal processing resolution, active backend (`WebGL2` vs `Canvas2D`), and estimated export file size / bitrate.
- **Color Fidelity:** Use sRGB-aware canvas settings and ensure WebGL2 textures clamp to edge (`CLAMP_TO_EDGE`) to prevent border bleed artifacts on edge filters.
- **Dark-Mode Mobile-First UI:** `100dvh` safe viewport, collapsible bottom sheet tabs (**Source**, **Style**, **Detail**, **Export**), `encodeURI()` on all `./catalog.json` paths.

---

## 6. Verification Checklist (Run Before Finishing)
1. Verify all paths work under a nested subpath (simulate `/VidConvert/`).
2. Load a video **ONLY from `./Sample Video/`**. Confirm `loadedmetadata` fires and frames render visibly onto `<canvas>`.
3. Verify **Braille 2×4**, **Quadrant 2×2**, **Half-Block**, **Edge-Directional ASCII**, **Drawn Art (Outline/XDoG)**, and **Drawn Art (Full Color/Kuwahara)** all produce visually distinct, non-blank pixel output.
4. Confirm glyph-support probe runs without crashing and avoids missing-glyph `□` boxes.
5. Confirm `MediaRecorder.isTypeSupported()` selects a valid MIME type and flushes chunks continuously without growing RAM buffers.
6. Confirm temporal anti-flicker slider smoothly reduces frame-to-frame shimmer without smearing fast motion.
7. Do NOT modify or delete files inside `./Video Catalog/` or `./Sample Video/`.