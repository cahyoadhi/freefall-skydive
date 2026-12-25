#!/usr/bin/env bash
set -euo pipefail
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HOME/Applications/Freefall Skydive.app"

mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Freefall Skydive</string>
  <key>CFBundleDisplayName</key><string>Freefall Skydive</string>
  <key>CFBundleIdentifier</key><string>sh.freefall.skydive</string>
  <key>CFBundleVersion</key><string>0.3.1</string>
  <key>CFBundleExecutable</key><string>launcher</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>NSMicrophoneUsageDescription</key><string>Freefall Skydive uses your microphone for live voice control.</string>
  <key>NSScreenCaptureUsageDescription</key><string>Freefall Skydive reads your screen to guide or execute desktop actions.</string>
</dict>
PLIST

cat > "$APP_DIR/Contents/MacOS/launcher" <<EOF
#!/usr/bin/env bash
exec "$REPO_DIR/start-skydive.sh"
EOF
chmod +x "$APP_DIR/Contents/MacOS/launcher"
echo "Installed: $APP_DIR (launch from Spotlight or Applications)"
