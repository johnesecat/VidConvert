// thumbnails.js — on-device catalog thumbnail cache and cover-frame capture.
//
// Thumbnails are drawn ONLY from the video the user clicked, using the already
// loaded main <video> element. This module never creates video elements and
// never fetches catalog video files on its own. Covers are stored as compact
// JPEG data URLs in localStorage so later visits show them without any load.

const CACHE_KEY = 'vidconvert.thumbs.v2';
const CACHE_LIMIT = 120;
const THUMB_W = 256;
const THUMB_H = 144;
const CAPTURE_WAIT_MS = 2600;
const MIN_CAPTURE_TIME = 0.08;

export function thumbnailKey(item) {
  return `${item.path}|${item.sizeBytes || 0}`;
}

export class ThumbnailStore {
  constructor({ onChange = null } = {}) {
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    this.cache = this.readCache();
    this.inflight = new Map();
    this.saveTimer = 0;
    this.canvas = document.createElement('canvas');
    this.canvas.width = THUMB_W;
    this.canvas.height = THUMB_H;
    this.ctx = this.canvas.getContext('2d', { alpha: false });
  }

  readCache() {
    try {
      const raw = localStorage.getItem(CACHE_KEY);
      if (!raw) return {};
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
      const out = {};
      for (const [k, v] of Object.entries(data)) {
        if (v && typeof v.src === 'string' && v.src.startsWith('data:image/')) {
          out[k] = { src: v.src, dur: Number.isFinite(v.dur) ? v.dur : 0 };
        }
      }
      return out;
    } catch (err) {
      return {};
    }
  }

  persist() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.saveNow(), 700);
  }

  saveNow() {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = 0; }
    try {
      const keys = Object.keys(this.cache);
      if (keys.length > CACHE_LIMIT) {
        for (const k of keys.slice(0, keys.length - CACHE_LIMIT)) delete this.cache[k];
      }
      localStorage.setItem(CACHE_KEY, JSON.stringify(this.cache));
    } catch (err) {
      // Storage may be full or disabled (private mode). Keep the in-memory cache.
    }
  }

  peek(key) {
    return this.cache[key] || null;
  }

  remember(key, thumb) {
    if (!key || !thumb || !thumb.src) return;
    this.cache[key] = thumb;
    this.persist();
    this.onChange(key, thumb);
  }

  drawCover(video) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh || video.readyState < 2) return '';
    const scale = Math.max(THUMB_W / vw, THUMB_H / vh);
    const sw = Math.min(vw, THUMB_W / scale);
    const sh = Math.min(vh, THUMB_H / scale);
    const sx = (vw - sw) / 2;
    const sy = vh > vw
      ? Math.max(0, Math.min(vh - sh, (vh - sh) * 0.35))
      : (vh - sh) / 2;
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, THUMB_W, THUMB_H);
    try {
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, THUMB_W, THUMB_H);
      const src = this.canvas.toDataURL('image/jpeg', 0.72);
      return src && src.length >= 200 ? src : '';
    } catch (err) {
      return '';
    }
  }

  /**
   * Capture a cover from the main clicked video without seeking it.
   * opts.isValid() lets the caller cancel if the user switches source or exports.
   */
  captureFromVideo(key, video, duration, opts = {}) {
    if (!key || !video) return Promise.resolve(null);
    const cached = this.peek(key);
    if (cached) {
      this.onChange(key, cached);
      return Promise.resolve(cached);
    }
    if (this.inflight.has(key)) return this.inflight.get(key);
    const isValid = typeof opts.isValid === 'function' ? opts.isValid : () => true;
    const minTime = Number.isFinite(opts.minTime) ? opts.minTime : MIN_CAPTURE_TIME;
    const maxWaitMs = Number.isFinite(opts.maxWaitMs) ? opts.maxWaitMs : CAPTURE_WAIT_MS;

    const promise = new Promise((resolve) => {
      let settled = false;
      let timer = 0;
      const started = performance.now();

      const done = (thumb) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (thumb) this.remember(key, thumb);
        resolve(thumb || null);
      };

      const readDuration = () => {
        if (Number.isFinite(duration) && duration > 0) return duration;
        return Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      };

      const tryDraw = () => {
        if (settled) return;
        if (video.seeking || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
        const src = this.drawCover(video);
        if (src) done({ src, dur: readDuration() });
      };

      const tick = () => {
        if (settled) return;
        if (!isValid()) { done(null); return; }
        const elapsed = performance.now() - started;
        if (elapsed >= maxWaitMs) {
          tryDraw();
          if (!settled) done(null);
          return;
        }
        const ready = video.readyState >= 2 && video.videoWidth > 0 && !video.seeking;
        const t = video.currentTime || 0;
        // Wait for a real moving frame when playing, or capture the paused frame.
        const frameReady = ready && (t >= minTime || video.paused || video.ended || elapsed >= 900);
        if (frameReady) tryDraw();
        if (!settled) timer = setTimeout(tick, 90);
      };

      timer = setTimeout(tick, 30);
    });

    this.inflight.set(key, promise);
    const clear = () => { if (this.inflight.get(key) === promise) this.inflight.delete(key); };
    promise.then(clear, clear);
    return promise;
  }
}
