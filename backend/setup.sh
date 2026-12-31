#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

echo "SmoothFrame Companion Setup (macOS / Linux)"
echo "-------------------------------------------"

if command -v ffmpeg >/dev/null 2>&1; then
  echo "[OK] ffmpeg found: $(command -v ffmpeg)"
else
  echo "[MISSING] ffmpeg not found."
  echo "  Install with:"
  echo "    macOS:  brew install ffmpeg"
  echo "    Ubuntu: sudo apt install ffmpeg"
  echo "    Arch:   sudo pacman -S ffmpeg"
fi

if command -v rife-ncnn-vulkan >/dev/null 2>&1 || [ -d "./bin" ] && find ./bin -name "rife-ncnn-vulkan" 2>/dev/null | grep -q .; then
  echo "[OK] rife-ncnn-vulkan found."
else
  echo "[OPTIONAL] rife-ncnn-vulkan not found (FFmpeg minterpolate fallback will be used)."
  echo "  For Flowframes-grade AI interpolation (NVIDIA/AMD/Intel via Vulkan):"
  echo "    1. Download the latest release from https://github.com/nihui/rife-ncnn-vulkan/releases"
  echo "    2. Extract the archive into: $(pwd)/bin/"
fi

echo ""
echo "Start the companion backend with:"
echo "  python3 backend/server.py"
