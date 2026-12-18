<p align="center">
  <img src="web/public/favicon.svg" alt="Herdr PWA icon" width="112" height="112" />
</p>

<h1 align="center">herdr-pwa</h1>

<p align="center">
  A phone PWA for <a href="https://github.com/herdrdev/herdr-core">herdr-core</a> with a companion
  <a href="https://github.com/herdrdev/herdr-app">Herdr app</a> mod that handles pairing and bridge control.
</p>

<p align="center">
  <a href="#quick-start-one-line">Quick start</a> ·
  <a href="#build-from-source">Build from source</a> ·
  <a href="#self-hosting-the-cloudflare-worker-relay">Self-hosting</a> ·
  <a href="#http-and-websocket-api">API</a>
</p>

```text
Phone PWA (installable, xterm.js, Web Push)
        │ HTTPS / WSS via Cloudflare Worker relay (or Wi-Fi HTTP / named tunnel)
        ▼
herdr-bridge (single Rust binary, embeds PWA + Herdr mod)
        │ herdr-core protocol (Unix socket or named pipe)
        ▼
herdr-core and the Herdr app mod
```

## What it does

- Default configuration binds `0.0.0.0:8787` and detects the current LAN IP at runtime. Create `bridge.toml` only when you want to override a port, bind address, or URL.
- The bridge reads a matching hostname from `~/.cloudflared/config.yml` when you run a Cloudflare named tunnel on the same port.
- The terminal list displays terminals from your local core and connected machines with live OSC 7501 agent status (`working`, `blocked`, `done`, `error`, `idle`).
- Live terminals render in `xterm.js` over the attach stream of `herdr-core` with `CREDIT` flow control, ordered `SIZE_CONTROL`, resize, focus reports, touch scrolling, and 30-second WebSocket keepalive pings.
- Mobile input includes on-screen special keys (Esc, Tab, Ctrl+C, Ctrl+D, arrows, PgUp, PgDn, Enter), a text composer backed by `terminal.send`, interrupt and kill actions, and iOS visual viewport keyboard resizing.
- Finished terminals display their saved screen through `terminal.read`.
- The web app installs over HTTPS with a service worker, standalone display, a white light theme, and safe-area insets.
- Pairing codes stay inactive until requested, work once, expire after 5 minutes, and invalidate after 5 wrong guesses. The bridge stores device tokens in a file-locked `0600` state file, sends them in `HttpOnly` and `SameSite=Strict` cookies, never lists tokens, and disconnects active WebSocket sessions after revocation.
- The Herdr app mod adds `Herdr PWA` to the command palette with bridge status, start and stop controls, Wi-Fi and HTTPS QR switching, link copying, paired device listing, and device revocation.

## Requirements

- `herdr-core` 0.1.23 or newer. Newer cores also support ordered size control.
- Prebuilt releases need no toolchain or tunnel setup.
- Rust stable (edition 2024) and Node.js 20+ with npm only when building from source.

## Quick start (one line)

```sh
curl -fsSL https://herdr-pwa.yankewei.site/install.sh | sh
```

The installer downloads the prebuilt `herdr-bridge` binary for your platform to `~/.local/bin/herdr-bridge` and runs `herdr-bridge setup`, which extracts the embedded Herdr app mod, configures the Cloudflare Worker relay, and registers login auto-start (LaunchAgent on macOS, `systemd --user` on Linux).

Open the Herdr app, run `Herdr PWA` from the command palette (`Cmd+Shift+P` or `Ctrl+Shift+P`), click `Pair a device`, and scan the HTTPS QR code with your phone (or open `https://herdr-pwa.yankewei.site`, add it to your iPhone Home Screen, and enter the 8-character code).

### Build from source

```sh
# 1. Build the PWA and the bridge, then install the binary and mod from this checkout
scripts/install.sh

# 2. Install login auto-start and start the bridge (or run `herdr-bridge service start`)
~/.local/bin/herdr-bridge setup
```

### Self-hosting the Cloudflare Worker relay

Anyone can deploy their own private relay Worker (Cloudflare Workers Static Assets + Durable Objects with WebSocket Hibernation) in one command using the Cloudflare `cf` CLI:

```sh
cd worker && npm install && npm run deploy
```

Then point your local bridge at your Worker URL:

```sh
herdr-bridge setup --relay-url https://<your-worker>.workers.dev
```

Set `relay_url = ""` in `~/.config/herdr-pwa/bridge.toml` if you want to disable the relay completely and use only same-Wi-Fi LAN or your own Cloudflare named tunnel (`~/.cloudflared/config.yml`).

### Remote HTTPS and installable PWA with Cloudflare named tunnel

Create a Cloudflare named tunnel on your own domain to access the bridge outside your Wi-Fi network and install a permanent home screen PWA.

