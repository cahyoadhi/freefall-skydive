#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
echo "==> Updating Nimbus from GitHub..."
git pull --ff-only origin main
if [ -x ".venv/bin/python" ]; then
  if command -v uv >/dev/null 2>&1; then
    uv pip install --python .venv/bin/python -e .
  else
    .venv/bin/pip install -e .
  fi
fi
(cd desktop && npm install && ([ -d "node_modules/electron/dist" ] || node node_modules/electron/install.js))
echo "==> Nimbus updated! Launch Nimbus from Spotlight or ./start-nimbus.sh"
