//! Outbound WebSocket tunnel client connecting a local `herdr-bridge` to a
//! Cloudflare Worker relay (`BridgeRelay` + `PairIndex` Durable Objects).
//!
//! All authentication, pairing validation, RPC allowlists, and Web Push signing
//! remain inside the local axum server; this module simply multiplexes HTTP and
//! WebSocket traffic over a single outbound `wss://` connection.

use crate::config::Config;
use crate::state;
use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};
use tokio::sync::{Mutex, mpsc};
use tokio_tungstenite::tungstenite::Message as WsMessage;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::protocol::CloseFrame;
use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;

const PING_TEXT: &str = "__herdr_ping__";
const PONG_TEXT: &str = "__herdr_pong__";
const KEEPALIVE_INTERVAL: Duration = Duration::from_secs(25);
const PAIR_POLL_INTERVAL: Duration = Duration::from_millis(250);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
const MAX_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const MAX_ACTIVE_STREAMS: usize = 32;

#[derive(Clone, Default)]
pub struct RelayHandle {
    connected: Arc<AtomicBool>,
}

impl RelayHandle {
    pub fn is_connected(&self) -> bool {
        self.connected.load(Ordering::Relaxed)
    }

    fn set_connected(&self, value: bool) {
        self.connected.store(value, Ordering::Relaxed);
    }
}

#[derive(Debug, Deserialize)]
#[serde(tag = "t")]
enum RelayDownstream {
    #[serde(rename = "http_req")]
    HttpReq {
        id: String,
        method: String,
        path: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
        #[serde(default)]
        body_b64: String,
    },
    #[serde(rename = "ws_open")]
    WsOpen {
        sid: String,
        path: String,
        #[serde(default)]
        headers: Vec<(String, String)>,
    },
    #[serde(rename = "ws_txt")]
    WsTxt { sid: String, data: String },
    #[serde(rename = "ws_close")]
    WsClose {
        sid: String,
        #[serde(default)]
        code: Option<u16>,
        #[serde(default)]
        reason: Option<String>,
    },
}

#[derive(Debug, Serialize)]
struct HttpResMsg {
    t: &'static str,
    id: String,
    status: u16,
    headers: Vec<(String, String)>,
    body_b64: String,
}

enum LocalWsCommand {
    Text(String),
    Binary(Vec<u8>),
    Close(Option<u16>, String),
}

type StreamMap = Arc<Mutex<HashMap<String, mpsc::Sender<LocalWsCommand>>>>;

fn relay_ws_url(relay_base: &str) -> Result<String> {
    let trimmed = relay_base.trim().trim_end_matches('/');
    if let Some(rest) = trimmed.strip_prefix("https://") {
        Ok(format!("wss://{rest}/relay/connect"))
    } else if let Some(rest) = trimmed.strip_prefix("http://") {
        Ok(format!("ws://{rest}/relay/connect"))
    } else {
        bail!("relay_url must start with https:// or http:// (got {relay_base:?})")
    }
}

fn local_loopback_host(addr: SocketAddr) -> String {
    match addr.ip() {
        IpAddr::V4(v4) if v4.is_unspecified() => format!("{}:{}", Ipv4Addr::LOCALHOST, addr.port()),
        IpAddr::V4(v4) => format!("{v4}:{}", addr.port()),
        IpAddr::V6(v6) if v6.is_unspecified() => format!("[{}]:{}", Ipv6Addr::LOCALHOST, addr.port()),
        IpAddr::V6(v6) => format!("[{v6}]:{}", addr.port()),
    }
}

