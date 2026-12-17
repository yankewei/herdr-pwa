#!/bin/sh
# Build and install herdr-pwa from this checkout (macOS/Linux).
# Usage: scripts/install.sh [--no-build]
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
BIN_DIR="${XDG_BIN_HOME:-$HOME/.local/bin}"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
APP_HOME="${HERDR_APP_HOME:-$CONFIG_HOME/herdr-app}"
BUILD=1
[ "${1:-}" = "--no-build" ] && BUILD=0

if [ "$BUILD" = 1 ]; then
  if [ ! -f "$ROOT/web/dist/index.html" ] || [ -n "$(find "$ROOT/web/src" "$ROOT/web/public" "$ROOT/web/index.html" "$ROOT/web/vite.config.ts" "$ROOT/web/package.json" -newer "$ROOT/web/dist/index.html" -print -quit 2>/dev/null)" ]; then
    echo "Building PWA assets..."
    (cd "$ROOT/web" && if [ -f package-lock.json ]; then npm ci; else npm install; fi && npm run build)
  fi
  echo "Building herdr-bridge..."
  (cd "$ROOT" && cargo build --locked --release -p herdr-bridge)
  SOURCE="$ROOT/target/release/herdr-bridge"
else
  SOURCE="$ROOT/target/release/herdr-bridge"
fi

mkdir -p "$BIN_DIR"
install -m 0755 "$SOURCE" "$BIN_DIR/herdr-bridge"
echo "Installed $BIN_DIR/herdr-bridge"

if [ -d "$APP_HOME/mods" ] || [ -d "$APP_HOME" ]; then
  mkdir -p "$APP_HOME/mods"
  if [ -d "$APP_HOME/mods/herdr-pwa" ] && [ ! -f "$APP_HOME/mods/herdr-pwa/.managed-by-repo" ]; then
    BACKUP="$APP_HOME/mods/herdr-pwa.backup-$(date +%Y%m%d%H%M%S)"
    mv "$APP_HOME/mods/herdr-pwa" "$BACKUP"
    echo "Backed up existing mod to $BACKUP"
  fi
  rm -rf "$APP_HOME/mods/herdr-pwa"
  mkdir -p "$APP_HOME/mods/herdr-pwa"
  cp -R "$ROOT/mods/herdr-pwa/." "$APP_HOME/mods/herdr-pwa/"
  touch "$APP_HOME/mods/herdr-pwa/.managed-by-repo"
  echo "Installed mod in $APP_HOME/mods/herdr-pwa"
else
  echo "Herdr app home not found at $APP_HOME; copy $ROOT/mods/herdr-pwa to your Herdr mods folder."
fi

cat <<EOF

Next steps:
  1. Start from Herdr's Herdr PWA panel (Cmd/Ctrl+Shift+P -> Herdr PWA), or run:
     $BIN_DIR/herdr-bridge service start
  2. Click "Pair a device" and scan the Wi-Fi QR code with your phone.
  3. (Optional) Configure a Cloudflare named tunnel in ~/.cloudflared/config.yml
     for remote HTTPS access, or create ~/.config/herdr-pwa/bridge.toml to change the port.
EOF
