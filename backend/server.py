#!/usr/bin/env python3
"""
SmoothFrame Companion Backend (zero external Python dependencies)

Provides:
- Static file serving for the SmoothFrame web player on http://127.0.0.1:4173
- GET  /api/health              -> Detects ffmpeg, ffprobe, and rife-ncnn-vulkan
- POST /api/upload?name=...     -> Streams local video file to disk for processing
- POST /api/transcode           -> Remux/transcode MKV/AVI/HEVC/AC-3 to H.264/AAC MP4
- POST /api/interpolate         -> Offline 60/120fps AI (RIFE) or FFmpeg minterpolate export
- GET  /api/jobs                -> Lists active & recent jobs
- GET  /api/jobs/<job_id>       -> Live progress & output URL
- GET  /api/exports/<filename>  -> Streams output MP4 with HTTP Range seek support
"""

from __future__ import annotations

import json
import mimetypes
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.parse
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parent
ROOT_DIR = BACKEND_DIR.parent
BIN_DIR = BACKEND_DIR / "bin"
UPLOAD_DIR = BACKEND_DIR / "uploads"
EXPORT_DIR = BACKEND_DIR / "exports"

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "4173"))

UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
EXPORT_DIR.mkdir(parents=True, exist_ok=True)

MIME_MAP = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".srt": "text/plain; charset=utf-8",
    ".vtt": "text/vtt; charset=utf-8",
}

jobs_lock = threading.Lock()
jobs: dict[str, dict[str, Any]] = {}
uploads: dict[str, dict[str, Any]] = {}


def find_binary(name: str) -> str | None:
    """Locate a binary inside backend/bin first, then PATH."""
    candidates = [name]
    if os.name == "nt" and not name.endswith(".exe"):
        candidates.insert(0, f"{name}.exe")

    for cand in candidates:
        local = BIN_DIR / cand
        if local.is_file():
            return str(local)
        found = shutil.which(cand)
        if found:
            return found

    # Also check one subdirectory deep inside backend/bin (standard zip extract layout)
    if BIN_DIR.exists():
        for cand in candidates:
            for match in BIN_DIR.glob(f"*/{cand}"):
                if match.is_file():
                    return str(match)
    return None


def get_capabilities() -> dict[str, Any]:
    ffmpeg_path = find_binary("ffmpeg")
    ffprobe_path = find_binary("ffprobe")
    rife_path = find_binary("rife-ncnn-vulkan")
    return {
        "backend": True,
        "mode": "companion",
        "ffmpeg": bool(ffmpeg_path),
        "ffprobe": bool(ffprobe_path),
        "rife": bool(rife_path),
        "ffmpegPath": ffmpeg_path,
        "rifePath": rife_path,
        "outputDir": str(EXPORT_DIR),
    }


def sanitize_filename(raw: str) -> str:
    base = Path(raw or "video.mp4").name
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", base).strip("._")
    return cleaned or "video.mp4"


def parse_fps(raw: str | None) -> float:
    if not raw or raw == "0/0":
        return 0.0
    if "/" in raw:
        num, den = raw.split("/", 1)
        try:
            d = float(den)
            return float(num) / d if d > 0 else 0.0
        except ValueError:
            return 0.0
    try:
        return float(raw)
    except ValueError:
        return 0.0


def probe_video(path: Path) -> dict[str, Any]:
    ffprobe = find_binary("ffprobe")
    if not ffprobe:
        return {}
    cmd = [
        ffprobe,
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        str(path),
    ]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=20, check=False)
        if res.returncode != 0:
            return {}
        data = json.loads(res.stdout or "{}")
    except (subprocess.SubprocessError, json.JSONDecodeError):
        return {}

    video_stream = None
    audio_stream = None
    for s in data.get("streams", []):
        if s.get("codec_type") == "video" and video_stream is None:
            video_stream = s
        elif s.get("codec_type") == "audio" and audio_stream is None:
            audio_stream = s

    fmt = data.get("format", {})
    duration = 0.0
    try:
        duration = float(fmt.get("duration") or (video_stream or {}).get("duration") or 0.0)
    except ValueError:
        duration = 0.0

    fps = 0.0
    if video_stream:
        fps = parse_fps(video_stream.get("avg_frame_rate")) or parse_fps(
            video_stream.get("r_frame_rate")
        )

    return {
        "duration": duration,
        "width": int((video_stream or {}).get("width") or 0),
        "height": int((video_stream or {}).get("height") or 0),
        "videoCodec": (video_stream or {}).get("codec_name") or "",
        "pixFmt": (video_stream or {}).get("pix_fmt") or "",
        "audioCodec": (audio_stream or {}).get("codec_name") or "",
        "fps": round(fps, 3),
        "hasAudio": audio_stream is not None,
        "container": fmt.get("format_name") or "",
    }