/// Reject anything that is not a plain origin-form `/api/...` path.
///
/// Parses the candidate through a URL parser anchored to a dummy origin and
/// verifies that the host is unchanged, no dot segments or encoded traversal
/// slipped in, and the normalized path still lives under `/api/`.
fn valid_api_path(path: &str) -> bool {
    if path.contains('\r') || path.contains('\n') || path.contains('\\') {
        return false;
    }
    if !path.starts_with("/api/") {
        return false;
    }
    let path_only = path.split(['?', '#']).next().unwrap_or("");
    if path_only.len() <= "/api/".len() {
        return false;
    }
    if path_only.split('/').skip(1).any(|seg| seg.is_empty() || seg == "." || seg == "..") {
        return false;
    }
    let lower = path_only.to_ascii_lowercase();
    if lower.contains("%2e") || lower.contains("%2f") || lower.contains("%5c") {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(&format!("http://relay.invalid{path}")) else {
        return false;
    };
    url.host_str() == Some("relay.invalid")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && url.path() == path_only
        && url.path().starts_with("/api/")
}

fn is_allowed_http_path(path: &str) -> bool {
    valid_api_path(path)
}

fn is_allowed_ws_path(path: &str) -> bool {
    if !valid_api_path(path) {
        return false;
    }
    let path_only = path.split(['?', '#']).next().unwrap_or("");
    path_only == "/api/events" || path_only == "/api/attach"
}

pub fn encode_binary_frame(sid: &str, payload: &[u8]) -> Option<Vec<u8>> {
    let sid_bytes = sid.as_bytes();
    if sid_bytes.is_empty() || sid_bytes.len() > u8::MAX as usize {
        return None;
    }
    let mut out = Vec::with_capacity(1 + sid_bytes.len() + payload.len());
    out.push(sid_bytes.len() as u8);
    out.extend_from_slice(sid_bytes);
    out.extend_from_slice(payload);
    Some(out)
}

pub fn decode_binary_frame(bytes: &[u8]) -> Option<(&str, &[u8])> {
    if bytes.len() < 2 {
        return None;
    }
    let sid_len = bytes[0] as usize;
    if sid_len == 0 || 1 + sid_len > bytes.len() {
        return None;
    }
    let sid = std::str::from_utf8(&bytes[1..1 + sid_len]).ok()?;
    Some((sid, &bytes[1 + sid_len..]))
}

/// Long-running task that maintains the outbound WebSocket to `relay_url`.
pub async fn run_relay(config: Arc<Config>, state_dir: Arc<PathBuf>, handle: RelayHandle) {
    let Some(relay_url) = config.relay_url() else {
        return;
    };
    let ws_url = match relay_ws_url(&relay_url) {
        Ok(url) => url,
        Err(err) => {
            eprintln!("herdr-bridge: invalid relay_url: {err:#}");
            return;
        }
    };
    let listen_addr = match config.listen_addr() {
        Ok(addr) => addr,
        Err(err) => {
            eprintln!("herdr-bridge: relay cannot resolve listen address: {err:#}");
            return;
        }
    };
    let local_host = local_loopback_host(listen_addr);

    let secret = match tokio::task::spawn_blocking({
        let dir = state_dir.clone();
        move || state::ensure_relay_secret(&dir)
    })
    .await
    {
        Ok(Ok(secret)) => secret,
        Ok(Err(err)) => {
            eprintln!("herdr-bridge: failed to initialize relay secret: {err:#}");
            return;
        }
        Err(err) => {
            eprintln!("herdr-bridge: relay secret task failed: {err:#}");
            return;
        }
    };

    let http_client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90))
        .build()
    {
        Ok(client) => client,
        Err(err) => {
            eprintln!("herdr-bridge: failed to create local HTTP client for relay: {err:#}");
            return;
        }
    };

    let mut backoff = Duration::from_secs(1);
    loop {
        match run_session(&ws_url, &secret, &local_host, &state_dir, &http_client, &handle).await {
            Ok(()) => {
                backoff = Duration::from_secs(1);
            }
            Err(err) => {
                eprintln!("herdr-bridge: relay connection error ({relay_url}): {err:#}");
            }
        }
        handle.set_connected(false);
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(MAX_BACKOFF);
    }
}

