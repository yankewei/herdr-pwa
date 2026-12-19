<p align="center">
  <img src="web/public/favicon.svg" alt="Herdr PWA icon" width="112" height="112" />
</p>

<h1 align="center">herdr-pwa</h1>

[English](README.md) | [简体中文](README.zh-CN.md)

一个面向 [herdr-core](https://github.com/herdrdev/herdr-core) 的手机 PWA，附带一个 [Herdr app](https://github.com/herdrdev/herdr-app) mod，用于配对和桥接控制。

```text
手机 PWA（可安装、xterm.js、Web Push）
        │ 经 Cloudflare Worker relay 的 HTTPS / WSS（或 Wi-Fi HTTP / 命名隧道）
        ▼
herdr-bridge（单个 Rust 二进制，内嵌 PWA 和 Herdr mod）
        │ herdr-core 协议（Unix socket 或 named pipe）
        ▼
herdr-core 与 Herdr app mod
```

## 快速开始

需要 `herdr-core` 0.1.23 或更新版本。无需安装 Rust、Node、`cloudflared` 或配置隧道——桥接程序会主动向外连接托管的 Cloudflare Worker relay。

```sh
curl -fsSL https://herdr-pwa.yankewei.site/install.sh | sh
```

安装脚本会把 `herdr-bridge` 放到 `~/.local/bin/`，安装 Herdr app mod，配置托管的 Cloudflare Worker relay，并启用登录自启动（macOS 使用 LaunchAgent，Linux 使用 `systemd --user`）。

然后：

1. 打开 Herdr app。
2. 在命令面板（`Cmd+Shift+P` / `Ctrl+Shift+P`）运行 `Herdr PWA`。
3. 点击 **Pair a device**，用手机扫描 HTTPS 二维码。

也可以用手机打开 `https://herdr-pwa.yankewei.site`，添加到 iPhone 主屏幕，然后输入 8 位配对码。

配对后可以：

- 在本地和远程机器、实时终端之间切换。
- 用移动端按键栏或输入框打字；终端渲染、resize、流控和 keepalive 完整支持。
- 查看已结束终端的屏幕，执行终端、模板或机器相关操作。
- 为 `blocked`、`done`、`error`、`finished` 事件接收 Web Push 通知。
- 用 **Wi-Fi QR** / **HTTPS QR** 按钮在 Wi-Fi 和 HTTPS 配对之间切换。

## 定制

### 从源码构建

需要 Rust stable（edition 2024）和 Node.js 20+（含 npm）。

```sh
# 构建 PWA 和桥接程序，并安装二进制和 mod
scripts/install.sh

# 安装自启动并启动桥接程序（或运行 `herdr-bridge service start`）
~/.local/bin/herdr-bridge setup
```

### 配置

配置是可选的。桥接程序默认监听 `127.0.0.1:8787`（仅本机），通过托管 relay 提供 HTTPS 访问，并从 `~/.cloudflared/config.yml` 读取匹配的主机名。需要同 Wi-Fi 直连时在 `bridge.toml` 中设置 `listen = "0.0.0.0:8787"`。

只在需要覆盖默认值时创建 `~/.config/herdr-pwa/bridge.toml`。示例见 [bridge.example.toml](bridge.example.toml)。

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `listen` | `127.0.0.1:8787` | 本地 HTTP/WebSocket 监听地址。设为 `0.0.0.0:8787` 可开启局域网 Wi-Fi 直连（网络内明文 HTTP）。 |
| `relay_url` | 托管 relay | 用于零配置 HTTPS 和 Web Push 的 Cloudflare Worker relay。设为 `""` 可禁用。 |
| `public_url` | 自动 | 外部 HTTPS URL 覆盖。留空则使用 `relay_url` 或 `~/.cloudflared/config.yml`。 |
| `lan_url` | 自动 | 局域网 URL 覆盖，例如 `http://192.168.1.20:8787`。 |
| `core_socket` | 自动 | `herdr-core` socket 或 named pipe 路径。 |
| `session` | `default` | `herdr-core` 会话名（`HC_SESSION`）。 |
| `push_subject` | 自动 | VAPID 联系方式（`mailto:...` 或 `https://...`）。默认为 `public_url`（HTTPS 时），否则使用回退的 `mailto:`。 |
| `auto_update` | `true` | 允许后台托管服务每 12 小时检查 GitHub Release，校验 checksum 后原子替换二进制并重新执行自身。 |
| `device_ttl_days` | 未设置 | 新配对设备 token 的有效天数。`0` 或未设置表示永不过期；设置后会要求定期重新配对。 |

桥接程序按以下顺序查找 core 端点：`core_socket`、未配置会话时的 `HC_SOCKET`、`herdr-core` 配置文件中的 socket、会话默认的 runtime/state socket。

环境变量：

- `HERDR_PWA_CONFIG` — `scripts/dev.sh` 读取的配置路径；CLI 也接受 `--config`。
- `HERDR_PWA_STATE` — 状态目录，Unix 默认 `~/.local/state/herdr-pwa`，Windows 默认 `%LOCALAPPDATA%\herdr-pwa`。
- `HC_SESSION` / `HC_SOCKET` — 选择 `herdr-core` 会话。
- `HERDR_PWA_AUTO_UPDATE` — 设为 `0` / `false` 可关闭 CLI 或前台运行的自动更新。LaunchAgent/systemd 托管服务不会继承 shell 环境变量，请在 `bridge.toml` 中设置 `auto_update = false`。
- `HERDR_REPO` — `herdr-bridge update` 与自动更新使用的 GitHub `owner/name` 仓库（默认 `yankewei/herdr-pwa`）。托管服务请在对应的 unit/plist 环境中设置。

### 自托管 Cloudflare Worker relay

用 Cloudflare `cf` CLI 部署自己的私有 relay（Static Assets + 带 WebSocket Hibernation 的 Durable Objects）：

```sh
cd worker && npm install && npm run deploy
```

推送 `v*` tag 时，`release` workflow 也会自动部署 Worker。请在仓库 Secrets 中添加 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`（token 需要 Workers Scripts: Edit 权限）。

让桥接程序指向它：

```sh
herdr-bridge setup --relay-url https://<your-worker>.workers.dev
```

### 使用 Cloudflare 命名隧道（可选）

不需要 `cloudflared`。仅当你更喜欢用自己的域名和隧道替代 Worker relay 时才需要：

```sh
cloudflared tunnel login
cloudflared tunnel create herdr-pwa
cloudflared tunnel route dns herdr-pwa herdr.example.com
```

在 `~/.cloudflared/config.yml` 中添加：

```yaml
tunnel: herdr-pwa
credentials-file: /Users/you/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: herdr.example.com
    service: http://127.0.0.1:8787
  - service: http_status:404
```

运行 `cloudflared tunnel run herdr-pwa`。当 `service` 端口与 `listen` 匹配时，桥接程序会自动发现 `https://herdr.example.com`。

> Wi-Fi HTTP URL 和 HTTPS URL 是不同的浏览器 origin。各自存储自己的 cookie，需要分别使用一次配对码。

### CLI

```text
herdr-bridge setup [--relay-url URL] [--no-autostart] [--no-mod]
herdr-bridge run [--managed]          在前台运行
herdr-bridge status                   JSON 状态（running, managed, connections, lan_url, https_url, relay_connected）
herdr-bridge service start|stop|install|uninstall
herdr-bridge devices                  已配对的设备（不含 token）
herdr-bridge code [--new] [--existing] [--public] [--json] [--qr-dir DIR]
herdr-bridge revoke <id-or-prefix> | --all
herdr-bridge rotate-secret              轮换 relay 密钥并重连
herdr-bridge update [--check] [--version VERSION] [--force] [--no-restart]
```

所有子命令都接受 `--config <PATH>`。示例：

```sh
herdr-bridge status
herdr-bridge code --new --json --qr-dir /tmp/herdr-qr           # 优先 Wi-Fi 局域网 URL
herdr-bridge code --new --public --json --qr-dir /tmp/herdr-qr  # 优先 HTTPS URL
herdr-bridge devices
herdr-bridge revoke <id-or-prefix>
herdr-bridge revoke --all              # 吊销并移除所有已配对设备
herdr-bridge rotate-secret             # 轮换 relay 密钥；经 relay 配对的设备需重新配对
herdr-bridge update                    # 下载、校验、替换并重启托管服务
herdr-bridge update --check            # 仅检查是否有新版本
```

托管后台服务默认开启自动更新：每 12 小时检查最新 GitHub Release，校验 `checksums.txt`，原子替换可执行文件并重新执行自身。在 `bridge.toml` 中设置 `auto_update = false` 或设置 `HERDR_PWA_AUTO_UPDATE=0` 可关闭。

### 工作原理

- **终端** — 列表包含本地和已连接机器，显示实时 OSC 7501 agent 状态（`working`、`blocked`、`done`、`error`、`idle`）。实时终端通过 `herdr-core` attach 流使用 `xterm.js` 渲染，支持 `CREDIT` 流控、有序 `SIZE_CONTROL`、resize、焦点报告、触摸滚动和 30 秒 keepalive ping。已结束的终端通过 `terminal.read` 显示保存的屏幕。
- **移动端输入** — 特殊按键（Esc、Tab、Ctrl+C、Ctrl+D、方向键、PgUp、PgDn、Enter）、基于 `terminal.send` 的输入框、中断/终止操作，以及 iOS visual viewport 键盘适配。
- **Herdr app mod** — 在命令面板添加 `Herdr PWA`，提供桥接状态、启动/停止、Wi-Fi 和 HTTPS 二维码切换、链接复制、已配对设备列表和吊销。
- **PWA** — 通过 HTTPS 安装，带 service worker、standalone 显示、白色浅色主题和安全区适配。
- **路由** — 使用真实页面 URL（`/`、`/pair`、`/push`、`/terminal/<pane-id>`），支持书签、分享和刷新恢复。没有对应 Herdr pane 的无头终端会在 URL 中回退为 terminal address。

## 参考

### HTTP 与 WebSocket API

除 `/api/health` 和 `/api/pair` 外，所有 `/api/*` 路由都需要 `hp_token` cookie 或 `Authorization: Bearer <token>` 请求头。

- `GET /api/health` — `{ok, version, pid, connections}`。
- `POST /api/pair` — 接受 `{code, name?}`，设置 `HttpOnly` / `SameSite=Strict` cookie，返回 `{device}`。配对码单次有效、5 分钟后过期、错误 5 次后失效，并有速率限制。
- `GET /api/me` — 已配对设备与桥接信息。
- `POST /api/rpc` — 接受 `{method, params}`，转发允许的 core 方法（`terminal.*`、`templates.list`、`machine.list`、`server.status`）。
- `GET /api/push/status`、`POST /api/push/subscribe|unsubscribe|prefs|test` — 每台设备的 Web Push（RFC 8291 `aes128gcm` + RFC 8292 VAPID）订阅与事件过滤。新配对设备默认关闭 `include_body`，通知正文不携带终端屏幕内容。
- `GET /api/events` — 文本 WebSocket，发送 `{type:"snapshot", seq, terminals}`，随后发送 core 事件通知。客户端上报 `{type:"visibility", visible}`，使应用在前台时保持推送静默。
- `GET /api/attach?terminal=...&cols=...&rows=...` — WebSocket，先发送文本 `{type:"ready", ...}` 帧，再发送与 `herdr-core` attach 帧一致的二进制 `[kind u8][payload]` 帧（`DATA`、`CREDIT`、`CLOSE`、`RESIZE`、`FOCUS`、`FACTS`、`SIZE_CONTROL`）。

桥接程序为每个 RPC 打开一个 core 连接，为每个事件订阅打开一个普通连接，为每个 attach 流打开一个 framed 连接。

### 安全

- 默认监听 `127.0.0.1:8787`（仅本机），远程访问走 HTTPS relay 或隧道。只有需要同 Wi-Fi 设备直连时才设置 `listen = "0.0.0.0:8787"`，此时流量（包括 `hp_token` cookie 和终端内容）在该网络中为明文。
- 配对码为 8 个字符，在请求前保持未激活，单次有效，5 分钟后过期，错误 5 次后失效。`/api/pair` 限制为每 60 秒 15 次请求。
- 设备 token 保存在带文件锁的 `0600` 状态文件中，通过 `HttpOnly` / `SameSite=Strict` cookie 发送。通过 `X-Forwarded-Proto: https` 或匹配的 HTTPS 公网主机访问时会添加 `Secure`。
- 吊销设备会立即拒绝新请求，并在 5 秒内关闭活跃 WebSocket。`herdr-bridge revoke --all` 可一次取消全部配对。
- 设备 token 默认永不过期；可在 `bridge.toml` 中设置 `device_ttl_days` 为新配对设置有效期。托管 relay 会终止 TLS，能看到转发的请求头（含 `hp_token`）和终端内容，应视为受信任的传输方。
- `herdr-bridge rotate-secret` 会替换 relay 密钥，派生的 bridge ID 随之改变：经 relay 配对的设备需要重新配对，旧密钥也无法再劫持 relay 会话。
- 任何持有已配对 token 的设备都能以你的用户权限运行命令和读取文件。只配对信任的设备。如需额外登录门禁，可在公网域名前加 Cloudflare Access。
- 桥接程序和 PWA 不收集任何遥测。

### 威胁模型与信任边界

- **已配对设备按设计就拥有很高权限。** 它的 token 能以你的用户权限运行命令、向终端发送按键和文件、开关 space/pane。请像对待 SSH 密钥一样对待 token，不再使用的设备及时吊销。
- **Relay 信任：** 托管 Cloudflare Worker 会终止 TLS，并把请求头（包括 `hp_token` cookie 或 `Authorization`）和请求体（终端输入输出、`terminal.put` 上传）转发给本地桥接程序。Cloudflare 与 relay 运营方可以看到这些明文流量。Web Push 载荷对各设备密钥端到端加密。处理敏感终端时请自建 Worker、使用自有域名的 Cloudflare 命名隧道，或只走本机回环。
- **Relay 密钥：** `0600` 状态文件中的 `relay_secret` 用于派生 bridge ID。持有它的人可以打开上游 relay 连接、替换桥接连接并收到已配对设备转发过来的请求。若状态文件或机器可能已泄露，运行 `herdr-bridge rotate-secret`（之后经 relay 配对的设备需重新配对）。
- **局域网模式是明文：** 默认 `127.0.0.1:8787` 只接受本机连接。若设置 `listen = "0.0.0.0:8787"`，Wi-Fi 上的 HTTP/WebSocket 流量（cookie、配对码、终端内容）均未加密，且同网络任意设备都能访问 `/api/health` 和 `/api/pair`。请只在可信网络中开启。
- **配对：** 8 位配对码仅在申请配对后有效，单次使用、5 分钟过期、错误 5 次失效并有限流。二维码链接会在查询串中携带配对码；PWA 在配对完成后会将其从 URL 中移除。
- **状态与更新：** 状态保存在 `0700` 目录与 `0600` 文件中（加载时自动收紧权限）。自动更新经 HTTPS 从 GitHub Releases 下载，并要求 `checksums.txt` 中存在匹配条目；目前还没有独立的代码签名，GitHub Release 的完整性属于信任基础的一部分。
- **出站连接：** 桥接程序只会连接 `herdr-core` socket、`herdr-app` 控制 socket、配置的 relay、已配对设备提交的推送服务端点，以及用于更新的 GitHub Releases。

### 开发

```sh
# 终端 1：构建 web 应用和桥接程序，并用隔离的状态目录运行
scripts/dev.sh

# 终端 2：运行 Vite dev server（/api 代理到 127.0.0.1:8787）
cd web && npm run dev
```

提交前检查：

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cd web && npm run typecheck && npm run build
herdr-app check mods/herdr-pwa
```

测试和手动运行请使用隔离的 `HC_SESSION` 和临时 XDG 目录，避免影响正在使用的 core 或 agent。

### 目录结构

```text
crates/herdr-bridge/src/
  main.rs      CLI 命令与配对二维码渲染
  config.rs    默认值、局域网 IP 探测、cloudflared ingress 发现、core socket 查找
  state.rs     带文件锁的配对码、设备、VAPID 密钥、Push 订阅与 token 持久化
  core.rs      普通 RPC、事件流与 framed attach 客户端
  push.rs      Web Push（RFC 8291/8292）加密、VAPID 签名、投递与 core 事件监听
  relay.rs     连接 Cloudflare Worker relay 的出站 WebSocket 隧道客户端
  server.rs    axum HTTP/WebSocket 路由、鉴权、心跳、吊销、内嵌 PWA 资源
  service.rs   健康检查与后台进程生命周期
  setup.rs     内嵌 Herdr mod 安装器与 macOS launchd / Linux systemd 自启动
  update.rs    GitHub Release 检查、校验 checksum 的原子自更新与自动重启
web/src/
  App.tsx            配对流程、终端列表、事件存储、可见性同步与通知深链
  app/router.ts      深链使用的 URL 路由与 pane id <-> terminal address 映射
  PushPanel.tsx      Web Push 开关、按事件偏好、iOS/HTTPS 引导与测试推送
  SpacePaneSheet.tsx Herdr space/pane 创建、无头 terminal.run、模板与机器选择
  TerminalView.tsx   xterm.js attach 流、搜索、仅观察模式、照片/文件上传、下一个 blocked 切换
  sw.ts              自定义 Workbox Service Worker，含 `push` 与 `notificationclick` 处理
  api.ts / push.ts / types.ts / styles.css
worker/              Cloudflare Worker（Static Assets + BridgeRelay & PairIndex Durable Objects + /install.sh）
mods/herdr-pwa/      Herdr app mod，用于桥接控制、二维码切换与设备吊销
```

### 限制

- 已测试 Unix（macOS 和 Linux）。Windows named pipe 与分离服务代码仍属实验性。
- Web Push 需要 HTTPS origin（iOS 上还需通过“分享 → 添加到主屏幕”安装 PWA）。局域网 `http://` 连接打开期间仍会实时更新。
- 暂不支持独立的仓库文件浏览器/diff 查看器或多设备在线状态。
- Herdr app mod 无法承载 web view，因此由桥接程序提供 PWA，mod 负责桌面端的配对和桥接状态控制。

## 许可证

Apache-2.0