def update_job(job_id: str, **kwargs: Any) -> None:
    with jobs_lock:
        if job_id in jobs:
            jobs[job_id].update(kwargs)
            jobs[job_id]["updatedAt"] = time.time()


def parse_ffmpeg_time_seconds(line: str) -> float | None:
    m = re.search(r"time=(\d+):(\d+):(\d+(?:\.\d+)?)", line)
    if not m:
        return None
    return int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))


def run_ffmpeg_with_progress(
    job_id: str, cmd: list[str], duration: float, stage: str, p_start: float, p_end: float
) -> None:
    update_job(job_id, stage=stage, progress=round(p_start, 1))
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    tail_lines: list[str] = []
    assert proc.stderr is not None
    for line in proc.stderr:
        tail_lines.append(line.strip())
        if len(tail_lines) > 25:
            tail_lines.pop(0)
        if duration > 0:
            sec = parse_ffmpeg_time_seconds(line)
            if sec is not None:
                frac = max(0.0, min(1.0, sec / duration))
                prog = p_start + (p_end - p_start) * frac
                update_job(job_id, progress=round(prog, 1), stage=stage)
    ret = proc.wait()
    if ret != 0:
        snippet = "\n".join(tail_lines[-6:])
        raise RuntimeError(f"FFmpeg failed (exit {ret}): {snippet}")


def run_transcode_job(job_id: str, src_path: Path, orig_name: str, probe: dict[str, Any]) -> None:
    ffmpeg = find_binary("ffmpeg")
    if not ffmpeg:
        update_job(job_id, status="error", error="ffmpeg is not installed or not on PATH.")
        return

    stem = Path(sanitize_filename(orig_name)).stem
    out_name = f"{stem}-web-{job_id[:8]}.mp4"
    out_path = EXPORT_DIR / out_name
    duration = float(probe.get("duration") or 0.0)

    v_codec = (probe.get("videoCodec") or "").lower()
    pix_fmt = (probe.get("pixFmt") or "").lower()
    a_codec = (probe.get("audioCodec") or "").lower()
    can_copy_video = v_codec == "h264" and pix_fmt in ("yuv420p", "yuvj420p", "")
    can_copy_audio = a_codec in ("aac", "mp3", "")

    cmd = [ffmpeg, "-y", "-i", str(src_path), "-map", "0:v:0", "-map", "0:a:0?"]
    if can_copy_video:
        cmd += ["-c:v", "copy"]
        stage = "Remuxing H.264 stream to browser MP4…"
    else:
        cmd += ["-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p"]
        stage = "Transcoding video to H.264 MP4…"

    if can_copy_audio:
        cmd += ["-c:a", "copy"]
    else:
        cmd += ["-c:a", "aac", "-b:a", "192k"]

    cmd += ["-movflags", "+faststart", str(out_path)]

    try:
        update_job(job_id, status="running", stage=stage, progress=2)
        run_ffmpeg_with_progress(job_id, cmd, duration, stage, 2, 99)
        update_job(
            job_id,
            status="done",
            stage="Ready to play",
            progress=100,
            outputName=out_name,
            outputUrl=f"/api/exports/{urllib.parse.quote(out_name)}",
        )
    except Exception as exc:
        if out_path.exists():
            out_path.unlink(missing_ok=True)
        update_job(job_id, status="error", error=str(exc), stage="Failed")