async fn run_session(
    ws_url: &str,
    secret: &str,
    local_host: &str,
    state_dir: &Arc<PathBuf>,
    http_client: &reqwest::Client,
    handle: &RelayHandle,
) -> Result<()> {
    let mut request = ws_url.into_client_request().context("build relay WS request")?;
    let auth = HeaderValue::from_str(&format!("Bearer {secret}")).context("relay authorization header")?;
    request.headers_mut().insert("Authorization", auth);

    let (ws_stream, _response) = tokio_tungstenite::connect_async(request).await.context("connect to relay")?;
    handle.set_connected(true);

    let (mut ws_write, mut ws_read) = ws_stream.split();
    let (out_tx, mut out_rx) = mpsc::channel::<WsMessage>(256);

    let writer_task = tokio::spawn(async move {
        while let Some(msg) = out_rx.recv().await {
            if ws_write.send(msg).await.is_err() {
                break;
            }
        }
        let _ = ws_write.close().await;
    });

    let keepalive_tx = out_tx.clone();
    let keepalive_task = tokio::spawn(async move {
        let mut tick = tokio::time::interval(KEEPALIVE_INTERVAL);
        tick.tick().await;
        loop {
            tick.tick().await;
            if keepalive_tx.send(WsMessage::Text(PING_TEXT.into())).await.is_err() {
                break;
            }
        }
    });

    let pair_tx = out_tx.clone();
    let pair_dir = state_dir.clone();
    let pair_task = tokio::spawn(async move {
        watch_pairing_codes(&pair_dir, &pair_tx).await;
    });

    let streams: StreamMap = Arc::new(Mutex::new(HashMap::new()));
    let local_http_base = format!("http://{local_host}");
    let local_ws_base = format!("ws://{local_host}");

    let mut read_err: Option<anyhow::Error> = None;
    while let Some(item) = ws_read.next().await {
        match item {
            Ok(WsMessage::Text(text)) => {
                let text_str: &str = text.as_ref();
                if text_str == PONG_TEXT {
                    continue;
                }
                let Ok(msg) = serde_json::from_str::<RelayDownstream>(text_str) else {
                    continue;
                };
                match msg {
                    RelayDownstream::HttpReq { id, method, path, headers, body_b64 } => {
                        let client = http_client.clone();
                        let base = local_http_base.clone();
                        let tx = out_tx.clone();
                        tokio::spawn(async move {
                            let res = forward_http(&client, &base, id, &method, &path, headers, &body_b64).await;
                            if let Ok(payload) = serde_json::to_string(&res) {
                                let _ = tx.send(WsMessage::Text(payload.into())).await;
                            }
                        });
                    }
                    RelayDownstream::WsOpen { sid, path, headers } => {
                        let streams = streams.clone();
                        let base = local_ws_base.clone();
                        let tx = out_tx.clone();
                        tokio::spawn(async move {
                            open_local_ws(streams, &base, sid, &path, headers, tx).await;
                        });
                    }
                    RelayDownstream::WsTxt { sid, data } => {
                        let sender = streams.lock().await.get(&sid).cloned();
                        if let Some(sender) = sender {
                            let _ = sender.send(LocalWsCommand::Text(data)).await;
                        }
                    }
                    RelayDownstream::WsClose { sid, code, reason } => {
                        let sender = streams.lock().await.remove(&sid);
                        if let Some(sender) = sender {
                            let _ = sender.send(LocalWsCommand::Close(code, reason.unwrap_or_default())).await;
                        }
                    }
                }
            }
            Ok(WsMessage::Binary(bytes)) => {
                if let Some((sid, payload)) = decode_binary_frame(&bytes) {
                    let sender = streams.lock().await.get(sid).cloned();
                    if let Some(sender) = sender {
                        let _ = sender.send(LocalWsCommand::Binary(payload.to_vec())).await;
                    }
                }
            }
            Ok(WsMessage::Ping(payload)) => {
                let _ = out_tx.send(WsMessage::Pong(payload)).await;
            }
            Ok(WsMessage::Pong(_)) | Ok(WsMessage::Frame(_)) => {}
            Ok(WsMessage::Close(_)) => break,
            Err(err) => {
                read_err = Some(err.into());
                break;
            }
        }
    }

    // Tear down local streams and background helper tasks cleanly.
    for (_, tx) in streams.lock().await.drain() {
        let _ = tx.send(LocalWsCommand::Close(Some(1012), "relay disconnected".into())).await;
    }
    pair_task.abort();
    keepalive_task.abort();
    drop(out_tx);
    let _ = writer_task.await;

    if let Some(err) = read_err { Err(err) } else { Ok(()) }
}

async fn watch_pairing_codes(state_dir: &Path, out_tx: &mpsc::Sender<WsMessage>) {
    let file = state::state_file(state_dir);
    let mut last_mtime: Option<SystemTime> = None;
    let mut last_synced: Option<(String, u64)> = None;
    let mut first = true;

    loop {
        let mtime = std::fs::metadata(&file).ok().and_then(|m| m.modified().ok());
        let expired_cached = last_synced.as_ref().is_some_and(|(_, exp)| *exp <= state::now_ms());

        if first || mtime != last_mtime || expired_cached {
            first = false;
            last_mtime = mtime;
            let now = state::now_ms();
            let dir = state_dir.to_path_buf();
            let current = tokio::task::spawn_blocking(move || state::current_pairing(&dir, now))
                .await
                .ok()
                .and_then(|r| r.ok())
                .flatten();

            let desired = current.map(|p| (state::hash_pairing_code(&p.code), p.expires_ms));
            if desired != last_synced {
                let msg = match &desired {
                    Some((code_hash, expires_ms)) => {
                        json!({"t": "pair_reg", "code_hash": code_hash, "expires_ms": expires_ms})
                    }
                    None => json!({"t": "pair_clear"}),
                };
                if out_tx.send(WsMessage::Text(msg.to_string().into())).await.is_err() {
                    return;
                }
                last_synced = desired;
            }
        }

        tokio::time::sleep(PAIR_POLL_INTERVAL).await;
    }
}

