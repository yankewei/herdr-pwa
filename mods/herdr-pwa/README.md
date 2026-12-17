# Herdr PWA mod

This mod is the desktop control panel for Herdr PWA. It calls `~/.local/bin/herdr-bridge` (or the path in `config.js`) through the `exec` API of Herdr:

- It displays bridge status, active URLs, and the connected client count.
- It starts and stops the background bridge with `herdr-bridge service start` and `herdr-bridge service stop`.
- It creates pairing codes and renders Wi-Fi and Cloudflare QR codes and links.
- It lists paired devices and revokes them.

The PWA and WebSocket bridge live in the `herdr-bridge` binary outside this folder. Run `scripts/install.sh` from the repository root to build and install both.

Run `herdr-app check mods/herdr-pwa` to verify that the mod loads.
