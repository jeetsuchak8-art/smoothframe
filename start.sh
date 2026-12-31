#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PORT:-4173}"
if command -v node >/dev/null 2>&1; then
  PORT="$PORT" exec node server.js
elif command -v python3 >/dev/null 2>&1; then
  echo "SmoothFrame running at http://127.0.0.1:${PORT}"
  exec python3 -m http.server "$PORT" --bind 127.0.0.1
else
  echo "Error: install Node.js 18+ or Python 3 to run SmoothFrame locally." >&2
  exit 1
fi
