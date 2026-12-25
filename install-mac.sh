#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$REPO_DIR"

echo "==> [1/4] Setting up Python virtual environment..."
if command -v uv >/dev/null 2>&1; then
  uv venv .venv
  uv pip install --python .venv/bin/python -e .
else
  python3 -m venv .venv
  .venv/bin/pip install --upgrade pip
  .venv/bin/pip install -e .
fi

echo "==> [2/4] Installing Electron desktop UI..."
(
  cd desktop
  npm install
  if [ ! -d "node_modules/electron/dist" ]; then
    node node_modules/electron/install.js
  fi
)

echo "==> [3/4] Installing macOS app launcher in ~/Applications/Freefall Skydive.app..."
chmod +x "$REPO_DIR/start-skydive.sh" "$REPO_DIR/install-mac-app.sh"
"$REPO_DIR/install-mac-app.sh"

echo "==> [4/4] Checking Codex ChatGPT login..."
if command -v codex >/dev/null 2>&1; then
  codex login status || echo "Tip: run 'codex login' to sign in with your ChatGPT plan (no API key needed)."
else
  echo "Tip: install Codex CLI (npm i -g @openai/codex) and run 'codex login' to use your ChatGPT plan without API keys."
fi

echo ""
echo "Done! Open 'Freefall Skydive' from Spotlight / ~/Applications, or run ./start-skydive.sh"
echo "On macOS, grant Screen Recording, Accessibility, and Microphone permission when prompted."
