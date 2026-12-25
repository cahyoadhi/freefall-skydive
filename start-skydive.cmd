@echo off
setlocal
cd /d "%~dp0"
if not exist ".venv\Scripts\python.exe" (
  echo [Freefall Skydive] Creating Python virtual environment...
  uv venv .venv || python -m venv .venv
  uv pip install --python .venv\Scripts\python.exe -e ".[dev]" || .venv\Scripts\pip.exe install -e ".[dev]"
)
if not exist "desktop\node_modules\electron\dist\electron.exe" (
  echo [Freefall Skydive] Installing Electron dependencies...
  pushd desktop
  call npm install
  if not exist "node_modules\electron\dist\electron.exe" node node_modules\electron\install.js
  popd
)
pushd desktop
call npm start
popd