async fn forward_http(
    client: &reqwest::Client,
    local_base: &str,
    id: String,
    method: &str,
    path: &str,
    headers: Vec<(String, String)>,
    body_b64: &str,
) -> HttpResMsg {
    if !is_allowed_http_path(path) {
        return json_error_res(id, 403, "denied", "path is not allowed through relay");
    }
    let Ok(method) = reqwest::Method::from_bytes(method.as_bytes()) else {
        return json_error_res(id, 400, "invalid_params", "invalid HTTP method");
    };
    let body = match BASE64.decode(body_b64) {
        Ok(bytes) => bytes,
        Err(_) => return json_error_res(id, 400, "invalid_params", "invalid request encoding"),
    };

    let url = format!("{local_base}{path}");
    let mut req = client.request(method, url);
    for (k, v) in headers {
        req = req.header(k, v);
    }
    if !body.is_empty() {
        req = req.body(body);
    }

    let response = match req.send().await {
        Ok(res) => res,
        Err(err) => return json_error_res(id, 502, "unavailable", &format!("local bridge error: {err}")),
    };

    let status = response.status().as_u16();
    let mut out_headers = Vec::new();
    for (name, value) in response.headers() {
        let lower = name.as_str().to_ascii_lowercase();
        if lower == "content-length" || lower == "transfer-encoding" || lower == "connection" {
            continue;
        }
        if let Ok(v) = value.to_str() {
            out_headers.push((name.as_str().to_string(), v.to_string()));
        }
    }

    let bytes = match response.bytes().await {
        Ok(b) if b.len() <= MAX_HTTP_RESPONSE_BYTES => b,
        Ok(_) => return json_error_res(id, 502, "internal", "local response exceeded relay limit"),
        Err(err) => return json_error_res(id, 502, "unavailable", &format!("read local response: {err}")),
    };

    HttpResMsg { t: "http_res", id, status, headers: out_headers, body_b64: BASE64.encode(bytes) }
}

fn json_error_res(id: String, status: u16, kind: &str, message: &str) -> HttpResMsg {
    let body = json!({"error": {"kind": kind, "message": message, "hint": ""}}).to_string();
    HttpResMsg {
        t: "http_res",
        id,
        status,
        headers: vec![("content-type".into(), "application/json".into())],
        body_b64: BASE64.encode(body.as_bytes()),
    }
}

async fn open_local_ws(
    streams: StreamMap,
    local_ws_base: &str,
    sid: String,
    path: &str,
    headers: Vec<(String, String)>,
    upstream_tx: mpsc::Sender<WsMessage>,
) {
    if !is_allowed_ws_path(path) {
        let _ = send_ws_close(&upstream_tx, &sid, 4403, "path denied").await;
        return;
    }

    {
        let guard = streams.lock().await;
        if guard.len() >= MAX_ACTIVE_STREAMS {
            drop(guard);
            let _ = send_ws_close(&upstream_tx, &sid, 1013, "too many streams").await;
            return;
        }
    }

    let url = format!("{local_ws_base}{path}");
    let mut req = match url.into_client_request() {
        Ok(req) => req,
        Err(_) => {
            let _ = send_ws_close(&upstream_tx, &sid, 1011, "invalid local ws url").await;
            return;
        }
    };
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if matches!(lower.as_str(), "cookie" | "authorization" | "x-forwarded-proto" | "host" | "user-agent")
            && let Ok(name) = tokio_tungstenite::tungstenite::http::HeaderName::from_bytes(k.as_bytes())
            && let Ok(val) = HeaderValue::from_str(&v)
        {
            req.headers_mut().insert(name, val);
        }
    }

    let (local_ws, _) = match tokio_tungstenite::connect_async(req).await {
        Ok(pair) => pair,
        Err(tokio_tungstenite::tungstenite::Error::Http(res)) if res.status().as_u16() == 401 => {
            let _ = send_ws_close(&upstream_tx, &sid, 4401, "unauthorized").await;
            return;
        }
        Err(_) => {
            let _ = send_ws_close(&upstream_tx, &sid, 1011, "local websocket failed").await;
            return;
        }
    };

    let (cmd_tx, mut cmd_rx) = mpsc::channel::<LocalWsCommand>(128);
    streams.lock().await.insert(sid.clone(), cmd_tx);

    let (mut local_write, mut local_read) = local_ws.split();
    let writer = tokio::spawn(async move {
        while let Some(cmd) = cmd_rx.recv().await {
            let res = match cmd {
                LocalWsCommand::Text(data) => local_write.send(WsMessage::Text(data.into())).await,
                LocalWsCommand::Binary(data) => local_write.send(WsMessage::Binary(data.into())).await,
                LocalWsCommand::Close(code, reason) => {
                    let frame = code.map(|c| CloseFrame { code: CloseCode::from(c), reason: reason.into() });
                    let _ = local_write.send(WsMessage::Close(frame)).await;
                    break;
                }
            };
            if res.is_err() {
                break;
            }
        }
    });

    let mut close_code: u16 = 1000;
    let mut close_reason = String::new();
    while let Some(item) = local_read.next().await {
        match item {
            Ok(WsMessage::Text(text)) => {
                let payload = json!({"t": "ws_txt", "sid": sid, "data": text.as_str()}).to_string();
                if upstream_tx.send(WsMessage::Text(payload.into())).await.is_err() {
                    break;
                }
            }
            Ok(WsMessage::Binary(bytes)) => {
                if let Some(frame) = encode_binary_frame(&sid, &bytes)
                    && upstream_tx.send(WsMessage::Binary(frame.into())).await.is_err()
                {
                    break;
                }
            }
            Ok(WsMessage::Close(frame)) => {
                if let Some(frame) = frame {
                    close_code = frame.code.into();
                    close_reason = frame.reason.to_string();
                }
                break;
            }
            Ok(WsMessage::Ping(_)) | Ok(WsMessage::Pong(_)) | Ok(WsMessage::Frame(_)) => {}
            Err(_) => {
                close_code = 1011;
                break;
            }
        }
    }

    streams.lock().await.remove(&sid);
    writer.abort();
    let _ = send_ws_close(&upstream_tx, &sid, close_code, &close_reason).await;
}

