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

const LIVE_TAIL_PAD_MS = 15;
const OFFLINE_MIX_TAIL_PAD_MS = 20;
// MediaRecorder needs a short run-in before audio starts, or it drops the first ~70 ms
// of the audio track while its encoder starts. During this run-in the canvas holds the
// first styled frame, so the recorded video and audio both start at source time 0.
const AUDIO_PREROLL_MS = 120;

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
    this._mixResolve = null;
    this._mixVideo = null;
    this._mixUrl = '';
    this._liveMode = '';
    this._liveDeadline = 0;
    this._liveRenderMs = 0;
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

  getRenderSampleMs() {
    return this._liveRenderMs;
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
    // Wake the active wait loop before cancelling its animation frame.
    if (this._liveResolve) { const r = this._liveResolve; this._liveResolve = null; r(); }
    if (this._mixResolve) { const r = this._mixResolve; this._mixResolve = null; r(); }
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
    try { this.video.pause(); } catch (err) { /* ignore */ }
    if (this.audioEl) { try { this.audioEl.pause(); } catch (err) { /* ignore */ } }
    if (this._mixVideo) { try { this._mixVideo.pause(); } catch (err) { /* ignore */ } }
    try {
      if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    } catch (err) { /* ignore */ }
  }

  _createRecorder(stream, bitrate, candidates) {
    let lastErr = null;
    for (const cand of candidates) {
      if (!cand.supported) continue;
      try {
        const recorder = new MediaRecorder(stream, {
          mimeType: cand.mime,
          videoBitsPerSecond: bitrate,
          audioBitsPerSecond: 128000,
        });
        return { recorder, chosen: cand };
      } catch (err) { lastErr = err; }
    }
    throw lastErr || new Error('No supported MediaRecorder video format was found in this browser.');
  }

  /**
   * Offline exports render every frame with the recorder paused. Playing the original
   * audio through per-frame play()/pause() calls makes the audio choppy, so audio is
   * added in a second real-time pass: play the rendered (muted) video together with
   * the original audio and record both in one continuous pass. The audio track is
   * then identical to the source and stays in sync with the frames.
   */
  async _recordMixPass(opts) {
    const audioEl = this.audioEl;
    const canvas = this.canvas;
    const ctx = canvas.getContext('2d');
    const url = URL.createObjectURL(opts.videoBlob);
    this._mixUrl = url;
    const mixVideo = document.createElement('video');
    this._mixVideo = mixVideo;
    mixVideo.src = url;
    mixVideo.muted = true;
    mixVideo.playsInline = true;
    mixVideo.setAttribute('playsinline', '');
    mixVideo.setAttribute('webkit-playsinline', '');
    mixVideo.setAttribute('aria-hidden', 'true');
    mixVideo.tabIndex = -1;
    mixVideo.preload = 'auto';
    mixVideo.style.cssText = 'position:fixed;left:-10px;top:-10px;width:2px;height:2px;opacity:0.01;pointer-events:none;';
    document.body.appendChild(mixVideo);

    let stream = null;
    let recorder = null;
    let recorderError = null;
    let recorderDone = null;
    let chunks = [];
    let chunkBytes = 0;
    let drawRaf = 0;
    let loopRaf = 0;
    let vfc = 0;

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        let timer = 0;
        const finish = (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          mixVideo.removeEventListener('loadeddata', onReady);
          mixVideo.removeEventListener('canplay', onReady);
          mixVideo.removeEventListener('error', onError);
          if (err) reject(err);
          else resolve();
        };
        const onReady = () => { if (mixVideo.readyState >= 2 && mixVideo.videoWidth > 0) finish(); };
        const onError = () => finish(new Error('Could not load the rendered video for audio mixing.'));
        mixVideo.addEventListener('loadeddata', onReady);
        mixVideo.addEventListener('canplay', onReady);
        mixVideo.addEventListener('error', onError);
        timer = setTimeout(() => finish(new Error('Timed out while preparing the rendered video for audio mixing.')), 10000);
        mixVideo.load();
      });
      if (this.cancelled) throw new ExportCancelledError();

      try { mixVideo.pause(); } catch (err) { /* ignore */ }
      try { audioEl.pause(); audioEl.muted = false; audioEl.volume = 1; } catch (err) { /* ignore */ }
      try { mixVideo.currentTime = 0; audioEl.currentTime = 0; } catch (err) { /* ignore */ }
      await new Promise((resolve) => {
        let settled = false;
        let timer = 0;
        const finish = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const check = () => {
          if (settled) return;
          if (!mixVideo.seeking && !audioEl.seeking && mixVideo.readyState >= 2 && audioEl.readyState >= 1) {
            requestAnimationFrame(() => requestAnimationFrame(finish));
            return;
          }
          setTimeout(check, 25);
        };
        timer = setTimeout(finish, 1500);
        check();
      });
      if (this.cancelled) throw new ExportCancelledError();

      // Seed the output canvas with the first rendered frame before recording.
      try { ctx.drawImage(mixVideo, 0, 0, canvas.width, canvas.height); } catch (err) { /* ignore */ }

      stream = canvas.captureStream(opts.fps);
      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) throw new Error('Canvas capture stream has no video track.');
      const audioTrack = this.audioRouter ? this.audioRouter.audioTrack : null;
      if (!audioTrack) throw new Error('The original audio track is not available.');
      stream.addTrack(audioTrack);

      let chosen = null;
      ({ recorder, chosen } = this._createRecorder(stream, opts.bitrate, opts.candidates));
      this.recorder = recorder;
      recorderDone = new Promise((resolve) => { recorder.onstop = () => resolve(); });
      recorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) {
          chunks.push(e.data);
          chunkBytes += e.data.size;
        }
      };
      recorder.onerror = (e) => {
        recorderError = (e && e.error) || new Error('MediaRecorder failed.');
      };

      const drawFrame = () => {
        try {
          if (mixVideo.readyState >= 2) ctx.drawImage(mixVideo, 0, 0, canvas.width, canvas.height);
        } catch (err) { /* ignore */ }
      };
      const drawLoop = () => {
        if (this.cancelled) return;
        drawFrame();
        if (typeof mixVideo.requestVideoFrameCallback === 'function') {
          vfc = mixVideo.requestVideoFrameCallback(() => { vfc = 0; drawLoop(); });
        } else {
          drawRaf = requestAnimationFrame(drawLoop);
        }
      };

      recorder.start(1000);
      const recStart = performance.now();
      if (typeof videoTrack.requestFrame === 'function') {
        try { videoTrack.requestFrame(); } catch (err) { /* ignore */ }
      }
      // Run the recorder in on the held first frame before the audio starts.
      await sleep(AUDIO_PREROLL_MS);
      if (this.cancelled) throw new ExportCancelledError();

      // Start the rendered video and the original audio together. Both were unlocked
      // by the export tap, so playback is allowed without a new gesture.
      let pv = null;
      let pa = null;
      try { pv = mixVideo.play(); } catch (err) { pv = null; }
      try { pa = audioEl.play(); } catch (err) { pa = null; }
      const started = await Promise.allSettled([pv, pa]);
      if (this.cancelled) throw new ExportCancelledError();
      if (started[1].status === 'rejected') {
        throw new Error('The browser blocked original audio playback for the export. Tap Start Export again.');
      }
      const playStartAt = performance.now();
      drawLoop();

      const tailPadMs = Number.isFinite(opts.tailPadMs) ? Math.max(0, opts.tailPadMs) : OFFLINE_MIX_TAIL_PAD_MS;
      const durationMs = Math.max(50, opts.duration * 1000);
      const targetEnd = playStartAt + durationMs + tailPadMs;

      await new Promise((resolve) => {
        let settled = false;
        let deadlineTimer = 0;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (this._mixResolve === finish) this._mixResolve = null;
          if (deadlineTimer) { clearTimeout(deadlineTimer); deadlineTimer = 0; }
          if (loopRaf) { cancelAnimationFrame(loopRaf); loopRaf = 0; }
          resolve();
        };
        this._mixResolve = finish;
        deadlineTimer = setTimeout(finish, Math.max(0, targetEnd + 80 - performance.now()));
        const tick = () => {
          loopRaf = 0;
          if (settled) return;
          if (this.cancelled) { finish(); return; }
          const now = performance.now();
          const elapsed = Math.max(0, now - playStartAt);
          const audioT = audioEl.currentTime || 0;
          const vidT = mixVideo.currentTime || 0;
          // Keep the rendered video in step with the original audio clock.
          const mixDur = Number.isFinite(mixVideo.duration) ? mixVideo.duration : Infinity;
          if (!mixVideo.ended && !mixVideo.seeking && audioT < mixDur - 0.05 && Math.abs(vidT - audioT) > 0.2) {
            try { mixVideo.currentTime = Math.max(0, audioT); } catch (err) { /* ignore */ }
          }
          const shownT = Math.min(opts.duration, elapsed / 1000);
          opts.report({
            phase: 'mixing',
            mode: 'offline',
            progress: opts.progressBase + opts.progressSpan * Math.min(1, elapsed / durationMs),
            elapsedMs: now - recStart,
            etaMs: Math.max(0, targetEnd - now),
            bytes: chunkBytes,
            frame: Math.round(shownT * opts.fps),
            totalFrames: Math.round(opts.duration * opts.fps),
            currentTime: shownT,
            duration: opts.duration,
          });
          if (now >= targetEnd) { finish(); return; }
          loopRaf = requestAnimationFrame(tick);
        };
        tick();
      });
      if (this.cancelled) throw new ExportCancelledError();
      if (loopRaf) { cancelAnimationFrame(loopRaf); loopRaf = 0; }
      if (drawRaf) { cancelAnimationFrame(drawRaf); drawRaf = 0; }
      if (vfc && typeof mixVideo.cancelVideoFrameCallback === 'function') {
        try { mixVideo.cancelVideoFrameCallback(vfc); } catch (err) { /* ignore */ }
        vfc = 0;
      }
      try { mixVideo.pause(); audioEl.pause(); } catch (err) { /* ignore */ }
      if (recorder.state !== 'inactive') recorder.stop();
      await recorderDone;
      if (recorderError) throw recorderError;
      if (this.cancelled) throw new ExportCancelledError();
      const baseMime = chosen.mime.split(';')[0];
      const blob = new Blob(chunks, { type: baseMime });
      return { blob, chosen };
    } finally {
      if (loopRaf) cancelAnimationFrame(loopRaf);
      if (drawRaf) cancelAnimationFrame(drawRaf);
      if (vfc && typeof mixVideo.cancelVideoFrameCallback === 'function') {
        try { mixVideo.cancelVideoFrameCallback(vfc); } catch (err) { /* ignore */ }
      }
      try { if (recorder && recorder.state !== 'inactive') recorder.stop(); } catch (err) { /* ignore */ }
      try { mixVideo.pause(); } catch (err) { /* ignore */ }
      try { audioEl.pause(); } catch (err) { /* ignore */ }
      try { mixVideo.removeAttribute('src'); mixVideo.load(); } catch (err) { /* ignore */ }
      try { mixVideo.remove(); } catch (err) { /* ignore */ }
      if (this._mixVideo === mixVideo) this._mixVideo = null;
      if (this._mixUrl === url) {
        try { URL.revokeObjectURL(url); } catch (err) { /* ignore */ }
        this._mixUrl = '';
      }
      if (stream) {
        try { stream.getVideoTracks().forEach((t) => t.stop()); } catch (err) { /* ignore */ }
      }
      if (this.recorder === recorder) this.recorder = null;
    }
  }

  /**
   * Start an export.
   * opts: {
   *   mode: 'live' | 'offline', fps, bitrateMbps, includeAudio, duration,
   *   renderFrame: async (t) => void,   // offline only
   *   seekTo: async (t) => void,        // offline only
   *   prepareLive: async () => void,    // live only, before recorder.start
   *   onLiveStart: async () => number,  // live only, returns playback start time
   *   onLiveHoldFrame: () => void,      // live only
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
    let liveStarted = false;

    const stopStream = () => {
      if (stream) {
        try { stream.getVideoTracks().forEach((t) => t.stop()); } catch (err) { /* ignore */ }
        stream = null;
      }
    };

    const cleanup = async () => {
      this._liveResolve = null;
      this._mixResolve = null;
      this._liveMode = '';
      this._liveDeadline = 0;
      this._liveRenderMs = 0;
      if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
      if (this._onVisibility) {
        document.removeEventListener('visibilitychange', this._onVisibility);
        this._onVisibility = null;
      }
      try {
        if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
      } catch (err) { /* ignore */ }
      try { if (this.audioEl) this.audioEl.pause(); } catch (err) { /* ignore */ }
      if (this._mixVideo) {
        try {
          this._mixVideo.pause();
          this._mixVideo.removeAttribute('src');
          this._mixVideo.load();
          this._mixVideo.remove();
        } catch (err) { /* ignore */ }
        this._mixVideo = null;
      }
      if (this._mixUrl) {
        try { URL.revokeObjectURL(this._mixUrl); } catch (err) { /* ignore */ }
        this._mixUrl = '';
      }
      if (liveStarted && typeof opts.onLiveEnd === 'function') {
        try { await opts.onLiveEnd(); } catch (err) { /* ignore */ }
      }
      stopStream();
      await this.releaseWakeLock();
      this.active = false;
      this.recorder = null;
      this.chunks = [];
      this.chunkBytes = 0;
    };

    try {
      await this.acquireWakeLock();
      this._onVisibility = () => {
        if (document.visibilityState === 'visible' && this.active && !this.wakeLock) {
          this.acquireWakeLock();
        }
      };
      document.addEventListener('visibilitychange', this._onVisibility);

      const duration = Math.max(0.05, opts.duration || this.video.duration || 0.05);
      const fps = Math.max(1, opts.fps || 30);
      const bitrate = Math.round(Math.max(1, opts.bitrateMbps) * 1_000_000);
      const report = (info) => {
        if (typeof opts.onProgress === 'function') opts.onProgress(info);
      };
      let finalBlob = null;
      let finalChosen = null;

      if (opts.mode === 'live') {
        stream = this.canvas.captureStream(fps);
        const videoTrack = stream.getVideoTracks()[0];
        if (!videoTrack) throw new Error('Canvas capture stream has no video track.');

        // Live audio comes straight from the playing source video through the shared router.
        if (opts.includeAudio && this.audioRouter) {
          const ctx = await this.audioRouter.resume();
          if (ctx) {
            const audioTrack = this.audioRouter.audioTrack;
            if (audioTrack) stream.addTrack(audioTrack);
          }
        }

        const andChosen = this._createRecorder(stream, bitrate, probe.candidates);
        const recorder = andChosen.recorder;
        const chosen = andChosen.chosen;
        this.recorder = recorder;
        let recorderError = null;
        const recorderDone = new Promise((resolve) => { recorder.onstop = () => resolve(); });
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) {
            this.chunks.push(e.data);
            this.chunkBytes += e.data.size;
          }
        };
        recorder.onerror = (e) => {
          recorderError = (e && e.error) || new Error('MediaRecorder failed.');
        };

        if (typeof opts.prepareLive === 'function') await opts.prepareLive();
        if (this.cancelled) throw new ExportCancelledError();

        // Seed the canvas capture with the styled first frame, then start recording and
        // playback together so the source starts at 0 with its full audio.
        if (typeof opts.onLiveHoldFrame === 'function') {
          try { opts.onLiveHoldFrame(); } catch (err) { /* ignore */ }
        }
        recorder.start(1000);
        const recStart = performance.now();
        if (typeof videoTrack.requestFrame === 'function') {
          try { videoTrack.requestFrame(); } catch (err) { /* ignore */ }
        }
        // Only wait when an audio track is recorded: the recorder spins up while the
        // canvas holds the prepared first frame, so the first audio samples are kept.
        if (opts.includeAudio) {
          await sleep(AUDIO_PREROLL_MS);
          if (this.cancelled) throw new ExportCancelledError();
        }

        const startedAt = await opts.onLiveStart();
        liveStarted = true;
        if (this.cancelled) throw new ExportCancelledError();
        const liveStartAt = Number.isFinite(startedAt) ? startedAt : performance.now();
        this._liveMode = 'live';
        const targetMs = Math.max(50, duration * 1000 + LIVE_TAIL_PAD_MS);
        this._liveDeadline = liveStartAt + targetMs;
        const holdEveryMs = Math.max(10, 1000 / fps);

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
          deadlineTimer = setTimeout(finish, Math.max(0, this._liveDeadline + 80 - performance.now()));
          const tick = () => {
            if (this.cancelled) { finish(); return; }
            const now = performance.now();
            const elapsed = now - recStart;
            const playElapsed = Math.max(0, now - liveStartAt);
            const wallT = playElapsed / 1000;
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
            const shownT = Math.min(duration, wallT);
            report({
              phase: 'recording',
              mode: 'live',
              progress: Math.min(1, wallT / duration),
              elapsedMs: elapsed,
              etaMs: Math.max(0, this._liveDeadline - now),
              bytes: this.chunkBytes,
              frame: Math.round(shownT * fps),
              totalFrames: Math.round(duration * fps),
              currentTime: shownT,
              duration,
            });
            if (now >= this._liveDeadline) { finish(); return; }
            this._raf = requestAnimationFrame(tick);
          };
          tick();
        });
        try { this.video.pause(); } catch (err) { /* ignore */ }
        if (recorder.state !== 'inactive') recorder.stop();
        await recorderDone;
        if (recorderError) throw recorderError;
        if (this.cancelled) throw new ExportCancelledError();
        const baseMime = chosen.mime.split(';')[0];
        finalBlob = new Blob(this.chunks, { type: baseMime });
        finalChosen = chosen;
      } else {
        // Offline frame-step: seek to i / fps, render, then hold each frame for 1/fps while
        // the recorder is running. The recorder is paused while seeking/rendering, so slow
        // styles never stretch the recorded timeline. Audio (when requested) is added in a
        // second continuous real-time pass so it stays identical to the source.
        let wantMix = !!opts.includeAudio;
        if (wantMix) {
          if (this.audioRouter && this.audioEl) {
            const ctx = await this.audioRouter.resume();
            if (ctx) this.audioRouter.connectElement(this.audioEl);
            else wantMix = false;
          } else {
            wantMix = false;
          }
        }
        stream = this.canvas.captureStream(fps);
        const videoTrack = stream.getVideoTracks()[0];
        if (!videoTrack) throw new Error('Canvas capture stream has no video track.');

        const andChosen = this._createRecorder(stream, bitrate, probe.candidates);
        const recorder = andChosen.recorder;
        const chosen = andChosen.chosen;
        this.recorder = recorder;
        let recorderError = null;
        const recorderDone = new Promise((resolve) => { recorder.onstop = () => resolve(); });
        recorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) {
            this.chunks.push(e.data);
            this.chunkBytes += e.data.size;
          }
        };
        recorder.onerror = (e) => {
          recorderError = (e && e.error) || new Error('MediaRecorder failed.');
        };

        const pass1Weight = wantMix ? 0.75 : 1;
        const totalFrames = Math.max(1, Math.floor(duration * fps));
        const frameMs = 1000 / fps;
        const startTime = performance.now();
        if (this.audioEl) { try { this.audioEl.pause(); } catch (err) { /* ignore */ } }
        if (this.audioEl) { try { this.audioEl.currentTime = 0; } catch (err) { /* ignore */ } }

        recorder.start(1000);
        if (recorder.state === 'recording') recorder.pause();
        for (let i = 0; i < totalFrames; i++) {
          if (this.cancelled) break;
          const t = Math.min(duration - 0.001, i / fps);
          await opts.seekTo(t);
          if (this.cancelled) break;
          await opts.renderFrame(t);
          if (this.cancelled) break;
          if (recorder.state === 'paused') recorder.resume();
          await sleep(frameMs);
          if (recorder.state === 'recording') recorder.pause();
          if (this.cancelled) break;
          const elapsed = performance.now() - startTime;
          const doneFrames = i + 1;
          const perFrame = elapsed / doneFrames;
          report({
            phase: 'recording',
            mode: 'offline',
            progress: pass1Weight * (doneFrames / totalFrames),
            elapsedMs: elapsed,
            etaMs: Math.max(0, perFrame * (totalFrames - doneFrames)),
            bytes: this.chunkBytes,
            frame: doneFrames,
            totalFrames,
            currentTime: t,
            duration,
          });
        }
        // Give the recorder a moment to capture the final frame.
        if (!this.cancelled) await sleep(60);
        if (recorder.state !== 'inactive') recorder.stop();
        await recorderDone;
        if (recorderError) throw recorderError;
        if (this.cancelled) throw new ExportCancelledError();
        const baseMime = chosen.mime.split(';')[0];
        const pass1Blob = new Blob(this.chunks, { type: baseMime });
        this.chunks = [];
        this.chunkBytes = 0;
        stopStream();
        this.recorder = null;
        finalBlob = pass1Blob;
        finalChosen = chosen;

        if (wantMix) {
          const mix = await this._recordMixPass({
            videoBlob: pass1Blob,
            duration,
            fps,
            bitrate,
            candidates: probe.candidates,
            report,
            progressBase: pass1Weight,
            progressSpan: 1 - pass1Weight,
            tailPadMs: OFFLINE_MIX_TAIL_PAD_MS,
          });
          if (this.cancelled) throw new ExportCancelledError();
          finalBlob = mix.blob;
          finalChosen = mix.chosen;
        }
      }

      const baseMime = finalChosen.mime.split(';')[0];
      return {
        blob: finalBlob,
        mime: finalChosen.mime,
        baseMime,
        ext: finalChosen.ext,
        size: finalBlob.size,
        mode: opts.mode,
        fps,
        bitrateMbps: opts.bitrateMbps,
        duration,
      };
    } catch (err) {
      if (this.cancelled && !(err instanceof ExportCancelledError)) throw new ExportCancelledError();
      throw err;
    } finally {
      await cleanup();
    }
  }
}
