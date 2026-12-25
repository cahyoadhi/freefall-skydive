#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -x ".venv/bin/python" ]; then
  echo "[Nimbus] Creating Python virtual environment..."
  if command -v uv >/dev/null 2>&1; then
    uv venv .venv
    uv pip install --python .venv/bin/python -e .
  else
    python3 -m venv .venv
    .venv/bin/pip install -e .
  fi
fi

if [ ! -d "desktop/node_modules/electron/dist" ]; then
  echo "[Nimbus] Installing Electron desktop UI..."
  (cd desktop && npm install && ([ -d "node_modules/electron/dist" ] || node node_modules/electron/install.js))
fi

cd desktop
exec npm start
