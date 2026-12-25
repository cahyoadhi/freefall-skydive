#!/usr/bin/env bash
set -euo pipefail
REPO_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="$HOME/Applications/Nimbus.app"

rm -rf "$APP_DIR"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources"

# Build a proper macOS .icns icon from desktop/nimbus.png using native sips + iconutil
ICON_SRC="$REPO_DIR/desktop/nimbus.png"
if [ -f "$ICON_SRC" ] && command -v sips >/dev/null 2>&1 && command -v iconutil >/dev/null 2>&1; then
  ICONSET="$(mktemp -d)/AppIcon.iconset"
  mkdir -p "$ICONSET"
  for sz in 16 32 64 128 256; do
    sips -z "$sz" "$sz" "$ICON_SRC" --out "$ICONSET/icon_${sz}x${sz}.png" >/dev/null 2>&1 || true
  done
  for sz in 16 32 128; do
    dbl=$((sz * 2))
    sips -z "$dbl" "$dbl" "$ICON_SRC" --out "$ICONSET/icon_${sz}x${sz}@2x.png" >/dev/null 2>&1 || true
  done
  iconutil -c icns "$ICONSET" -o "$APP_DIR/Contents/Resources/AppIcon.icns" >/dev/null 2>&1 || true
  rm -rf "$(dirname "$ICONSET")"
fi

cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Nimbus</string>
  <key>CFBundleDisplayName</key><string>Nimbus</string>
  <key>CFBundleIdentifier</key><string>app.nimbus.desktop</string>
  <key>CFBundleVersion</key><string>1.0.0</string>
  <key>CFBundleExecutable</key><string>launcher</string>
  <key>CFBundleIconFile</key><string>AppIcon</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>NSMicrophoneUsageDescription</key><string>Nimbus uses your microphone for live voice control.</string>
  <key>NSScreenCaptureUsageDescription</key><string>Nimbus reads your screen to guide or execute desktop actions.</string>
</dict>
PLIST

cat > "$APP_DIR/Contents/MacOS/launcher" <<EOF
#!/usr/bin/env bash
exec "$REPO_DIR/start-nimbus.sh"
EOF
chmod +x "$APP_DIR/Contents/MacOS/launcher"
touch "$APP_DIR"
echo "Installed: $APP_DIR (launch from Spotlight, Dock, or ~/Applications)"
