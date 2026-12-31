# SmoothFrame

Play local videos in smooth **60 fps / 120 fps** right in your browser with zero cloud uploads.

SmoothFrame gives you **two modes** in one lightweight package:

1. **Instant Browser Mode (Real-Time, SVP-style):** Zero installs. Uses custom **WebGL2 hierarchical optical flow shaders** to interpolate videos live on your GPU at 60–120+ fps — supporting **MP4, WebM, MOV, MKV, TS/M2TS** with built-in **Mediabunny + WebCodecs** streaming (reads multi-GB movies lazily without loading them into RAM) and on-demand **AC-3 / E-AC-3 / DTS** WASM audio decoders.
2. **Optional Companion Backend (FFmpeg + Flowframes-style AI):** Zero-pip-dependency Python server (`backend/server.py`) that adds **FFmpeg** remuxing/transcoding (for rare codecs like Xvid/DivX AVI or TrueHD) and offline **RIFE (`rife-ncnn-vulkan`)** AI 60/120 fps export (with FFmpeg `minterpolate` optical-flow fallback).

---

## Quick Start

### Mode 1: Instant Browser Player (macOS / Linux / Windows)

```bash
# macOS / Linux
./start.sh

# Windows
start.bat

# Or with Node.js directly
npm start
```

Open **`http://127.0.0.1:4173`** and drag-and-drop any MP4, WebM, or MOV video (plus optional `.srt` / `.vtt` subtitles) onto the stage.

### Mode 2: Companion Backend (MKV / HEVC / AI RIFE Export)

Check your tools first:

```bash
# macOS / Linux
./backend/setup.sh

# Windows
backend\setup.bat
```

1. **Install FFmpeg** (required for MKV/HEVC conversion and FFmpeg interpolation fallback):
   - **macOS:** `brew install ffmpeg`
   - **Ubuntu/Debian:** `sudo apt install ffmpeg`
   - **Windows:** `winget install Gyan.FFmpeg`
2. **Optional — RIFE AI (`rife-ncnn-vulkan`):**
   - Download from <https://github.com/nihui/rife-ncnn-vulkan/releases> (runs on NVIDIA, AMD, and Intel GPUs via Vulkan — no PyTorch/CUDA setup needed).
   - Extract the archive into `backend/bin/`.
3. **Launch the companion server:**
   ```bash
   python3 backend/server.py
   ```
   Open **`http://127.0.0.1:4173`**. The **Companion Backend** panel in the right inspector automatically connects and enables one-click **Convert to MP4** and **Export 60 fps** (plus **Convert Now** directly inside codec error banners).

---

## Key Features

- **Real-Time WebGL2 Optical Flow Engine** (`src/engine/opticalFlow.js`):
  - 16-bit packed `RGBA8` motion vectors (no float-FBO extensions required)
  - Hierarchical coarse-to-fine symmetric block matching (`Fast`, `Balanced`, `High`)
  - Edge-aware bilateral vector smoothing
  - `16×9` MAD **Scene-Cut Detection** (hard cuts snap cleanly instead of warping)
  - **Frame Deduplication** (ideal for anime animated on 2s/3s)
  - Occlusion-aware **Artifact Masking** to curb halos around fast edges/text
  - Modes: `Off` (native FPS), `Blend`, `Flow`, and `Vectors` (live HSV direction + arrow grid)
- **Built-in Motion Calibration Reel** (`src/engine/demoSource.js`) with two contrasting scenes, automatic hard cuts, and selectable `12 / 15 / 24 / 30` native FPS.
- **Split-Screen Comparison Slider** — drag to compare Original (left) vs Interpolated (right).
- **Subtitles (`.srt` / `.vtt`)** — drag-and-drop alongside your video or load via `CC`.
- **Playlist Queue** — drop multiple videos at once; auto-advances when **Loop** is off.
- **PNG Snapshot Export**, variable playback speed (`0.25×`–`2.0×`), target FPS selector (`60`, `120`, `Display`, `Source`), and live frame-interval sparkline.

---

## Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| `Space` | Play / Pause |
| `←` / `→` | Step back / forward one source frame |
| `S` | Toggle split-screen comparison |
| `V` | Toggle motion vector visualizer |
| `L` | Toggle loop |
| `C` | Load or toggle subtitles (`.srt` / `.vtt`) |
| `Q` | Toggle playlist queue |
| `[` / `]` | Previous / next video in queue |
| `O` | Open video(s) |
| `M` | Mute / unmute |
| `F` | Fullscreen |
| `I` | Toggle inspector panel |

---

## Project Layout

```text
smoothframe/
├── index.html                 # Cinema player UI & inspector layout
├── server.js                  # Zero-dependency static Node HTTP server
├── start.sh / start.bat       # Cross-platform launchers
├── package.json
├── src/
│   ├── main.js                # UI controller, queue, subtitles & backend client
│   ├── styles/index.css       # Matte dark cinema design system
│   └── engine/
│       ├── opticalFlow.js     # WebGL2 multi-pass optical flow shaders
│       ├── demoSource.js      # Built-in 1280x720 motion test reel
│       ├── playerEngine.js    # Video/demo orchestrator & telemetry
│       └── subtitles.js       # Safe SRT/VTT parser & binary-search lookup
└── backend/
    ├── server.py              # Zero-pip-dependency FFmpeg/RIFE companion API
    ├── setup.sh / setup.bat   # Dependency check helpers
    ├── uploads/               # Local temp uploads (gitignored)
    ├── exports/               # Converted & 60fps MP4 outputs (gitignored)
    └── bin/                   # Optional rife-ncnn-vulkan binary (gitignored)
```