async fn send_ws_close(tx: &mpsc::Sender<WsMessage>, sid: &str, code: u16, reason: &str) -> Result<()> {
    let payload = json!({"t": "ws_close", "sid": sid, "code": code, "reason": reason}).to_string();
    tx.send(WsMessage::Text(payload.into())).await.map_err(|_| anyhow::anyhow!("upstream closed"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_frame_roundtrip() {
        let frame = encode_binary_frame("abc123def456", &[1, 2, 3, 255]).unwrap();
        let (sid, payload) = decode_binary_frame(&frame).unwrap();
        assert_eq!(sid, "abc123def456");
        assert_eq!(payload, &[1, 2, 3, 255]);
        assert!(decode_binary_frame(&[]).is_none());
        assert!(decode_binary_frame(&[0, 1]).is_none());
        assert!(decode_binary_frame(&[10, b'a']).is_none());
    }

    #[test]
    fn relay_url_conversion_works() {
        assert_eq!(
            relay_ws_url("https://herdr-pwa.example.workers.dev/").unwrap(),
            "wss://herdr-pwa.example.workers.dev/relay/connect"
        );
        assert_eq!(relay_ws_url("http://127.0.0.1:8788").unwrap(), "ws://127.0.0.1:8788/relay/connect");
        assert!(relay_ws_url("ftp://bad").is_err());
    }

    #[test]
    fn path_allowlists_block_non_api_routes() {
        assert!(is_allowed_http_path("/api/rpc"));
        assert!(is_allowed_http_path("/api/pair"));
        assert!(is_allowed_http_path("/api/rpc?query=..&next=https://x"));
        assert!(!is_allowed_http_path("/"));
        assert!(!is_allowed_http_path("/etc/passwd"));
        assert!(is_allowed_ws_path("/api/events"));
        assert!(is_allowed_ws_path("/api/attach?terminal=abc"));
        assert!(!is_allowed_ws_path("/api/other"));
    }

    #[test]
    fn path_allowlists_reject_traversal_and_absolute_urls() {
        for bad in [
            "api/rpc",
            "/api/",
            "/api//rpc",
            "/api/../etc/passwd",
            "/api/rpc/../../evil",
            "/api/%2e%2e/evil",
            "/api/rpc%2f..%2fevil",
            "/api/rpc%5c..",
            "http://evil.example/api/rpc",
            "https://evil.example/api/rpc",
            "//evil.example/api/rpc",
            "/api/rpc\r\nX-Injected: 1",
        ] {
            assert!(!is_allowed_http_path(bad), "{bad:?} should be rejected");
        }
        assert!(!is_allowed_ws_path("/api/events/../rpc"));
        assert!(!is_allowed_ws_path("/api/other?x=/api/events"));
    }
}
