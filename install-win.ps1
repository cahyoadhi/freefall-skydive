$ErrorActionPreference = "Stop"
$RepoDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $RepoDir

Write-Host "==> [1/4] Setting up Python virtual environment..."
if (Get-Command uv -ErrorAction SilentlyContinue) {
  uv venv .venv
  uv pip install --python .venv\Scripts\python.exe -e .
} else {
  python -m venv .venv
  .\.venv\Scripts\pip.exe install -e .
}

Write-Host "==> [2/4] Installing Electron desktop UI..."
Push-Location desktop
npm install
if (-not (Test-Path "node_modules\electron\dist\electron.exe")) {
  node node_modules/electron/install.js
}
Pop-Location

Write-Host "==> [3/4] Creating Desktop & Start Menu shortcuts..."
$WshShell = New-Object -ComObject WScript.Shell
$electron = Join-Path $RepoDir "desktop\node_modules\electron\dist\electron.exe"
$appDir = Join-Path $RepoDir "desktop"
$ico = Join-Path $RepoDir "desktop\nimbus.ico"
foreach ($t in @(
  "$env:USERPROFILE\Desktop\Nimbus.lnk",
  "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Nimbus.lnk"
)) {
  $sc = $WshShell.CreateShortcut($t)
  $sc.TargetPath = $electron
  $sc.Arguments = "`"$appDir`""
  $sc.WorkingDirectory = $appDir
  $sc.IconLocation = "$ico,0"
  $sc.Description = "Nimbus — Real-time voice & screen desktop agent"
  $sc.Save()
}

Write-Host "==> [4/4] Done! Launch 'Nimbus' from Desktop or Start Menu."
