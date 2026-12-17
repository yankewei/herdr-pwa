#!/bin/sh
# Run the bridge against an isolated scratch state dir for development.
# Usage: scripts/dev.sh   (then run the web dev server with: cd web && npm run dev)
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
STATE_DIR="${HERDR_PWA_STATE:-/var/tmp/herdr-pwa-dev}"
export HERDR_PWA_STATE="$STATE_DIR"

(cd "$ROOT/web" && npm run build)
(cd "$ROOT" && cargo build --locked -p herdr-bridge)

if [ -n "${HERDR_PWA_CONFIG:-}" ]; then
  exec "$ROOT/target/debug/herdr-bridge" --config "$HERDR_PWA_CONFIG" run
else
  exec "$ROOT/target/debug/herdr-bridge" run
fi
