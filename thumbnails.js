// thumbnails.js — lazy, on-device catalog thumbnails with a persistent cache.
// Two small video workers extract one frame per clip, draw a 16:9 cover thumbnail,
// and store a compact JPEG data URL in localStorage. Nothing leaves the device.

const CACHE_KEY = 'vidconvert.thumbs.v2';
const CACHE_LIMIT = 96;
const THUMB_W = 256;
const THUMB_H = 144;
const JOB_TIMEOUT_MS = 14000;

export function thumbnailKey(item) {
  return `${item.path}|${item.sizeBytes || 0}`;
}

export class ThumbnailStore {
  constructor({ poolEl = null, concurrency = 2, onChange = null } = {}) {
    this.poolEl = poolEl;
    this.concurrency = Math.max(1, Math.min(3, concurrency));
    this.onChange = typeof onChange === 'function' ? onChange : () => {};
    this.cache = this.readCache();
    this.queue = [];
    this.pending = new Set();
    this.workers = [];
    this.active = 0;
    this.paused = false;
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

  request(key, url) {
    if (this.cache[key]) {
      this.onChange(key, this.cache[key]);
      return;
    }
    if (this.pending.has(key)) return;
    this.pending.add(key);
    this.queue.push({ key, url });
    this.pump();
  }

  pause() {
    this.paused = true;
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    this.pump();
  }

  pump() {
    if (this.paused) return;
    while (this.active < this.concurrency && this.queue.length) {
      const job = this.queue.shift();
      this.active++;
      const worker = this.acquireWorker();
      this.extract(worker.video, job.url)
        .then((res) => {
          this.releaseWorker(worker);
          this.pending.delete(job.key);
          this.active--;
          if (res) {
            this.cache[job.key] = res;
            this.persist();
          }
          this.onChange(job.key, res || null);
          this.pump();
        })
        .catch(() => {
          this.releaseWorker(worker);
          this.pending.delete(job.key);
          this.active--;
          this.onChange(job.key, null);
          this.pump();
        });
    }
  }

  acquireWorker() {
    let worker = this.workers.find((w) => !w.busy);
    if (!worker) {
      const video = document.createElement('video');
      video.className = 'thumb-video';
      video.muted = true;
      video.defaultMuted = true;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      video.setAttribute('webkit-playsinline', '');
      video.preload = 'metadata';
      video.crossOrigin = 'anonymous';
      video.setAttribute('aria-hidden', 'true');
      video.tabIndex = -1;
      if (this.poolEl) this.poolEl.append(video);
      else document.body.append(video);
      worker = { video, busy: false };
      this.workers.push(worker);
    }
    worker.busy = true;
    return worker;
  }

  releaseWorker(worker) {
    worker.busy = false;
    const v = worker.video;
    try {
      v.pause();
      v.removeAttribute('src');
      v.load();
    } catch (err) { /* ignore */ }
  }

  extract(video, url) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = 0;

      const cleanup = () => {
        if (timer) { clearTimeout(timer); timer = 0; }
        video.removeEventListener('loadedmetadata', onMeta);
        video.removeEventListener('loadeddata', onData);
        video.removeEventListener('seeked', onSeeked);
        video.removeEventListener('error', onError);
      };

      const finish = (err, res) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(res);
      };

      const onError = () => finish(new Error('thumbnail video error'));

      const draw = (duration) => {
        if (settled) return;
        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (!vw || !vh || video.readyState < 2) {
          finish(new Error('thumbnail frame unavailable'));
          return;
        }
        const scale = Math.max(THUMB_W / vw, THUMB_H / vh);
        const sw = Math.min(vw, THUMB_W / scale);
        const sh = Math.min(vh, THUMB_H / scale);
        const sx = (vw - sw) / 2;
        const sy = vh > vw
          ? Math.max(0, Math.min(vh - sh, (vh - sh) * 0.35))
          : (vh - sh) / 2;
        const ctx = this.ctx;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, THUMB_W, THUMB_H);
        try {
          ctx.drawImage(video, sx, sy, sw, sh, 0, 0, THUMB_W, THUMB_H);
        } catch (err) {
          finish(err);
          return;
        }
        let src;
        try {
          src = this.canvas.toDataURL('image/jpeg', 0.72);
        } catch (err) {
          finish(err);
          return;
        }
        if (!src || src.length < 200) {
          finish(new Error('empty thumbnail'));
          return;
        }
        finish(null, {
          src,
          dur: Number.isFinite(duration) && duration > 0 ? duration : 0,
        });
      };

      const drawSoon = (duration) => {
        if (settled) return;
        if (document.hidden) {
          setTimeout(() => draw(duration), 160);
          return;
        }
        requestAnimationFrame(() => requestAnimationFrame(() => draw(duration)));
      };

      const onSeeked = () => {
        if (settled) return;
        const duration = video.duration;
        if (video.readyState >= 2) drawSoon(duration);
        else {
          video.addEventListener('loadeddata', () => drawSoon(duration), { once: true });
        }
      };

      function onMeta() {
        if (settled) return;
        const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
        const target = duration > 0.2
          ? Math.min(1.25, Math.max(0.04, duration * 0.12))
          : 0.02;
        if (video.readyState >= 2 && Math.abs((video.currentTime || 0) - target) < 0.02) {
          onSeeked();
          return;
        }
        video.addEventListener('seeked', onSeeked);
        try {
          video.currentTime = target;
        } catch (err) {
          finish(err);
        }
      }

      function onData() {
        // Some browsers deliver a frame at t=0 without firing seeked for tiny clips.
        if (!settled && video.readyState >= 2 && video.seeking === false) {
          const t = video.currentTime || 0;
          if (t > 0.001 || (Number.isFinite(video.duration) && video.duration <= 0.2)) {
            drawSoon(video.duration);
          }
        }
      }

      timer = setTimeout(() => finish(new Error('thumbnail timeout')), JOB_TIMEOUT_MS);
      video.addEventListener('loadedmetadata', onMeta);
      video.addEventListener('loadeddata', onData);
      video.addEventListener('error', onError);
      try {
        video.src = url;
        video.load();
      } catch (err) {
        finish(err);
      }
    });
  }
}