def run_interpolate_job(
    job_id: str,
    src_path: Path,
    orig_name: str,
    probe: dict[str, Any],
    target_fps: float,
    engine_pref: str,
    model_name: str,
) -> None:
    ffmpeg = find_binary("ffmpeg")
    if not ffmpeg:
        update_job(job_id, status="error", error="ffmpeg is not installed or not on PATH.")
        return

    rife = find_binary("rife-ncnn-vulkan")
    use_rife = bool(rife) and engine_pref in ("auto", "rife")

    stem = Path(sanitize_filename(orig_name)).stem
    fps_tag = int(round(target_fps))
    out_name = f"{stem}-{fps_tag}fps-{('rife' if use_rife else 'flow')}-{job_id[:8]}.mp4"
    out_path = EXPORT_DIR / out_name
    duration = float(probe.get("duration") or 0.0)
    src_fps = float(probe.get("fps") or 24.0)

    try:
        update_job(
            job_id,
            status="running",
            engineUsed="rife" if use_rife else "ffmpeg-minterpolate",
            stage="Preparing interpolation…",
            progress=2,
        )

        if use_rife and rife is not None:
            with tempfile.TemporaryDirectory(prefix=f"sf_rife_{job_id[:8]}_") as tmp_str:
                tmp_dir = Path(tmp_str)
                in_dir = tmp_dir / "in"
                out_dir = tmp_dir / "out"
                in_dir.mkdir()
                out_dir.mkdir()

                # 1. Extract source frames
                run_ffmpeg_with_progress(
                    job_id,
                    [ffmpeg, "-y", "-i", str(src_path), "-vsync", "0", str(in_dir / "f_%08d.png")],
                    duration,
                    "Extracting source frames…",
                    3,
                    25,
                )

                in_frames = sorted(in_dir.glob("*.png"))
                if len(in_frames) < 2:
                    raise RuntimeError("Need at least 2 decoded video frames to interpolate.")

                ratio = max(1.0, target_fps / max(1.0, src_fps))
                target_count = max(len(in_frames), int(round(len(in_frames) * ratio)))
                actual_fps = target_fps if target_count > len(in_frames) else src_fps

                update_job(
                    job_id,
                    stage=f"Running RIFE AI ({len(in_frames)} → {target_count} frames)…",
                    progress=28,
                )

                rife_cmd = [
                    rife,
                    "-i",
                    str(in_dir),
                    "-o",
                    str(out_dir),
                    "-n",
                    str(target_count),
                ]
                rife_root = Path(rife).resolve().parent
                model_dir = rife_root / model_name
                if model_dir.is_dir():
                    rife_cmd += ["-m", str(model_dir)]

                proc = subprocess.Popen(
                    rife_cmd,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.PIPE,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                )
                rife_tail: list[str] = []
                assert proc.stderr is not None
                for line in proc.stderr:
                    s = line.strip()
                    if s:
                        rife_tail.append(s)
                        if len(rife_tail) > 20:
                            rife_tail.pop(0)
                    pct = re.search(r"(\d+(?:\.\d+)?)\s*%", s)
                    if pct:
                        p = 28 + max(0.0, min(100.0, float(pct.group(1)))) * 0.54
                        update_job(job_id, progress=round(p, 1))

                ret = proc.wait()
                if ret != 0:
                    raise RuntimeError(f"RIFE failed (exit {ret}): {' | '.join(rife_tail[-5:])}")

                # 3. Re-encode with original audio stream remuxed
                encode_cmd = [
                    ffmpeg,
                    "-y",
                    "-framerate",
                    f"{actual_fps:.6f}",
                    "-i",
                    str(out_dir / "%08d.png"),
                    "-i",
                    str(src_path),
                    "-map",
                    "0:v:0",
                    "-map",
                    "1:a:0?",
                    "-c:v",
                    "libx264",
                    "-preset",
                    "medium",
                    "-crf",
                    "18",
                    "-pix_fmt",
                    "yuv420p",
                    "-c:a",
                    "aac",
                    "-b:a",
                    "192k",
                    "-shortest",
                    "-movflags",
                    "+faststart",
                    str(out_path),
                ]
                run_ffmpeg_with_progress(
                    job_id,
                    encode_cmd,
                    duration,
                    f"Encoding {fps_tag} fps MP4 with audio…",
                    83,
                    99,
                )
        else:
            vf = (
                f"minterpolate=fps={target_fps}:mi_mode=mci:mc_mode=aobmc:"
                f"me_mode=bidir:vsbmc=1:scd=fdiff"
            )
            cmd = [
                ffmpeg,
                "-y",
                "-i",
                str(src_path),
                "-map",
                "0:v:0",
                "-map",
                "0:a:0?",
                "-vf",
                vf,
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-crf",
                "18",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "192k",
                "-movflags",
                "+faststart",
                str(out_path),
            ]
            run_ffmpeg_with_progress(
                job_id,
                cmd,
                duration,
                f"FFmpeg optical-flow interpolating to {fps_tag} fps…",
                4,
                99,
            )

        update_job(
            job_id,
            status="done",
            stage="Ready to play",
            progress=100,
            outputName=out_name,
            outputUrl=f"/api/exports/{urllib.parse.quote(out_name)}",
        )
    except Exception as exc:
        if out_path.exists():
            out_path.unlink(missing_ok=True)
        update_job(job_id, status="error", error=str(exc), stage="Failed")