```sh
cloudflared tunnel login
cloudflared tunnel create herdr-pwa
cloudflared tunnel route dns herdr-pwa herdr.example.com
```

Add `~/.cloudflared/config.yml`:

```yaml
tunnel: herdr-pwa
credentials-file: /Users/you/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: herdr.example.com
    service: http://127.0.0.1:8787
  - service: http_status:404
```

Start the tunnel:

```sh
cloudflared tunnel run herdr-pwa
```

`herdr-bridge` reads `https://herdr.example.com` from `~/.cloudflared/config.yml` when the `service` port matches `listen`. You do not need to duplicate that URL in `bridge.toml`.

> The Wi-Fi HTTP URL and the HTTPS URL are separate browser origins. Each origin stores its own cookie and requires its own one-time pairing code. Use the `Wi-Fi QR` and `HTTPS QR` buttons in Herdr PWA to pick the origin you want to pair.

You can also manage pairing from the CLI:

```sh
herdr-bridge status
herdr-bridge code --new --json --qr-dir /tmp/herdr-qr           # prefers Wi-Fi LAN URL
herdr-bridge code --new --public --json --qr-dir /tmp/herdr-qr  # prefers HTTPS URL
herdr-bridge devices
herdr-bridge revoke <id-or-prefix>
```

> The bridge has the same access as a shell under your user account. Pair only devices you trust. Pairing codes stay inactive until you create one, expire after 5 minutes, work once, and invalidate after 5 wrong guesses. Put Cloudflare Access in front of a public hostname if you want an additional login gate. See [Security](#security).

## Install details

`scripts/install.sh` performs four steps:

1. It builds `web/` when `web/dist` is missing or older than the web sources.
2. It compiles `target/release/herdr-bridge`.
3. It installs the binary to `~/.local/bin/herdr-bridge`, or to `XDG_BIN_HOME` when set.
4. It copies `mods/herdr-pwa/` into `~/.config/herdr-app/mods/`, respecting `HERDR_APP_HOME` and `XDG_CONFIG_HOME`, and backs up an unmanaged existing folder first.

To install by hand:

```sh
cd web && npm ci && npm run build
cd .. && cargo build --locked --release
cp target/release/herdr-bridge ~/.local/bin/
cp -R mods/herdr-pwa ~/.config/herdr-app/mods/
```

## Optional configuration

Create `~/.config/herdr-pwa/bridge.toml` only when you want to override a default. See [bridge.example.toml](bridge.example.toml).

| Field | Default | Meaning |
| --- | --- | --- |
| `listen` | `0.0.0.0:8787` | Local HTTP and WebSocket bind address. Change the port here, or set `127.0.0.1:8787` to disable direct LAN access. |
| `relay_url` | hosted relay | Cloudflare Worker relay URL for zero-config HTTPS and Web Push. Set to `""` to disable the relay. |
| `public_url` | auto | External HTTPS URL override. Leave unset to use `relay_url` or `~/.cloudflared/config.yml`. |
| `lan_url` | auto | LAN URL override, such as `http://192.168.1.20:8787`. |
| `core_socket` | auto | Path to the `herdr-core` socket or named pipe. |
| `session` | `default` | `herdr-core` session name (`HC_SESSION`). |

The bridge resolves the core endpoint in order. First it checks `core_socket`, then `HC_SOCKET` when no session is configured, then the socket in the `herdr-core` config file, and finally the default runtime or state socket for the session.

Environment variables:

- `scripts/dev.sh` reads `HERDR_PWA_CONFIG`. The CLI accepts `--config`.
- `HERDR_PWA_STATE` overrides the bridge state directory. The default is `~/.local/state/herdr-pwa` on Unix and `%LOCALAPPDATA%\herdr-pwa` on Windows.
- `HC_SESSION` and `HC_SOCKET` select the `herdr-core` session.

## CLI

```text
herdr-bridge setup [--relay-url URL] [--no-autostart] [--no-mod]
herdr-bridge run [--managed]          run in the foreground
herdr-bridge status                   JSON status (running, managed, connections, lan_url, https_url, relay_connected)
herdr-bridge service start|stop|install|uninstall
herdr-bridge devices                  paired devices (no tokens)
herdr-bridge code [--new] [--existing] [--public] [--json] [--qr-dir DIR]
herdr-bridge revoke <id-or-prefix>
```

Every subcommand accepts `--config <PATH>`.

## HTTP and WebSocket API

Every `/api/*` route except `/api/health` and `/api/pair` requires the `hp_token` cookie or an `Authorization: Bearer <token>` header.

- `GET /api/health` returns `{ok, version, pid, connections}`.
- `POST /api/pair` accepts `{code, name?}`, sets the `HttpOnly` and `SameSite=Strict` cookie, and returns `{device}`. Codes work once, expire after 5 minutes, invalidate after 5 wrong guesses, and are rate-limited.
- `GET /api/me` returns the paired device and bridge info.
- `POST /api/rpc` accepts `{method, params}` and forwards allowed core methods (`terminal.*`, `templates.list`, `machine.list`, `server.status`).
- `GET /api/push/status`, `POST /api/push/subscribe`, `POST /api/push/unsubscribe`, `POST /api/push/prefs`, and `POST /api/push/test` manage per-device Web Push (RFC 8291 `aes128gcm` + RFC 8292 VAPID) subscriptions and event filters (`blocked`, `done`, `error`, `finished`).
- `GET /api/events` opens a text WebSocket that sends `{type:"snapshot", seq, terminals}` followed by core event notifications. Reconnecting clients receive a fresh snapshot, and clients report `{type:"visibility", visible}` so push notifications stay silent while the app is open in the foreground.
- `GET /api/attach?terminal=...&cols=...&rows=...` opens a WebSocket that sends a text `{type:"ready", ...}` frame and then binary `[kind u8][payload]` frames matching `herdr-core` attach frames (`DATA`, `CREDIT`, `CLOSE`, `RESIZE`, `FOCUS`, `FACTS`, `SIZE_CONTROL`) without the channel prefix. The bridge maps those frames onto the framed channel of `herdr-core`.

The bridge opens one core connection per RPC, one plain connection per event subscription, and one framed connection per attach stream.

## Security

- The default listen address is `0.0.0.0:8787` so phones on the same Wi-Fi can connect without extra setup. Set `listen = "127.0.0.1:8787"` in `bridge.toml` if you want traffic to enter only through a local tunnel or reverse proxy.
- Pairing codes are 8 characters, remain inactive until requested, work once, expire after 5 minutes, and invalidate after 5 wrong attempts. `/api/pair` enforces a rate limit of 15 requests per 60 seconds.
- The bridge stores device tokens in a file-locked `0600` state file and sends them in an `HttpOnly` and `SameSite=Strict` cookie. It adds `Secure` when the request arrives over HTTPS through `X-Forwarded-Proto: https` or a matching HTTPS public host.
- Revoking a device rejects new requests right away and closes active WebSocket sessions within 5 seconds.
- Anyone with a paired token can run commands and read files with your user permissions. Pair only devices you trust.
- The bridge and PWA collect no telemetry.

## Development

```sh
# Terminal 1: build the web app and bridge, then run with an isolated state directory
scripts/dev.sh

# Terminal 2: run the Vite dev server (proxies /api to 127.0.0.1:8787)
cd web && npm run dev
```

Run checks before committing:

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cd web && npm run typecheck && npm run build
herdr-app check mods/herdr-pwa
```

Use an isolated `HC_SESSION` and scratch XDG directories for tests and manual runs so you do not affect your live core or agents.

### Layout

```text
crates/herdr-bridge/src/
  main.rs      CLI commands and pairing QR rendering
  config.rs    defaults, LAN IP detection, cloudflared ingress discovery, core socket lookup
  state.rs     file-locked pairing codes, devices, VAPID keys, push subscriptions, and token persistence
  core.rs      plain RPC, event stream, and framed attach client
  push.rs      Web Push (RFC 8291/8292) encryption, VAPID signing, delivery, and core event watcher
  relay.rs     outbound WebSocket tunnel client to the Cloudflare Worker relay
  server.rs    axum HTTP and WebSocket routes, auth, heartbeat, revocation, embedded PWA assets
  service.rs   health checks and background process lifecycle
  setup.rs     embedded Herdr mod installer and macOS launchd / Linux systemd auto-start
web/src/
  App.tsx            pairing flow, terminal list, event store, visibility sync, and notification deep links
  PushPanel.tsx      Web Push toggle, per-event preferences, iOS/HTTPS guidance, and test push
  SpacePaneSheet.tsx Herdr space/pane creation, headless terminal.run, templates, and machine picker
  TerminalView.tsx   xterm.js attach stream, search, observe-only mode, photo/file put, next-blocked switch
  sw.ts              custom Workbox Service Worker with `push` and `notificationclick` handlers
  api.ts / push.ts / types.ts / styles.css
worker/              Cloudflare Worker (Static Assets + BridgeRelay & PairIndex Durable Objects + /install.sh)
mods/herdr-pwa/      Herdr app mod for bridge control, QR switching, and device revocation
```

## Current limitations and roadmap

- Unix (macOS and Linux) is tested. Windows named-pipe and detached service code is experimental.
- Web Push requires an HTTPS origin (and on iOS, installing the PWA via Share → Add to Home Screen). LAN `http://` connections still receive live updates while open.
- The UI does not include a standalone repository file browser/diff viewer or multi-device presence yet.
- Herdr app mods cannot host web views, so the bridge serves the PWA and the mod controls pairing and bridge state from the desktop.

## License

Apache-2.0
