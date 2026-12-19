/**
 * Renders the one-line shell installer served at GET /install.sh.
 * Automatically binds the relay URL to the origin serving the script so both
 * the hosted relay and self-hosted Workers work out of the box.
 */
export function renderInstallScript(origin: string, githubRepo: string): string {
  const safeOrigin = origin.replace(/[^A-Za-z0-9:/._-]/g, "");
  const safeRepo = githubRepo.replace(/[^A-Za-z0-9/._-]/g, "");
  return `#!/bin/sh
# Install herdr-bridge, its companion Herdr app mod, and background auto-start.
# Usage:
#   curl -fsSL ${safeOrigin}/install.sh | sh
#   HERDR_VERSION=v0.1.0 curl -fsSL ${safeOrigin}/install.sh | sh
set -eu

REPO="\${HERDR_REPO:-${safeRepo}}"
RELAY_URL="\${HERDR_RELAY_URL:-${safeOrigin}}"
VERSION="\${HERDR_VERSION:-latest}"
BIN_DIR="\${XDG_BIN_HOME:-\$HOME/.local/bin}"

OS="$(uname -s)"
ARCH="$(uname -m)"

case "$OS" in
  Darwin)
    case "$ARCH" in
      arm64|aarch64) TARGET="aarch64-apple-darwin" ;;
      x86_64)        TARGET="x86_64-apple-darwin" ;;
      *) echo "Unsupported macOS architecture: $ARCH" >&2; exit 1 ;;
    esac
    ;;
  Linux)
    case "$ARCH" in
      x86_64|amd64)  TARGET="x86_64-unknown-linux-musl" ;;
      aarch64|arm64) TARGET="aarch64-unknown-linux-musl" ;;
      *) echo "Unsupported Linux architecture: $ARCH" >&2; exit 1 ;;
    esac
    ;;
  *)
    echo "Unsupported OS: $OS (build from source with cargo install)" >&2
    exit 1
    ;;
esac

ARCHIVE="herdr-bridge-\${TARGET}.tar.gz"
if [ "$VERSION" = "latest" ]; then
  BASE_URL="https://github.com/\${REPO}/releases/latest/download"
else
  BASE_URL="https://github.com/\${REPO}/releases/download/\${VERSION}"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT INT TERM

echo "Downloading herdr-bridge (\${TARGET})..."
if ! curl -fsSL "\${BASE_URL}/\${ARCHIVE}" -o "\${TMP_DIR}/\${ARCHIVE}"; then
  echo "Failed to download \${BASE_URL}/\${ARCHIVE}" >&2
  echo "Check https://github.com/\${REPO}/releases for available releases." >&2
  exit 1
fi

echo "Downloading checksums..."
if ! curl -fsSL "\${BASE_URL}/checksums.txt" -o "\${TMP_DIR}/checksums.txt"; then
  echo "Failed to download \${BASE_URL}/checksums.txt; refusing to install without checksum verification" >&2
  exit 1
fi

EXPECTED="$(awk -v f="$ARCHIVE" '$2 == f { print $1 }' "\${TMP_DIR}/checksums.txt" | head -n 1)"
if [ -z "$EXPECTED" ]; then
  echo "checksums.txt does not contain \${ARCHIVE}; refusing to install" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "\${TMP_DIR}/\${ARCHIVE}" | awk '{ print $1 }')"
elif command -v shasum >/dev/null 2>&1; then
  ACTUAL="$(shasum -a 256 "\${TMP_DIR}/\${ARCHIVE}" | awk '{ print $1 }')"
else
  echo "Neither sha256sum nor shasum is available; cannot verify \${ARCHIVE}" >&2
  exit 1
fi

if [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "Checksum mismatch for \${ARCHIVE} (expected \${EXPECTED}, got \${ACTUAL})" >&2
  exit 1
fi

tar -xzf "\${TMP_DIR}/\${ARCHIVE}" -C "\${TMP_DIR}"
mkdir -p "$BIN_DIR"
install -m 0755 "\${TMP_DIR}/herdr-bridge" "\${BIN_DIR}/herdr-bridge"
echo "Installed \${BIN_DIR}/herdr-bridge"

"\${BIN_DIR}/herdr-bridge" setup --relay-url "$RELAY_URL"

case ":\$PATH:" in
  *":\$BIN_DIR:"*) ;;
  *)
    echo ""
    echo "Note: add \${BIN_DIR} to your PATH to run 'herdr-bridge' directly."
    ;;
esac
`;
}
