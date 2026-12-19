<p align="center">
  <img src="web/public/favicon.svg" alt="Herdr PWA icon" width="112" height="112" />
</p>

<h1 align="center">herdr-pwa</h1>

[English](README.md) | [简体中文](README.zh-CN.md)

A phone PWA for [herdr-core](https://github.com/herdrdev/herdr-core), with a companion [Herdr app](https://github.com/herdrdev/herdr-app) mod for pairing and bridge control.

```text
Phone PWA (installable, xterm.js, Web Push)
        │ HTTPS / WSS via Cloudflare Worker relay (or Wi-Fi HTTP / named tunnel)
        ▼
herdr-bridge (single Rust binary, embeds PWA + Herdr mod)
        │ herdr-core protocol (Unix socket or named pipe)
        ▼
herdr-core and the Herdr app mod
```

## Quick start

Requires `herdr-core` 0.1.23 or newer. No Rust, Node, `cloudflared`, or tunnel setup needed — the bridge connects outbound to the hosted Cloudflare Worker relay.

```sh
curl -fsSL https://herdr-pwa.yankewei.site/install.sh | sh
```

The installer puts `herdr-bridge` in `~/.local/bin/`, installs the Herdr app mod, configures the hosted Cloudflare Worker relay, and enables login auto-start (LaunchAgent on macOS, `systemd --user` on Linux).

Then:

1. Open the Herdr app.
2. Run `Herdr PWA` from the command palette (`Cmd+Shift+P` / `Ctrl+Shift+P`).
3. Click **Pair a device** and scan the HTTPS QR code with your phone.

Or open `https://herdr-pwa.yankewei.site` on your phone, add it to your iPhone Home Screen, and enter the 8-character pairing code.

Once paired you can:

- Switch between local and remote machines and live terminals.
- Type with the mobile key bar or composer; attach with full terminal rendering, resize, flow control, and keepalive.
- Read finished terminal screens and run terminal, template, or machine actions.
- Receive Web Push notifications for `blocked`, `done`, `error`, and `finished` events.
- Switch between Wi-Fi and HTTPS pairing with the **Wi-Fi QR** / **HTTPS QR** buttons.

## Customize

### Build from source

Rust stable (edition 2024) and Node.js 20+ with npm are required.

```sh
# Build the PWA and bridge, then install the binary and mod
scripts/install.sh

# Install auto-start and start the bridge (or run `herdr-bridge service start`)
~/.local/bin/herdr-bridge setup
```

### Configuration

Configuration is optional. The bridge works out of the box on `127.0.0.1:8787` (loopback only), reaches the hosted relay for HTTPS, and reads a matching hostname from `~/.cloudflared/config.yml`. Set `listen = "0.0.0.0:8787"` to accept direct Wi-Fi LAN connections.

Create `~/.config/herdr-pwa/bridge.toml` only to override a default. See [bridge.example.toml](bridge.example.toml).

| Field | Default | Meaning |
| --- | --- | --- |
| `listen` | `127.0.0.1:8787` | Local HTTP/WebSocket bind address. Set `0.0.0.0:8787` to enable direct Wi-Fi LAN access (plain HTTP on your network). |
| `relay_url` | hosted relay | Cloudflare Worker relay for zero-config HTTPS and Web Push. Set to `""` to disable. |
| `public_url` | auto | External HTTPS URL override. Leave unset to use `relay_url` or `~/.cloudflared/config.yml`. |
| `lan_url` | auto | LAN URL override, e.g. `http://192.168.1.20:8787`. |
| `core_socket` | auto | Path to the `herdr-core` socket or named pipe. |
| `session` | `default` | `herdr-core` session name (`HC_SESSION`). |
| `push_subject` | auto | VAPID contact (`mailto:...` or `https://...`). Defaults to `public_url` when HTTPS, otherwise a fallback `mailto:`. |
| `auto_update` | `true` | Let the managed background bridge check GitHub Releases every 12 hours, verify the checksum, replace its binary atomically, and re-exec itself. |
| `device_ttl_days` | unset | Lifetime of newly paired device tokens in days. `0` or unset means tokens never expire; set it to force periodic re-pairing. |

The bridge finds the core endpoint in this order: `core_socket`, then `HC_SOCKET` when no session is set, then the socket in the `herdr-core` config file, then the default runtime/state socket for the session.

Environment variables:

- `HERDR_PWA_CONFIG` — config path read by `scripts/dev.sh`; the CLI also accepts `--config`.
- `HERDR_PWA_STATE` — state directory, default `~/.local/state/herdr-pwa` on Unix and `%LOCALAPPDATA%\herdr-pwa` on Windows.
- `HC_SESSION` / `HC_SOCKET` — select the `herdr-core` session.
- `HERDR_PWA_AUTO_UPDATE` — set to `0` / `false` to disable automatic bridge updates for CLI and foreground runs. Managed LaunchAgent/systemd services do not inherit shell environment variables; use `auto_update = false` in `bridge.toml` for those.
- `HERDR_REPO` — GitHub `owner/name` repository used by `herdr-bridge update` and auto-updates (defaults to `yankewei/herdr-pwa`). For a managed service, set it in the service unit/plist environment.

### Self-host the Cloudflare Worker relay

Deploy your own private relay (Static Assets + Durable Objects with WebSocket Hibernation) with the Cloudflare `cf` CLI:

```sh
cd worker && npm install && npm run deploy
```

Pushing a `v*` tag also deploys the Worker automatically from the `release` workflow. Add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to the repository secrets (the token needs Workers Scripts: Edit permission).

Point the bridge at it:

```sh
herdr-bridge setup --relay-url https://<your-worker>.workers.dev
```

### Use a Cloudflare named tunnel (optional)

`cloudflared` is not required. Use it only if you prefer your own domain and tunnel instead of the Worker relay:

Create a tunnel on your own domain for HTTPS access outside Wi-Fi:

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

Start it with `cloudflared tunnel run herdr-pwa`. The bridge picks up `https://herdr.example.com` automatically when the `service` port matches `listen`.

> The Wi-Fi HTTP URL and the HTTPS URL are separate browser origins. Each stores its own cookie and needs its own one-time pairing code.

### CLI

```text
herdr-bridge setup [--relay-url URL] [--no-autostart] [--no-mod]
herdr-bridge run [--managed]          run in the foreground
herdr-bridge status                   JSON status (running, managed, connections, lan_url, https_url, relay_connected)
herdr-bridge service start|stop|install|uninstall
herdr-bridge devices                  paired devices (no tokens)
herdr-bridge code [--new] [--existing] [--public] [--json] [--qr-dir DIR]
herdr-bridge revoke <id-or-prefix> | --all
herdr-bridge rotate-secret               rotate the relay secret and reconnect
herdr-bridge update [--check] [--version VERSION] [--force] [--no-restart]
```

Every subcommand accepts `--config <PATH>`. Examples:

```sh
herdr-bridge status
herdr-bridge code --new --json --qr-dir /tmp/herdr-qr           # prefers Wi-Fi LAN URL
herdr-bridge code --new --public --json --qr-dir /tmp/herdr-qr  # prefers HTTPS URL
herdr-bridge devices
herdr-bridge revoke <id-or-prefix>
herdr-bridge revoke --all              # unpair every device
herdr-bridge rotate-secret             # rotate relay secret; relay-paired devices must pair again
herdr-bridge update                    # download, verify, replace, and restart the managed service
herdr-bridge update --check            # only check whether a newer release exists
```

Automatic updates are on by default for the managed background service: every 12 hours it checks the latest GitHub Release, verifies `checksums.txt`, replaces the executable atomically, and re-execs itself. Set `auto_update = false` in `bridge.toml` or `HERDR_PWA_AUTO_UPDATE=0` to disable.

### How it works

- **Terminals** — list includes local and connected machines with live OSC 7501 agent status (`working`, `blocked`, `done`, `error`, `idle`). Live terminals use `xterm.js` over the `herdr-core` attach stream with `CREDIT` flow control, ordered `SIZE_CONTROL`, resize, focus reports, touch scrolling, and 30-second keepalive pings. Finished terminals show their saved screen via `terminal.read`.
- **Mobile input** — special keys (Esc, Tab, Ctrl+C, Ctrl+D, arrows, PgUp, PgDn, Enter), a composer backed by `terminal.send`, interrupt/kill actions, and iOS visual viewport keyboard resizing.
- **Herdr app mod** — adds `Herdr PWA` to the command palette with bridge status, start/stop, Wi-Fi and HTTPS QR switching, link copy, paired device list, and revocation.
- **PWA** — installs over HTTPS with a service worker, standalone display, white light theme, and safe-area insets.
- **Routes** — real page URLs (`/`, `/pair`, `/push`, `/terminal/<pane-id>`) support bookmarking, sharing, and reload restore. Headless terminals without a Herdr pane fall back to their terminal address in the URL.

## Reference

### HTTP and WebSocket API

Every `/api/*` route except `/api/health` and `/api/pair` requires the `hp_token` cookie or an `Authorization: Bearer <token>` header.

- `GET /api/health` — `{ok, version, pid, connections}`.
- `POST /api/pair` — accepts `{code, name?}`, sets the `HttpOnly` / `SameSite=Strict` cookie, returns `{device}`. Codes work once, expire after 5 minutes, invalidate after 5 wrong guesses, and are rate-limited.
- `GET /api/me` — paired device and bridge info.
- `POST /api/rpc` — accepts `{method, params}` and forwards allowed core methods (`terminal.*`, `templates.list`, `machine.list`, `server.status`).
- `GET /api/push/status`, `POST /api/push/subscribe|unsubscribe|prefs|test` — per-device Web Push (RFC 8291 `aes128gcm` + RFC 8292 VAPID) subscriptions and event filters. `include_body` is off by default for new devices so notification bodies do not carry terminal screen text.
- `GET /api/events` — text WebSocket sending `{type:"snapshot", seq, terminals}` then core event notifications. Clients report `{type:"visibility", visible}` so push stays silent in the foreground.
- `GET /api/attach?terminal=...&cols=...&rows=...` — WebSocket sending a text `{type:"ready", ...}` frame then binary `[kind u8][payload]` frames matching `herdr-core` attach frames (`DATA`, `CREDIT`, `CLOSE`, `RESIZE`, `FOCUS`, `FACTS`, `SIZE_CONTROL`).

The bridge opens one core connection per RPC, one plain connection per event subscription, and one framed connection per attach stream.

### Security

- Default listen address is `127.0.0.1:8787` (loopback only); remote access goes through the HTTPS relay or a tunnel. Set `listen = "0.0.0.0:8787"` only if you want plain HTTP access from devices on your Wi-Fi network, since traffic (including the `hp_token` cookie and terminal contents) is unencrypted there.
- Pairing codes are 8 characters, inactive until requested, single-use, expire after 5 minutes, and invalidate after 5 wrong attempts. `/api/pair` is limited to 15 requests per 60 seconds.
- Device tokens live in a file-locked `0600` state file and are sent in `HttpOnly` / `SameSite=Strict` cookies. `Secure` is added for HTTPS via `X-Forwarded-Proto: https` or a matching HTTPS public host.
- Revoking a device rejects new requests immediately and closes active WebSockets within 5 seconds. `herdr-bridge revoke --all` unpairs everything.
- Device tokens never expire by default; set `device_ttl_days` in `bridge.toml` to give new pairings a lifetime. Only treat the hosted relay as a trusted transport operator: the relay terminates TLS and sees forwarded headers (including `hp_token`) and terminal payloads.
- `herdr-bridge rotate-secret` replaces the relay secret. The derived bridge ID changes, so devices paired through the relay must pair again; the old relay secret can no longer hijack the relay session.
- Anyone with a paired token can run commands and read files with your user permissions. Pair only devices you trust. Put Cloudflare Access in front of a public hostname for an extra login gate.
- The bridge and PWA collect no telemetry.

### Threat model and trust boundaries

- **A paired device is powerful by design.** Its token can run commands, send keys and files to terminals, and open/close spaces and panes with your user privileges. Treat tokens like SSH keys and revoke devices you no longer use.
- **Relay trust:** the hosted Cloudflare Worker terminates TLS and forwards headers (including the `hp_token` cookie or `Authorization` header) and bodies (terminal I/O, `terminal.put` uploads) to the local bridge. Cloudflare and the relay operator can see that traffic in plaintext. Web Push payloads are end-to-end encrypted to each device's keys. For sensitive terminals, self-host the Worker, use a Cloudflare named tunnel with your own domain, or stay on loopback.
- **Relay secret:** `relay_secret` in the `0600` state file derives the bridge ID. Anyone holding it can open the upstream relay socket, replace the bridge connection, and receive forwarded requests from paired devices. Run `herdr-bridge rotate-secret` if the state file or machine may be compromised (relay-paired devices must pair again afterwards).
- **LAN mode is plaintext:** the default `127.0.0.1:8787` only accepts local connections. If you set `listen = "0.0.0.0:8787"`, HTTP and WebSocket traffic on Wi-Fi (cookies, pairing codes, terminal content) is unencrypted, and any device on that network can reach `/api/health` and `/api/pair`. Only enable it on networks you trust.
- **Pairing:** the 8-character code is shown only when a pairing is pending, single-use, expires after 5 minutes, invalidates after 5 wrong attempts, and is rate-limited. The QR link carries the code in its query string; the PWA removes it from the URL after pairing.
- **State and updates:** state lives in a `0700` directory with a `0600` file (tightened on load). Auto-updates download from GitHub Releases over HTTPS and require a matching `checksums.txt` entry; there is no separate code signature yet, so GitHub release integrity is part of the trust base.
- **Outbound connections:** the bridge talks only to the `herdr-core` socket, the `herdr-app` control socket, the configured relay, push service endpoints submitted by paired devices, and GitHub Releases for updates.

### Development

```sh
# Terminal 1: build the web app and bridge, then run with an isolated state directory
scripts/dev.sh

# Terminal 2: run the Vite dev server (proxies /api to 127.0.0.1:8787)
cd web && npm run dev
```

Checks before committing:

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
  update.rs    GitHub Release checks, checksum-verified atomic self-update, and auto-restart
web/src/
  App.tsx            pairing flow, terminal list, event store, visibility sync, and notification deep links
  app/router.ts      URL routes and pane-id <-> terminal-address mapping for deep links
  PushPanel.tsx      Web Push toggle, per-event preferences, iOS/HTTPS guidance, and test push
  SpacePaneSheet.tsx Herdr space/pane creation, headless terminal.run, templates, and machine picker
  TerminalView.tsx   xterm.js attach stream, search, observe-only mode, photo/file put, next-blocked switch
  sw.ts              custom Workbox Service Worker with `push` and `notificationclick` handlers
  api.ts / push.ts / types.ts / styles.css
worker/              Cloudflare Worker (Static Assets + BridgeRelay & PairIndex Durable Objects + /install.sh)
mods/herdr-pwa/      Herdr app mod for bridge control, QR switching, and device revocation
```

### Limitations

- Unix (macOS and Linux) is tested. Windows named-pipe and detached service code is experimental.
- Web Push requires an HTTPS origin (and on iOS, installing the PWA via Share → Add to Home Screen). LAN `http://` connections still receive live updates while open.
- No standalone repository file browser/diff viewer or multi-device presence yet.
- Herdr app mods cannot host web views, so the bridge serves the PWA and the mod controls pairing and bridge state from the desktop.

## License

Apache-2.0
