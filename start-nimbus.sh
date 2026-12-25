#!/usr/bin/env bash
set -euo pipefail

# Ensure Homebrew, Volta, Cargo, nvm, and user bin paths are available when launched from Finder/Spotlight
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$HOME/.volta/bin:$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"
for nvm_bin in "$HOME"/.nvm/versions/node/*/bin; do
  [ -d "$nvm_bin" ] && export PATH="$nvm_bin:$PATH"
done

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$REPO_DIR"

if [ ! -x ".venv/bin/python" ]; then
  if command -v uv >/dev/null 2>&1; then
    uv venv .venv
    uv pip install --python .venv/bin/python -e .
  else
    python3 -m venv .venv
    .venv/bin/pip install -e .
  fi
fi

ELECTRON_MAC="$REPO_DIR/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
if [ ! -x "$ELECTRON_MAC" ]; then
  (cd desktop && npm install && ([ -x "$ELECTRON_MAC" ] || node node_modules/electron/install.js))
fi

if [ -x "$ELECTRON_MAC" ]; then
  exec "$ELECTRON_MAC" "$REPO_DIR/desktop"
else
  cd "$REPO_DIR/desktop"
  exec npm start
fi
