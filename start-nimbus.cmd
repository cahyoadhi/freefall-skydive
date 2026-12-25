@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo [Nimbus] Creating Python virtual environment...
  uv venv .venv || python -m venv .venv
  uv pip install --python .venv\Scripts\python.exe -e . || .venv\Scripts\pip.exe install -e .
)
if not exist "desktop\node_modules\electron\dist\electron.exe" (
  echo [Nimbus] Installing Electron desktop UI...
  pushd desktop
  call npm install
  if not exist "node_modules\electron\dist\electron.exe" node node_modules\electron\install.js
  popd
)
start "" "desktop\node_modules\electron\dist\electron.exe" "%~dp0desktop"
