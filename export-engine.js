// export-engine.js — Streaming MediaRecorder export (live + offline frame-step),
// codec probing, shared AudioContext router, wake lock and chunk flushing.
// Frames are never stored in RAM: only compressed MediaRecorder chunks are kept
// until the final Blob is assembled, then the chunk list is released.

export const CODEC_CANDIDATES = [
  { mime: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', ext: 'mp4' },
  { mime: 'video/mp4', ext: 'mp4' },
  { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
  { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
  { mime: 'video/webm', ext: 'webm' },
];

export const BITRATE_OPTIONS = [
  { label: 'Standard (4 Mbps)', mbps: 4 },
  { label: 'High (10 Mbps)', mbps: 10 },
  { label: 'Ultra (20 Mbps)', mbps: 20 },
  { label: 'Lossless-ish (35 Mbps)', mbps: 35 },
];

export class ExportCancelledError extends Error {
  constructor() {
    super('Export cancelled');
    this.name = 'ExportCancelledError';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// Single shared AudioContext router (video element + optional offline audio element)
// ---------------------------------------------------------------------------
export class AudioRouter {
  constructor(video) {
    this.video = video;
    this.ctx = null;
    this.dest = null;
    this.monitorGain = null;
    this.recGain = null;
    this.nodes = new WeakMap();
    this.failed = false;
  }

  ensure() {
    if (this.ctx) return this.ctx;
    if (this.failed) return null;
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { this.failed = true; return null; }
      this.ctx = new AC();
      this.monitorGain = this.ctx.createGain();
      this.recGain = this.ctx.createGain();
      this.dest = this.ctx.createMediaStreamDestination();
      this.monitorGain.connect(this.ctx.destination);
      this.recGain.connect(this.dest);
      this.connectElement(this.video);
      return this.ctx;
    } catch (err) {
      this.failed = true;
      this.ctx = null;
      return null;
    }
  }

  connectElement(el) {
    if (!this.ctx || !el) return null;
    if (this.nodes.has(el)) return this.nodes.get(el);
    try {
      const src = this.ctx.createMediaElementSource(el);
      src.connect(this.monitorGain);
      src.connect(this.recGain);
      this.nodes.set(el, src);
      return src;
    } catch (err) {
      return null;
    }
  }

  async resume() {
    const ctx = this.ensure();
    if (!ctx) return null;
    try {
      if (ctx.state === 'suspended') await ctx.resume();
    } catch (err) { /* ignore */ }
    return ctx;
  }

  get audioTrack() {
    if (!this.dest) return null;
    const tracks = this.dest.stream.getAudioTracks();
    return tracks.length ? tracks[0] : null;
  }

  setMonitor(on) {
    if (this.monitorGain) this.monitorGain.gain.value = on ? 1 : 0;
  }
}

// ---------------------------------------------------------------------------
// Export engine
// ---------------------------------------------------------------------------
export class ExportEngine {
  constructor({ video, canvas, audioRouter, audioEl }) {
    this.video = video;
    this.canvas = canvas;
    this.audioRouter = audioRouter;
    this.audioEl = audioEl;
    this.active = false;
    this.cancelled = false;
    this.recorder = null;
    this.chunks = [];
    this.chunkBytes = 0;
    this.wakeLock = null;
    this._raf = 0;
    this._onVisibility = null;
    this._liveResolve = null;
    this._liveMode = '';
    this._liveDeadline = 0;
    this._liveRenderMs = 0;
    this._liveWarming = false;
  }

  probeCodecs() {
    if (this._probeCache) return this._probeCache;
    const hasMR = typeof MediaRecorder !== 'undefined' && typeof MediaRecorder.isTypeSupported === 'function';
    // Some browsers report isTypeSupported() === true for a MIME string that the
    // MediaRecorder constructor then rejects. Probe real constructability on a tiny stream.
    let testStream = null;
    try {
      const c = document.createElement('canvas');
      c.width = 2; c.height = 2;
      if (typeof c.captureStream === 'function') testStream = c.captureStream(1);
    } catch (err) { testStream = null; }
    const candidates = CODEC_CANDIDATES.map((c) => {
      const reported = hasMR ? !!MediaRecorder.isTypeSupported(c.mime) : false;
      let supported = reported;
      if (supported && testStream) {
        try {
          const r = new MediaRecorder(testStream, { mimeType: c.mime });
          if (r.state !== 'inactive') r.stop();
        } catch (err) { supported = false; }
      }
      return { ...c, supported, reported };
    });
    if (testStream) {
      try { testStream.getTracks().forEach((t) => t.stop()); } catch (err) { /* ignore */ }
    }
    let selected = candidates.find((c) => c.supported) || null;
    if (!selected) {
      // If the constructability probe failed for every candidate (for example because the
      // test stream was rejected), fall back to the first isTypeSupported() candidate and
      // let the real export attempt it.
      const rep = candidates.find((c) => c.reported);
      if (rep) { rep.supported = true; selected = rep; }
    }
    this._probeCache = { candidates, selected, hasMediaRecorder: typeof MediaRecorder !== 'undefined' };
    return this._probeCache;
  }

  canExport() {
    return typeof MediaRecorder !== 'undefined' && typeof this.canvas.captureStream === 'function';
  }

  // During a live export, do not start a render that would block the main thread
  // past the wall-clock stop time (slow styles otherwise stretch the recording).
  canRenderLiveFrame() {
    if (!this.active || this._liveMode !== 'live') return true;
    if (this._liveWarming) return false;
    if (!this._liveDeadline) return true;
    const remaining = this._liveDeadline - performance.now();
    if (remaining <= 0) return false;
    const estimate = this._liveRenderMs;
    if (estimate > 0 && remaining < estimate * 1.02 + 10) return false;
    return true;
  }

  noteRenderSample(ms) {
    if (Number.isFinite(ms) && ms > 0) this._liveRenderMs = ms;
  }

  async acquireWakeLock() {
    try {
      if (navigator.wakeLock && typeof navigator.wakeLock.request === 'function') {
        this.wakeLock = await navigator.wakeLock.request('screen');
        this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
      }
    } catch (err) {
      this.wakeLock = null;
    }
  }

  async releaseWakeLock() {
    try {
      if (this.wakeLock) await this.wakeLock.release();
    } catch (err) { /* ignore */ }
    this.wakeLock = null;
  }

  cancel() {
    if (!this.active) return;
    this.cancelled = true;
    // Wake the live-mode wait loop before cancelling its animation frame.
    if (this._liveResolve) { const r = this._liveResolve; this._liveResolve = null; r(); }
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
    try { this.video.pause(); } catch (err) { /* ignore */ }
    if (this.audioEl) { try { this.audioEl.pause(); } catch (err) { /* ignore */ } }
    try {
      if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    } catch (err) { /* ignore */ }
  }

  /**
   * Start an export.
   * opts: {
   *   mode: 'live' | 'offline', fps, bitrateMbps, includeAudio, duration,
   *   renderFrame: async (t) => void,   // offline only
   *   seekTo: async (t) => void,        // offline only
   *   onLiveStart: async () => void,    // live only
   *   onLiveEnd: async () => void,      // live only
   *   onProgress: (info) => void,
   * }
   */
  async start(opts) {
    if (this.active) throw new Error('An export is already running.');
    if (!this.canExport()) {
      throw new Error('This browser cannot record canvas video (MediaRecorder or canvas.captureStream is missing).');
    }
    const probe = this.probeCodecs();
    if (!probe.selected) {
      throw new Error('No supported MediaRecorder video format was found in this browser.');
    }
    this.active = true;
    this.cancelled = false;
    this.chunks = [];
    this.chunkBytes = 0;
    this.recorder = null;
    let stream = null;
    let audioTrack = null;
    let liveStarted = false;
    let recorderDone = null;
    let recorderError = null;

    const cleanup = async () => {
      this._liveResolve = null;
      this._liveMode = '';
      this._liveDeadline = 0;
      this._liveRenderMs = 0;
      this._liveWarming = false;
      if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
      if (this._onVisibility) {
        document.removeEventListener('visibilitychange', this._onVisibility);
        this._onVisibility = null;
      }
      try { if (this.audioEl) this.audioEl.pause(); } catch (err) { /* ignore */ }
      if (liveStarted && typeof opts.onLiveEnd === 'function') {
        try { await opts.onLiveEnd(); } catch (err) { /* ignore */ }
      }
      if (stream) {
        try { stream.getVideoTracks().forEach((t) => t.stop()); } catch (err) { /* ignore */ }
      }
      await this.releaseWakeLock();
      this.active = false;
      this.recorder = null;
      this.chunks = [];
      this.chunkBytes = 0;
    };

    try {
      stream = this.canvas.captureStream(opts.fps);
      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) throw new Error('Canvas capture stream has no video track.');

      // Audio routing through the single shared AudioContext.
      if (opts.includeAudio && this.audioRouter) {
        const ctx = await this.audioRouter.resume();
        if (ctx) {
          if (opts.mode === 'offline' && this.audioEl) {
            this.audioRouter.connectElement(this.audioEl);
          }
          audioTrack = this.audioRouter.audioTrack;
          if (audioTrack) stream.addTrack(audioTrack);
        }
      }

      const bitrate = Math.round(Math.max(1, opts.bitrateMbps) * 1_000_000);
      // Try every supported candidate in order; fall back if the constructor rejects one.
      let recorder = null;
      let chosen = null;
      let lastErr = null;
      for (const cand of probe.candidates) {
        if (!cand.supported) continue;
        try {
          recorder = new MediaRecorder(stream, {
            mimeType: cand.mime,
            videoBitsPerSecond: bitrate,
            audioBitsPerSecond: 128000,
          });
          chosen = cand;
          break;
        } catch (err) { lastErr = err; }
      }
      if (!recorder || !chosen) {
        throw lastErr || new Error('No supported MediaRecorder video format was found in this browser.');
      }
      this.recorder = recorder;
      recorderDone = new Promise((resolve) => {
        recorder.onstop = () => resolve();
      });
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          this.chunks.push(e.data);
          this.chunkBytes += e.data.size;
        }
      };
      recorder.onerror = (e) => {
        recorderError = (e && e.error) || new Error('MediaRecorder failed.');
      };

      await this.acquireWakeLock();
      this._onVisibility = () => {
        if (document.visibilityState === 'visible' && this.active && !this.wakeLock) {
          this.acquireWakeLock();
        }
      };
      document.addEventListener('visibilitychange', this._onVisibility);

      const startTime = performance.now();
      const duration = Math.max(0.05, opts.duration || this.video.duration || 0.05);
      const fps = Math.max(1, opts.fps || 30);
      const report = (info) => {
        if (typeof opts.onProgress === 'function') opts.onProgress(info);
      };

      // Live export starts from the first frame: seek to 0 while playback stays active
      // (no pause/play cycle, so iOS keeps the gesture-unlocked playback running).
      if (opts.mode === 'live') {
        try { if (this.video.currentTime > 0.02) this.video.currentTime = 0; } catch (err) { /* ignore */ }
      }

      // Flush compressed chunks every 1000 ms.
      recorder.start(1000);
      const recStart = performance.now();
      // Seed the video track with a frame right away so the recorded video timeline
      // starts at 0 even if the first live render blocks the main thread for a while.
      if (opts.mode === 'live' && typeof videoTrack.requestFrame === 'function') {
        try { videoTrack.requestFrame(); } catch (err) { /* ignore */ }
      }

      if (opts.mode === 'live') {
        this._liveMode = 'live';
        // Small tail pad compensates for encoder/muxer priming so the exported
        // file length matches the source duration.
        const tailPadMs = Number.isFinite(opts.liveTailPadMs) ? Math.max(0, opts.liveTailPadMs) : 30;
        const targetMs = Math.max(50, duration * 1000 + tailPadMs);
        this._liveDeadline = recStart + targetMs;
        // Slow styles can block the main thread for a full frame interval. Warm up the
        // canvas capture pipeline with held frames before the first slow render, so the
        // recorder's video track starts at 0 and keeps the full source length.
        if (this._liveRenderMs >= 200) {
          this._liveWarming = true;
          if (typeof opts.onLiveHoldFrame === 'function') {
            try { opts.onLiveHoldFrame(); } catch (err) { /* ignore */ }
          }
          await new Promise((resolve) => {
            let settled = false;
            let timer = 0;
            const finishWarm = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve();
            };
            try { recorder.addEventListener('start', finishWarm, { once: true }); } catch (err) { /* ignore */ }
            timer = setTimeout(finishWarm, 700);
            const warm = () => {
              if (settled) return;
              if (typeof opts.onLiveHoldFrame === 'function') {
                try { opts.onLiveHoldFrame(); } catch (err) { /* ignore */ }
              }
              requestAnimationFrame(warm);
            };
            requestAnimationFrame(warm);
          });
          await new Promise((resolve) => requestAnimationFrame(() => {
            if (typeof opts.onLiveHoldFrame === 'function') {
              try { opts.onLiveHoldFrame(); } catch (err) { /* ignore */ }
            }
            resolve();
          }));
          this._liveWarming = false;
        }
        const holdEveryMs = Math.max(10, 1000 / fps);
        await opts.onLiveStart();
        liveStarted = true;
        await new Promise((resolve) => {
          let settled = false;
          let deadlineTimer = 0;
          let lastHoldAt = -1e9;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (this._liveResolve === finish) this._liveResolve = null;
            if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = 0; }
            resolve();
          };
          this._liveResolve = finish;
          // Wall-clock deadline guarantees the recording stops on time even when
          // slow renders block animation frames or playback stalls.
          deadlineTimer = setTimeout(finish, Math.max(0, targetMs + 80 - (performance.now() - recStart)));
          const tick = () => {
            if (this.cancelled) { finish(); return; }
            const now = performance.now();
            const elapsed = now - recStart;
            const wallT = elapsed / 1000;
            const cur = this.video.currentTime || 0;
            // Slow renders can stall media playback on the main thread. Jump playback
            // forward so source time stays in step with the real-time recording clock.
            if (!this.video.ended && !this.video.seeking && wallT < duration && wallT - cur > 0.25) {
              try { this.video.currentTime = Math.min(Math.max(0, duration - 0.03), wallT); } catch (err) { /* ignore */ }
            }
            // Repaint the output canvas at the capture frame rate so the video track
            // keeps producing frames even while slow styles skip render passes.
            if (typeof opts.onLiveHoldFrame === 'function' && now - lastHoldAt >= holdEveryMs) {
              lastHoldAt = now;
              try { opts.onLiveHoldFrame(); } catch (err) { /* ignore */ }
            }
            const shownT = Math.min(duration, Math.max(0, wallT));
            report({
              phase: 'recording',
              mode: 'live',
              progress: Math.min(1, wallT / duration),
              elapsedMs: elapsed,
              etaMs: Math.max(0, targetMs - elapsed),
              bytes: this.chunkBytes,
              frame: Math.round(shownT * fps),
              totalFrames: Math.round(duration * fps),
              currentTime: shownT,
              duration,
            });
            if (elapsed >= targetMs) { finish(); return; }
            this._raf = requestAnimationFrame(tick);
          };
          tick();
        });
        try { this.video.pause(); } catch (err) { /* ignore */ }
      } else {
        // Offline frame-step: seek to i / fps, render, then hold each frame for exactly 1/fps.
        // The recorder is paused while seeking/rendering, so slow seeks never stretch the
        // output timeline: MediaRecorder excludes paused time from the recorded duration.
        const totalFrames = Math.max(1, Math.floor(duration * fps));
        const frameMs = 1000 / fps;
        if (this.audioEl) { try { this.audioEl.pause(); } catch (err) { /* ignore */ } }
        if (opts.includeAudio && this.audioEl) {
          try { this.audioEl.currentTime = 0; } catch (err) { /* ignore */ }
        }
        if (recorder.state === 'recording') recorder.pause();
        for (let i = 0; i < totalFrames; i++) {
          if (this.cancelled) break;
          const t = Math.min(duration - 0.001, i / fps);
          await opts.seekTo(t);
          if (this.cancelled) break;
          await opts.renderFrame(t);
          if (this.cancelled) break;
          // Audio runs only during the 1/fps recording window, so it stays in lockstep with
          // the frame timeline without seeking the audio element on every frame.
          if (opts.includeAudio && this.audioEl) {
            try {
              const ap = this.audioEl.play();
              if (ap && typeof ap.catch === 'function') ap.catch(() => {});
            } catch (err) { /* ignore */ }
          }
          if (recorder.state === 'paused') recorder.resume();
          await sleep(frameMs);
          if (recorder.state === 'recording') recorder.pause();
          if (opts.includeAudio && this.audioEl) { try { this.audioEl.pause(); } catch (err) { /* ignore */ } }
          if (this.cancelled) break;
          const elapsed = performance.now() - startTime;
          const doneFrames = i + 1;
          const perFrame = elapsed / doneFrames;
          report({
            phase: 'recording',
            mode: 'offline',
            progress: doneFrames / totalFrames,
            elapsedMs: elapsed,
            etaMs: Math.max(0, perFrame * (totalFrames - doneFrames)),
            bytes: this.chunkBytes,
            frame: doneFrames,
            totalFrames,
            currentTime: t,
            duration,
          });
        }
        if (this.audioEl) { try { this.audioEl.pause(); } catch (err) { /* ignore */ } }
        // Give the recorder a moment to capture the final frame.
        if (!this.cancelled) await sleep(60);
      }

      if (recorder.state !== 'inactive') recorder.stop();
      await recorderDone;
      if (recorderError) throw recorderError;
      if (this.cancelled) throw new ExportCancelledError();

      const baseMime = chosen.mime.split(';')[0];
      const blob = new Blob(this.chunks, { type: baseMime });
      const result = {
        blob,
        mime: chosen.mime,
        baseMime,
        ext: chosen.ext,
        size: blob.size,
        mode: opts.mode,
        fps,
        bitrateMbps: opts.bitrateMbps,
        duration,
      };
      return result;
    } catch (err) {
      if (this.cancelled && !(err instanceof ExportCancelledError)) throw new ExportCancelledError();
      throw err;
    } finally {
      await cleanup();
    }
  }
}