class SmoothFrameHandler(BaseHTTPRequestHandler):
    server_version = "SmoothFrameCompanion/1.0"

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress noisy polling logs
        if "/api/health" in (args[0] if args else "") or "/api/jobs/" in (args[0] if args else ""):
            return
        super().log_message(format, *args)

    def _send_json(self, code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _serve_file(self, file_path: Path, allow_range: bool = False) -> None:
        if not file_path.is_file():
            self._send_json(404, {"error": "File not found"})
            return

        size = file_path.stat().st_size
        ext = file_path.suffix.lower()
        content_type = MIME_MAP.get(ext) or mimetypes.guess_type(str(file_path))[0] or "application/octet-stream"

        range_header = self.headers.get("Range") if allow_range else None
        start = 0
        end = size - 1
        status = 200

        if range_header and range_header.startswith("bytes="):
            spec = range_header.replace("bytes=", "", 1).split(",")[0].strip()
            if "-" in spec:
                s_str, e_str = spec.split("-", 1)
                try:
                    if s_str:
                        start = int(s_str)
                        end = int(e_str) if e_str else size - 1
                    elif e_str:
                        start = max(0, size - int(e_str))
                        end = size - 1
                    end = min(end, size - 1)
                    if 0 <= start <= end:
                        status = 206
                except ValueError:
                    start, end, status = 0, size - 1, 200

        length = max(0, end - start + 1)
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes" if allow_range else "none")
        self.send_header("Cache-Control", "no-cache, must-revalidate")
        self.send_header("X-Content-Type-Options", "nosniff")
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()

        if self.command == "HEAD":
            return

        try:
            with file_path.open("rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_HEAD(self) -> None:
        self.do_GET()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = urllib.parse.unquote(parsed.path)

        if path == "/api/health":
            self._send_json(200, get_capabilities())
            return

        if path == "/api/jobs":
            with jobs_lock:
                items = sorted(jobs.values(), key=lambda j: j.get("createdAt", 0), reverse=True)[:20]
            self._send_json(200, {"jobs": items})
            return

        if path.startswith("/api/jobs/"):
            job_id = path.split("/api/jobs/", 1)[1].strip("/")
            with jobs_lock:
                job = jobs.get(job_id)
            if not job:
                self._send_json(404, {"error": "Job not found"})
                return
            self._send_json(200, job)
            return

        if path.startswith("/api/exports/"):
            rel = path.split("/api/exports/", 1)[1]
            target = (EXPORT_DIR / Path(rel).name).resolve()
            if not str(target).startswith(str(EXPORT_DIR) + os.sep):
                self._send_json(403, {"error": "Forbidden"})
                return
            self._serve_file(target, allow_range=True)
            return

        # Serve static frontend assets safely from ROOT_DIR
        clean = "/index.html" if path == "/" else path
        candidate = (ROOT_DIR / clean.lstrip("/")).resolve()
        if not str(candidate).startswith(str(ROOT_DIR) + os.sep):
            self._send_json(403, {"error": "Forbidden"})
            return
        if "backend" in candidate.relative_to(ROOT_DIR).parts:
            self._send_json(403, {"error": "Forbidden"})
            return
        self._serve_file(candidate, allow_range=candidate.suffix.lower() in (".mp4", ".webm", ".mov"))

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/upload":
            qs = urllib.parse.parse_qs(parsed.query)
            raw_name = (qs.get("name") or ["video.mp4"])[0]
            safe_name = sanitize_filename(raw_name)
            file_id = uuid.uuid4().hex[:12]
            dst = UPLOAD_DIR / f"{file_id}_{safe_name}"

            length = int(self.headers.get("Content-Length") or "0")
            if length <= 0:
                self._send_json(400, {"error": "Empty upload body"})
                return

            written = 0
            try:
                with dst.open("wb") as out:
                    remaining = length
                    while remaining > 0:
                        chunk = self.rfile.read(min(1024 * 1024, remaining))
                        if not chunk:
                            break
                        out.write(chunk)
                        written += len(chunk)
                        remaining -= len(chunk)
            except Exception as exc:
                dst.unlink(missing_ok=True)
                self._send_json(500, {"error": f"Upload failed: {exc}"})
                return

            probe = probe_video(dst)
            with jobs_lock:
                uploads[file_id] = {
                    "fileId": file_id,
                    "name": raw_name,
                    "path": dst,
                    "size": written,
                    "probe": probe,
                }
            self._send_json(200, {"fileId": file_id, "name": raw_name, "size": written, "probe": probe})
            return

        if path in ("/api/transcode", "/api/interpolate"):
            try:
                body = self._read_json()
            except Exception:
                self._send_json(400, {"error": "Invalid JSON body"})
                return

            file_id = str(body.get("fileId") or "")
            with jobs_lock:
                entry = uploads.get(file_id)
            if not entry:
                self._send_json(404, {"error": "Uploaded file not found. Upload again first."})
                return

            job_id = uuid.uuid4().hex[:12]
            now = time.time()
            job_type = "transcode" if path == "/api/transcode" else "interpolate"
            record = {
                "jobId": job_id,
                "type": job_type,
                "fileName": entry["name"],
                "status": "queued",
                "stage": "Queued",
                "progress": 0,
                "error": None,
                "outputName": None,
                "outputUrl": None,
                "engineUsed": None,
                "createdAt": now,
                "updatedAt": now,
            }
            with jobs_lock:
                jobs[job_id] = record

            if job_type == "transcode":
                worker = threading.Thread(
                    target=run_transcode_job,
                    args=(job_id, entry["path"], entry["name"], entry["probe"]),
                    daemon=True,
                )
            else:
                target_fps = max(24.0, min(144.0, float(body.get("targetFps") or 60.0)))
                engine_pref = str(body.get("engine") or "auto")
                model_name = str(body.get("model") or "rife-v4.6")
                worker = threading.Thread(
                    target=run_interpolate_job,
                    args=(job_id, entry["path"], entry["name"], entry["probe"], target_fps, engine_pref, model_name),
                    daemon=True,
                )
            worker.start()
            self._send_json(202, record)
            return

        self._send_json(404, {"error": "Unknown API endpoint"})


def main() -> None:
    caps = get_capabilities()
    server = ThreadingHTTPServer((HOST, PORT), SmoothFrameHandler)
    print(f"\n  SmoothFrame Companion running at http://{HOST}:{PORT}")
    print(f"  ffmpeg: {'YES' if caps['ffmpeg'] else 'missing'}  |  ffprobe: {'YES' if caps['ffprobe'] else 'missing'}  |  rife-ncnn-vulkan: {'YES' if caps['rife'] else 'not installed (FFmpeg fallback ready)'}")
    print("  All videos stay 100% on your device.\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n  Stopping SmoothFrame Companion.")
        server.server_close()


if __name__ == "__main__":
    main()
