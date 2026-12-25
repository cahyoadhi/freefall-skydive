$ErrorActionPreference = "Stop"
$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoDir
Write-Host "==> Updating Nimbus from GitHub..."
git pull --ff-only origin main
if (Test-Path ".venv\Scripts\python.exe") {
  if (Get-Command uv -ErrorAction SilentlyContinue) {
    uv pip install --python .venv\Scripts\python.exe -e .
  } else {
    .\.venv\Scripts\pip.exe install -e .
  }
}
Push-Location desktop
npm install
if (-not (Test-Path "node_modules\electron\dist\electron.exe")) {
  node node_modules/electron/install.js
}
Pop-Location
Write-Host "==> Nimbus updated! Launching..."
if (Test-Path "$env:USERPROFILE\Desktop\Nimbus.lnk") {
  explorer.exe "$env:USERPROFILE\Desktop\Nimbus.lnk"
}
