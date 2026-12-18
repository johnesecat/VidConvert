#!/usr/bin/env python3
"""Build catalog.json and static cover images for every catalog video.

Run from anywhere; paths are relative to the repository root. Requires ffmpeg
and ffprobe on PATH. Existing covers are reused when the video name and size
did not change. Pass --force (or set FORCE_THUMBNAILS=1) to rebuild every cover.
"""

import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CATALOG_DIR = "Video Catalog"
THUMB_DIR = "Video Thumbnails"
VIDEO_EXTS = (".mp4", ".webm", ".mov", ".m4v", ".ogv", ".ogg", ".mkv", ".avi")
THUMB_W = 256
THUMB_H = 144
MIN_LUMA = 10.0
MIN_JPEG_BYTES = 200


def find_tool(name):
    env_value = os.environ.get(name.upper())
    path = env_value or shutil.which(name)
    if not path:
        sys.exit(f"error: {name} was not found on PATH. Install ffmpeg before running this script.")
    return path


FFMPEG = None
FFPROBE = None


def thumb_name(fname):
    digest = hashlib.sha256(fname.encode("utf-8")).hexdigest()[:16]
    return f"{digest}.jpg"


def probe_duration(video_path):
    try:
        res = subprocess.run(
            [FFPROBE, "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(video_path)],
            capture_output=True, text=True, timeout=30,
        )
        duration = float(res.stdout.strip())
        if duration > 0 and duration == duration and duration != float("inf"):
            return duration
    except (ValueError, OSError, subprocess.SubprocessError):
        pass
    return 0.0


def mean_luma(jpg_path):
    """Return average luma (0-255) of an image, or -1 when it cannot be read."""
    try:
        res = subprocess.run(
            [FFMPEG, "-hide_banner", "-nostats", "-loglevel", "info", "-i", str(jpg_path),
             "-vf", "signalstats,metadata=print", "-frames:v", "1", "-f", "null", "-"],
            capture_output=True, text=True, timeout=30,
        )
        for line in res.stderr.splitlines():
            if "lavfi.signalstats.YAVG=" in line:
                return float(line.split("=", 1)[1].strip())
    except (ValueError, OSError, subprocess.SubprocessError):
        pass
    return -1.0


def extract_frame(video_path, out_path, seek_seconds):
    res = subprocess.run(
        [FFMPEG, "-hide_banner", "-loglevel", "error", "-y",
         "-ss", f"{seek_seconds:.3f}", "-i", str(video_path),
         "-frames:v", "1",
         "-vf", (f"scale={THUMB_W}:{THUMB_H}:force_original_aspect_ratio=increase:"
                 f"flags=lanczos,crop={THUMB_W}:{THUMB_H}"),
         "-q:v", "5", "-pix_fmt", "yuvj420p", str(out_path)],
        capture_output=True, text=True, timeout=120,
    )
    if res.returncode != 0:
        return False
    try:
        return out_path.exists() and out_path.stat().st_size >= MIN_JPEG_BYTES
    except OSError:
        return False


def make_cover(video_path, out_path):
    duration = probe_duration(video_path)
    if duration > 0.25:
        primary = min(max(duration * 0.12, 0.1), max(0.1, duration - 0.15))
        candidates = [primary, duration * 0.35, duration * 0.5, min(duration * 0.85, max(0.1, duration - 0.05)), 0.0]
    else:
        candidates = [0.0]

    seen = set()
    order = []
    for t in candidates:
        key = round(max(0.0, t), 3)
        if key not in seen:
            seen.add(key)
            order.append(key)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_name(out_path.name + ".tmp.jpg")
    best_luma = -1.0
    best_bytes = None

    for t in order:
        if tmp_path.exists():
            tmp_path.unlink()
        if not extract_frame(video_path, tmp_path, t):
            continue
        luma = mean_luma(tmp_path)
        if luma >= MIN_LUMA:
            os.replace(tmp_path, out_path)
            return True
        if luma > best_luma:
            best_luma = luma
            best_bytes = tmp_path.read_bytes()

    if best_bytes is not None:
        out_path.write_bytes(best_bytes)
        tmp_path.unlink(missing_ok=True)
        return True
    tmp_path.unlink(missing_ok=True)
    return False


def read_existing_catalog():
    path = ROOT / "catalog.json"
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        videos = data.get("videos") if isinstance(data, dict) else None
        if isinstance(videos, list):
            return {v.get("file"): v for v in videos if isinstance(v, dict) and v.get("file")}
    except (OSError, ValueError):
        pass
    return {}


def main():
    global FFMPEG, FFPROBE
    FFMPEG = find_tool("ffmpeg")
    FFPROBE = find_tool("ffprobe")
    force = "--force" in sys.argv[1:] or os.environ.get("FORCE_THUMBNAILS", "").lower() in ("1", "true", "yes")

    catalog_path = ROOT / CATALOG_DIR
    thumb_path = ROOT / THUMB_DIR
    thumb_path.mkdir(parents=True, exist_ok=True)
    old = read_existing_catalog()

    items = []
    keep = set()
    generated = 0
    reused = 0
    failed = []

    if catalog_path.is_dir():
        for fname in sorted(os.listdir(catalog_path)):
            if not fname.lower().endswith(VIDEO_EXTS):
                continue
            full_path = catalog_path / fname
            if not full_path.is_file():
                continue
            size = full_path.stat().st_size
            rel_thumb = f"./{THUMB_DIR}/{thumb_name(fname)}"
            out_path = thumb_path / thumb_name(fname)
            prev = old.get(fname)
            can_reuse = (
                not force
                and isinstance(prev, dict)
                and prev.get("sizeBytes") == size
                and prev.get("thumb") == rel_thumb
                and out_path.is_file()
                and out_path.stat().st_size >= MIN_JPEG_BYTES
            )

            if can_reuse:
                reused += 1
            else:
                if make_cover(full_path, out_path):
                    generated += 1
                else:
                    failed.append(fname)
                    continue

            keep.add(out_path.name)
            items.append({
                "name": os.path.splitext(fname)[0].replace("_", " ").replace("-", " "),
                "file": fname,
                "path": f"./{CATALOG_DIR}/{fname}",
                "thumb": rel_thumb,
                "sizeBytes": size,
                "ext": os.path.splitext(fname)[1].lower().lstrip("."),
            })

    # Remove cover images that no longer belong to a catalog video.
    for stale in thumb_path.iterdir():
        if stale.is_file() and stale.name != ".gitkeep" and stale.name not in keep:
            stale.unlink()

    with open(ROOT / "catalog.json", "w", encoding="utf-8") as f:
        json.dump({"videos": items}, f, indent=2)

    print(f"Indexed {len(items)} video(s); generated {generated} cover(s); reused {reused}.")
    if failed:
        for fname in failed:
            print(f"error: could not extract a cover frame from {fname}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
