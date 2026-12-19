//! HTTP and WebSocket server: pairing, JSON-RPC proxy, events and terminal attach.

use crate::app::{self, PaneCloseRequest, PaneNewRequest, SpaceCloseRequest, SpaceNewRequest};
use crate::config::{self, Config};
use crate::core::{self, ApiError, Frame};
use crate::push::{self, PushService, VisibilityTracker};
use crate::relay::{self, RelayHandle};
use crate::state::{self, PushPrefs, PushSubscription};
use crate::update;
use anyhow::Context;
use axum::body::Body;
use axum::extract::DefaultBodyLimit;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Query, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, COOKIE, HOST, ORIGIN, SET_COOKIE};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use rust_embed::RustEmbed;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

const WS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const REVOCATION_CHECK_INTERVAL: Duration = Duration::from_secs(5);
const PAIR_RATE_WINDOW: Duration = Duration::from_secs(60);
const PAIR_RATE_LIMIT: usize = 15;
const MAX_RPC_BODY_BYTES: usize = 12 * 1024 * 1024;
const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ws: wss:; font-src 'self' data:; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

#[derive(RustEmbed)]
#[folder = "../../web/dist/"]
struct Assets;

#[derive(Clone)]
pub struct AppState {
    pub config: Arc<Config>,
    pub state_dir: Arc<PathBuf>,
    pub started: Instant,
    pub connections: Arc<AtomicUsize>,
    pub pair_attempts: Arc<Mutex<VecDeque<Instant>>>,
    pub visibility: VisibilityTracker,
    pub push: PushService,
    pub relay: RelayHandle,
}

impl AppState {
    pub fn new(config: Config, state_dir: PathBuf) -> Self {
        let config = Arc::new(config);
        let state_dir = Arc::new(state_dir);
        let visibility = VisibilityTracker::default();
        let push = PushService::new(config.clone(), state_dir.clone(), visibility.clone());
        let relay = RelayHandle::default();
        AppState {
            config,
            state_dir,
            started: Instant::now(),
            connections: Arc::new(AtomicUsize::new(0)),
            pair_attempts: Arc::new(Mutex::new(VecDeque::new())),
            visibility,
            push,
            relay,
        }
    }

    fn current_public_url(&self) -> String {
        self.config.base_url()
    }

    fn check_pair_rate_limit(&self) -> bool {
        let now = Instant::now();
        let mut guard = self.pair_attempts.lock().unwrap_or_else(|e| e.into_inner());
        while let Some(&front) = guard.front() {
            if now.duration_since(front) >= PAIR_RATE_WINDOW {
                guard.pop_front();
            } else {
                break;
            }
        }
        if guard.len() >= PAIR_RATE_LIMIT {
            return false;
        }
        guard.push_back(now);
        true
    }
}

pub fn router(state: AppState) -> Router {
    Router::new()
        .route("/api/health", get(health))
        .route("/api/pair", post(pair))
        .route("/api/me", get(me))
        .route("/api/rpc", post(rpc).layer(DefaultBodyLimit::max(MAX_RPC_BODY_BYTES)))
        .route("/api/app/spaces", get(app_spaces))
        .route("/api/app/space/new", post(app_space_new))
        .route("/api/app/space/close", post(app_space_close))
        .route("/api/app/pane/new", post(app_pane_new))
        .route("/api/app/pane/close", post(app_pane_close))
        .route("/api/push/status", get(push_status))
        .route("/api/push/subscribe", post(push_subscribe))
        .route("/api/push/unsubscribe", post(push_unsubscribe))
        .route("/api/push/prefs", post(push_prefs))
        .route("/api/push/test", post(push_test))
        .route("/api/events", get(events_ws))
        .route("/api/attach", get(attach_ws))
        .fallback(static_asset)
        .layer(axum::middleware::from_fn(security_headers))
        .with_state(state)
}

async fn security_headers(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let mut response = next.run(req).await;
    let headers = response.headers_mut();
    headers.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    headers.insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    headers.insert("x-frame-options", HeaderValue::from_static("DENY"));
    headers.insert("content-security-policy", HeaderValue::from_static(CONTENT_SECURITY_POLICY));
    response
}

fn split_host_port(authority: &str) -> (&str, Option<u16>) {
    if let Some(rest) = authority.strip_prefix('[')
        && let Some((host, tail)) = rest.split_once(']')
    {
        let port = tail.strip_prefix(':').and_then(|p| p.parse().ok());
        return (host, port);
    }
    match authority.rsplit_once(':') {
        Some((host, port)) => match port.parse() {
            Ok(port) => (host, Some(port)),
            Err(_) => (authority, None),
        },
        None => (authority, None),
    }
}

fn normalized_host(host: &str) -> &str {
    host.trim_start_matches('[').trim_end_matches(']')
}

/// Browser WebSocket handshakes always carry `Origin`; require it to match the
/// request `Host`. Requests without `Origin` (the relay tunnel and other
/// non-browser clients) pass through and are still gated by token auth.
fn ws_origin_allowed(headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get(ORIGIN) else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    let origin = origin.trim();
    if origin.is_empty() || origin.eq_ignore_ascii_case("null") {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(origin) else {
        return false;
    };
    let Some(origin_host) = url.host_str() else {
        return false;
    };
    let origin_port = url.port_or_known_default();
    let Some(host_header) = headers.get(HOST).and_then(|v| v.to_str().ok()) else {
        return false;
    };
    let (host, port) = split_host_port(host_header.trim());
    if !normalized_host(host).eq_ignore_ascii_case(normalized_host(origin_host)) {
        return false;
    }
    // When Host omits a port, fall back to the origin's scheme default port.
    port.or(origin_port) == origin_port
}

async fn health(State(st): State<AppState>) -> Json<Value> {
    Json(json!({
        "ok": true,
        "version": env!("CARGO_PKG_VERSION"),
        "pid": std::process::id(),
        "connections": st.connections.load(Ordering::Relaxed),
        "relay_connected": st.relay.is_connected(),
    }))
}

fn error_response(status: StatusCode, error: ApiError) -> Response {
    (status, Json(json!({"error": error}))).into_response()
}

fn token_from_headers(headers: &HeaderMap) -> Option<String> {
    if let Some(auth) = headers.get(axum::http::header::AUTHORIZATION).and_then(|v| v.to_str().ok())
        && let Some(token) = auth.strip_prefix("Bearer ").map(str::trim).filter(|t| !t.is_empty())
    {
        return Some(token.to_string());
    }
    let cookies = headers.get_all(COOKIE);
    for cookie in cookies.iter().filter_map(|v| v.to_str().ok()) {
        for part in cookie.split(';') {
            if let Some(value) = part.trim().strip_prefix("hp_token=")
                && !value.is_empty()
            {
                return Some(value.to_string());
            }
        }
    }
    None
}

async fn authenticate(st: &AppState, headers: &HeaderMap) -> Result<state::DeviceView, Response> {
    let Some(token) = token_from_headers(headers) else {
        return Err(error_response(
            StatusCode::UNAUTHORIZED,
            ApiError::new("unauthorized", "pair this device first", "scan the QR code from Herdr"),
        ));
    };
    let state_dir = st.state_dir.clone();
    let now = state::now_ms();
    let lookup = tokio::task::spawn_blocking(move || state::find_token(&state_dir, &token, now)).await;
    match lookup {
        Ok(Ok(Some(device))) => Ok(device),
        Ok(Ok(None)) => Err(error_response(
            StatusCode::UNAUTHORIZED,
            ApiError::new("unauthorized", "this device is not paired or was revoked", "pair again from Herdr"),
        )),
        Ok(Err(err)) => Err(error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string()))),
        Err(err) => Err(error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string()))),
    }
}

async fn me(State(st): State<AppState>, headers: HeaderMap) -> Response {
    match authenticate(&st, &headers).await {
        Ok(device) => Json(json!({
            "authenticated": true,
            "device": device,
            "bridge": {
                "version": env!("CARGO_PKG_VERSION"),
                "base_url": st.current_public_url(),
                "uptime_s": st.started.elapsed().as_secs(),
            }
        }))
        .into_response(),
        Err(response) => response,
    }
}

#[derive(Deserialize)]
struct PairRequest {
    code: String,
    #[serde(default)]
    name: Option<String>,
}

async fn pair(State(st): State<AppState>, headers: HeaderMap, Json(req): Json<PairRequest>) -> Response {
    if !st.check_pair_rate_limit() {
        return error_response(
            StatusCode::TOO_MANY_REQUESTS,
            ApiError::new("rate_limited", "too many pairing attempts; try again in a minute", ""),
        );
    }
    let state_dir = st.state_dir.clone();
    let code = req.code;
    let name = req.name;
    let now = state::now_ms();
    let ttl_ms = st.config.device_ttl_ms();
    let outcome = match tokio::task::spawn_blocking(move || {
        state::pair_device_with_ttl(&state_dir, &code, name.as_deref(), now, ttl_ms)
    })
    .await
    {
        Ok(Ok(outcome)) => outcome,
        Ok(Err(err)) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
        Err(err) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
    };
    match outcome {
        Ok(device) => {
            let forwarded_https = headers
                .get("x-forwarded-proto")
                .and_then(|v| v.to_str().ok())
                .is_some_and(|v| v.split(',').next().unwrap_or("").trim().eq_ignore_ascii_case("https"));
            let public_url = st.current_public_url();
            let through_public_host = headers
                .get(axum::http::header::HOST)
                .and_then(|v| v.to_str().ok())
                .zip(config::https_host(&public_url))
                .is_some_and(|(host, public)| host.eq_ignore_ascii_case(public));
            // A LAN HTTP origin must get a non-Secure cookie even when a tunnel/public_url is HTTPS.
            let secure = forwarded_https || (config::url_is_https(&public_url) && through_public_host);
            let mut cookie = format!("hp_token={}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000", device.token);
            if secure {
                cookie.push_str("; Secure");
            }
            let mut response = Json(json!({
                "device": state::DeviceView::from(&device),
            }))
            .into_response();
            if let Ok(value) = HeaderValue::from_str(&cookie) {
                response.headers_mut().insert(SET_COOKIE, value);
            }
            response
        }
        Err(err) => error_response(
            StatusCode::BAD_REQUEST,
            ApiError::new("invalid_code", err.to_string(), "create a new pairing code in Herdr"),
        ),
    }
}

#[derive(Deserialize)]
struct RpcRequest {
    method: String,
    #[serde(default)]
    params: Value,
}

async fn rpc(State(st): State<AppState>, headers: HeaderMap, Json(req): Json<RpcRequest>) -> Response {
    if let Err(response) = authenticate(&st, &headers).await {
        return response;
    }
    if !core::allowed_method(&req.method) {
        return error_response(
            StatusCode::FORBIDDEN,
            ApiError::new("denied", format!("method {:?} is not allowed from the phone", req.method), ""),
        );
    }
    let mut params = if req.params.is_null() { json!({}) } else { req.params };
    if req.method == "terminal.run" {
        app::resolve_run_params(&mut params);
    }
    match core::call(&st.config, &req.method, params).await {
        Ok(result) => Json(result).into_response(),
        Err(err) => {
            let status = match err.kind.as_str() {
                "not_found" => StatusCode::NOT_FOUND,
                "invalid_params" | "needs_target" => StatusCode::BAD_REQUEST,
                "denied" | "refused" => StatusCode::FORBIDDEN,
                "unavailable" | "needs_update" | "config" | "needs_framed" => StatusCode::SERVICE_UNAVAILABLE,
                "conflict" | "blocked" | "status_mismatch" => StatusCode::CONFLICT,
                _ => StatusCode::BAD_GATEWAY,
            };
            error_response(status, err)
        }
    }
}

fn push_status_json(public_key: &str, subs: &[PushSubscription], prefs: PushPrefs) -> Value {
    let endpoints: Vec<&str> = subs.iter().map(|s| s.endpoint.as_str()).collect();
    json!({
        "public_key": public_key,
        "subscribed": !subs.is_empty(),
        "endpoints": endpoints,
        "prefs": prefs,
    })
}

async fn push_status(State(st): State<AppState>, headers: HeaderMap) -> Response {
    let device = match authenticate(&st, &headers).await {
        Ok(device) => device,
        Err(response) => return response,
    };
    let vapid = match st.push.ensure_vapid().await {
        Ok(v) => v,
        Err(err) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
    };
    let dir = st.state_dir.clone();
    let id = device.id;
    match tokio::task::spawn_blocking(move || state::device_push_status(&dir, &id)).await {
        Ok(Ok(Some((subs, prefs)))) => Json(push_status_json(&vapid.public_key, &subs, prefs)).into_response(),
        Ok(Ok(None)) => error_response(
            StatusCode::UNAUTHORIZED,
            ApiError::new("unauthorized", "this device is not paired or was revoked", "pair again from Herdr"),
        ),
        Ok(Err(err)) => error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
        Err(err) => error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
    }
}

#[derive(Deserialize)]
struct PushSubscribeKeys {
    p256dh: String,
    auth: String,
}

#[derive(Deserialize)]
struct PushSubscribeRequest {
    endpoint: String,
    keys: PushSubscribeKeys,
    #[serde(default)]
    prefs: Option<PushPrefs>,
}

async fn push_subscribe(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<PushSubscribeRequest>,
) -> Response {
    let device = match authenticate(&st, &headers).await {
        Ok(device) => device,
        Err(response) => return response,
    };
    let vapid = match st.push.ensure_vapid().await {
        Ok(v) => v,
        Err(err) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
    };
    let sub = PushSubscription {
        endpoint: req.endpoint,
        p256dh: req.keys.p256dh,
        auth: req.keys.auth,
        created_ms: state::now_ms(),
    };
    if let Err(err) = state::validate_push_subscription(&sub) {
        return error_response(StatusCode::BAD_REQUEST, ApiError::new("invalid_params", err.to_string(), ""));
    }
    let dir = st.state_dir.clone();
    let id = device.id;
    let prefs = req.prefs;
    match tokio::task::spawn_blocking(move || state::upsert_push_subscription(&dir, &id, sub, prefs)).await {
        Ok(Ok(Some((subs, prefs)))) => Json(push_status_json(&vapid.public_key, &subs, prefs)).into_response(),
        Ok(Ok(None)) => error_response(
            StatusCode::UNAUTHORIZED,
            ApiError::new("unauthorized", "this device is not paired or was revoked", "pair again from Herdr"),
        ),
        Ok(Err(err)) => error_response(StatusCode::BAD_REQUEST, ApiError::new("invalid_params", err.to_string(), "")),
        Err(err) => error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
    }
}

#[derive(Deserialize, Default)]
struct PushUnsubscribeRequest {
    #[serde(default)]
    endpoint: Option<String>,
}

async fn push_unsubscribe(
    State(st): State<AppState>,
    headers: HeaderMap,
    body: Option<Json<PushUnsubscribeRequest>>,
) -> Response {
    let device = match authenticate(&st, &headers).await {
        Ok(device) => device,
        Err(response) => return response,
    };
    let vapid = match st.push.ensure_vapid().await {
        Ok(v) => v,
        Err(err) => return error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
    };
    let endpoint = body.and_then(|Json(req)| req.endpoint);
    let dir = st.state_dir.clone();
    let id = device.id;
    match tokio::task::spawn_blocking(move || state::remove_push_subscription(&dir, &id, endpoint.as_deref())).await {
        Ok(Ok(Some((subs, prefs)))) => Json(push_status_json(&vapid.public_key, &subs, prefs)).into_response(),
        Ok(Ok(None)) => error_response(
            StatusCode::UNAUTHORIZED,
            ApiError::new("unauthorized", "this device is not paired or was revoked", "pair again from Herdr"),
        ),
        Ok(Err(err)) => error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
        Err(err) => error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
    }
}

async fn push_prefs(State(st): State<AppState>, headers: HeaderMap, Json(prefs): Json<PushPrefs>) -> Response {
    let device = match authenticate(&st, &headers).await {
        Ok(device) => device,
        Err(response) => return response,
    };
    let dir = st.state_dir.clone();
    let id = device.id;
    match tokio::task::spawn_blocking(move || state::update_push_prefs(&dir, &id, prefs)).await {
        Ok(Ok(Some(prefs))) => Json(json!({ "prefs": prefs })).into_response(),
        Ok(Ok(None)) => error_response(
            StatusCode::UNAUTHORIZED,
            ApiError::new("unauthorized", "this device is not paired or was revoked", "pair again from Herdr"),
        ),
        Ok(Err(err)) => error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
        Err(err) => error_response(StatusCode::INTERNAL_SERVER_ERROR, ApiError::internal(err.to_string())),
    }
}

async fn push_test(State(st): State<AppState>, headers: HeaderMap) -> Response {
    let device = match authenticate(&st, &headers).await {
        Ok(device) => device,
        Err(response) => return response,
    };
    match st.push.send_test(&device.id).await {
        Ok(summary) => Json(summary).into_response(),
        Err(err) => error_response(StatusCode::BAD_GATEWAY, ApiError::internal(err.to_string())),
    }
}

fn app_error_status(err: &ApiError) -> StatusCode {
    match err.kind.as_str() {
        "invalid" => StatusCode::BAD_REQUEST,
        "unavailable" | "unsupported" => StatusCode::SERVICE_UNAVAILABLE,
        "app_error" => StatusCode::UNPROCESSABLE_ENTITY,
        _ => StatusCode::BAD_GATEWAY,
    }
}

async fn app_spaces(State(st): State<AppState>, headers: HeaderMap) -> Response {
    if let Err(response) = authenticate(&st, &headers).await {
        return response;
    }
    Json(app::list_spaces().await).into_response()
}

async fn app_space_new(State(st): State<AppState>, headers: HeaderMap, Json(req): Json<SpaceNewRequest>) -> Response {
    if let Err(response) = authenticate(&st, &headers).await {
        return response;
    }
    match app::space_new(req).await {
        Ok(result) => Json(result).into_response(),
        Err(err) => error_response(app_error_status(&err), err),
    }
}

async fn app_space_close(
    State(st): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<SpaceCloseRequest>,
) -> Response {
    if let Err(response) = authenticate(&st, &headers).await {
        return response;
    }
    match app::space_close(req).await {
        Ok(result) => Json(result).into_response(),
        Err(err) => error_response(app_error_status(&err), err),
    }
}

async fn app_pane_new(State(st): State<AppState>, headers: HeaderMap, Json(req): Json<PaneNewRequest>) -> Response {
    if let Err(response) = authenticate(&st, &headers).await {
        return response;
    }
    match app::pane_new(req).await {
        Ok(result) => Json(result).into_response(),
        Err(err) => error_response(app_error_status(&err), err),
    }
}

async fn app_pane_close(State(st): State<AppState>, headers: HeaderMap, Json(req): Json<PaneCloseRequest>) -> Response {
    if let Err(response) = authenticate(&st, &headers).await {
        return response;
    }
    match app::pane_close(req).await {
        Ok(result) => Json(result).into_response(),
        Err(err) => error_response(app_error_status(&err), err),
    }
}

struct ConnectionGuard(Arc<AtomicUsize>);

impl ConnectionGuard {
    fn new(counter: Arc<AtomicUsize>) -> Self {
        counter.fetch_add(1, Ordering::Relaxed);
        ConnectionGuard(counter)
    }
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::Relaxed);
    }
}

fn state_mtime(dir: &Path) -> Option<SystemTime> {
    std::fs::metadata(state::state_file(dir)).ok()?.modified().ok()
}

async fn device_still_valid(state_dir: &Arc<PathBuf>, device_id: &str, last_mtime: &mut Option<SystemTime>) -> bool {
    let mtime = state_mtime(state_dir);
    if mtime == *last_mtime {
        return true;
    }
    *last_mtime = mtime;
    let dir = state_dir.clone();
    let id = device_id.to_string();
    match tokio::task::spawn_blocking(move || state::has_device(&dir, &id)).await {
        Ok(Ok(valid)) => valid,
        Ok(Err(err)) => {
            eprintln!("herdr-bridge: revocation check failed for device {device_id}: {err:#}");
            false
        }
        Err(err) => {
            eprintln!("herdr-bridge: revocation check task failed for device {device_id}: {err}");
            false
        }
    }
}

async fn events_ws(State(st): State<AppState>, headers: HeaderMap, ws: WebSocketUpgrade) -> Result<Response, Response> {
    if !ws_origin_allowed(&headers) {
        return Err(error_response(
            StatusCode::FORBIDDEN,
            ApiError::new("forbidden", "cross-origin WebSocket requests are not allowed", ""),
        ));
    }
    let device = authenticate(&st, &headers).await?;
    Ok(ws.max_message_size(64 * 1024).on_upgrade(move |socket| async move {
        let _guard = ConnectionGuard::new(st.connections.clone());
        run_events(socket, st, device.id).await;
    }))
}

async fn run_events(socket: WebSocket, st: AppState, device_id: String) {
    let visibility_guard = st.visibility.register(&device_id, true);
    let (result, mut reader) = match core::subscribe_events(&st.config, json!({})).await {
        Ok(pair) => pair,
        Err(err) => {
            send_ws_error(socket, &err).await;
            return;
        }
    };
    let (mut ws_tx, mut ws_rx) = socket.split();
    let initial = json!({
        "type": "snapshot",
        "seq": result["seq"],
        "terminals": result["terminals"],
    });
    if ws_tx.send(Message::Text(initial.to_string().into())).await.is_err() {
        return;
    }
    let (tx, mut rx) = tokio::sync::mpsc::channel::<String>(256);
    let reader_task = tokio::spawn(async move {
        loop {
            let mut line = String::new();
            match tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut line).await {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let line = line.trim().to_string();
                    if line.is_empty() {
                        continue;
                    }
                    if tx.send(line).await.is_err() {
                        break;
                    }
                }
            }
        }
    });
    let mut heartbeat = tokio::time::interval(WS_HEARTBEAT_INTERVAL);
    heartbeat.tick().await;
    let mut revoke_check = tokio::time::interval(REVOCATION_CHECK_INTERVAL);
    revoke_check.tick().await;
    let mut last_mtime = state_mtime(&st.state_dir);

    loop {
        tokio::select! {
            line = rx.recv() => match line {
                Some(line) => {
                    if ws_tx.send(Message::Text(line.into())).await.is_err() {
                        break;
                    }
                }
                None => break,
            },
            _ = heartbeat.tick() => {
                if ws_tx.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            },
            _ = revoke_check.tick() => {
                if !device_still_valid(&st.state_dir, &device_id, &mut last_mtime).await {
                    let err = ApiError::new("unauthorized", "this device was revoked", "pair again from Herdr");
                    let _ = ws_tx.send(Message::Text(json!({"type": "error", "error": err}).to_string().into())).await;
                    break;
                }
            },
            msg = ws_rx.next() => match msg {
                None | Some(Ok(Message::Close(_))) | Some(Err(_)) => break,
                Some(Ok(Message::Text(text))) => {
                    if let Ok(value) = serde_json::from_str::<Value>(&text)
                        && value.get("type").and_then(Value::as_str) == Some("visibility")
                        && let Some(visible) = value.get("visible").and_then(Value::as_bool)
                    {
                        visibility_guard.set_visible(visible);
                    }
                }
                Some(Ok(_)) => {}
            }
        }
    }
    reader_task.abort();
    let _ = ws_tx.close().await;
}

async fn send_ws_error(mut socket: WebSocket, err: &ApiError) {
    let message = json!({"type": "error", "error": err});
    let _ = socket.send(Message::Text(message.to_string().into())).await;
    let _ = socket.close().await;
}

#[derive(Debug, Deserialize)]
struct AttachQuery {
    terminal: String,
    #[serde(default = "default_cols")]
    cols: u16,
    #[serde(default = "default_rows")]
    rows: u16,
    #[serde(default)]
    history: usize,
    #[serde(default)]
    observe: bool,
}

fn default_cols() -> u16 {
    80
}

fn default_rows() -> u16 {
    24
}

async fn attach_ws(
    State(st): State<AppState>,
    headers: HeaderMap,
    Query(query): Query<AttachQuery>,
    ws: WebSocketUpgrade,
) -> Result<Response, Response> {
    if !ws_origin_allowed(&headers) {
        return Err(error_response(
            StatusCode::FORBIDDEN,
            ApiError::new("forbidden", "cross-origin WebSocket requests are not allowed", ""),
        ));
    }
    let device = authenticate(&st, &headers).await?;
    Ok(ws.max_message_size(core::MAX_PAYLOAD + 1).on_upgrade(move |socket| async move {
        let _guard = ConnectionGuard::new(st.connections.clone());
        run_attach(socket, st, query, device.id).await;
    }))
}

async fn run_attach(mut socket: WebSocket, st: AppState, query: AttachQuery, device_id: String) {
    let cols = query.cols.clamp(1, 1000);
    let rows = query.rows.clamp(1, 1000);
    let params = json!({
        "terminal": query.terminal,
        "observe": query.observe,
        "history": query.history,
        "cols": cols,
        "rows": rows,
        "display": {},
        "size_control": true,
        "resize_notifications": false,
    });
    let attach = match core::open_attach(&st.config, params).await {
        Ok(attach) => attach,
        Err(err) => {
            send_ws_error(socket, &err).await;
            return;
        }
    };
    let ready = json!({
        "type": "ready",
        "channel": attach.channel,
        "terminal": attach.result["terminal"],
        "size_control": attach.result["size_control"],
        "automatic_input": attach.result["automatic_input"],
    });
    if socket.send(Message::Text(ready.to_string().into())).await.is_err() {
        return;
    }
    for frame in attach.early {
        if frame.channel == attach.channel {
            if !send_binary(&mut socket, &frame).await {
                return;
            }
            if frame.kind == core::CLOSE {
                let _ = socket.close().await;
                return;
            }
        }
    }
    let (mut ws_tx, mut ws_rx) = socket.split();
    let mut core_rx = attach.rx;
    let mut core_tx = attach.tx;
    let channel = attach.channel;

    let mut heartbeat = tokio::time::interval(WS_HEARTBEAT_INTERVAL);
    heartbeat.tick().await;
    let mut revoke_check = tokio::time::interval(REVOCATION_CHECK_INTERVAL);
    revoke_check.tick().await;
    let mut last_mtime = state_mtime(&st.state_dir);

    loop {
        tokio::select! {
            frame = core::read_frame(&mut core_rx) => {
                let frame = match frame {
                    Ok(Some(frame)) => frame,
                    _ => break,
                };
                if frame.channel != channel {
                    continue;
                }
                let mut data = Vec::with_capacity(1 + frame.payload.len());
                data.push(frame.kind);
                data.extend_from_slice(&frame.payload);
                if ws_tx.send(Message::Binary(data.into())).await.is_err() {
                    break;
                }
                if frame.kind == core::CLOSE {
                    break;
                }
            }
            _ = heartbeat.tick() => {
                if ws_tx.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
            _ = revoke_check.tick() => {
                if !device_still_valid(&st.state_dir, &device_id, &mut last_mtime).await {
                    let err = ApiError::new("unauthorized", "this device was revoked", "pair again from Herdr");
                    let _ = ws_tx.send(Message::Text(json!({"type": "error", "error": err}).to_string().into())).await;
                    break;
                }
            }
            msg = ws_rx.next() => match msg {
                Some(Ok(Message::Binary(data))) => {
                    if data.is_empty() {
                        continue;
                    }
                    let kind = data[0];
                    let payload = &data[1..];
                    if payload.len() > core::MAX_PAYLOAD {
                        break;
                    }
                    let allowed = matches!(
                        kind,
                        core::DATA
                            | core::CREDIT
                            | core::CLOSE
                            | core::RESIZE
                            | core::FOCUS
                            | core::FACTS
                            | core::AUTOMATIC_INPUT
                    );
                    if !allowed {
                        continue;
                    }
                    if tokio::io::AsyncWriteExt::write_all(&mut core_tx, &core::encode(channel, kind, payload))
                        .await
                        .is_err()
                    {
                        break;
                    }
                    if kind == core::CLOSE {
                        break;
                    }
                }
                None | Some(Ok(Message::Close(_))) | Some(Err(_)) => break,
                Some(Ok(_)) => {}
            }
        }
    }
    let _ = ws_tx.close().await;
}

async fn send_binary(socket: &mut WebSocket, frame: &Frame) -> bool {
    let mut data = Vec::with_capacity(1 + frame.payload.len());
    data.push(frame.kind);
    data.extend_from_slice(&frame.payload);
    socket.send(Message::Binary(data.into())).await.is_ok()
}

async fn static_asset(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path == "api" || path.starts_with("api/") {
        return error_response(StatusCode::NOT_FOUND, ApiError::new("not_found", "unknown API route", ""));
    }
    let candidate = if path.is_empty() { "index.html".to_string() } else { path.to_string() };
    // Client-side routes may contain dots (e.g. `/terminal/pane.1`), so match them explicitly.
    let is_app_route = path.is_empty() || path == "pair" || path == "push" || path.starts_with("terminal/");
    let (served, file) = match Assets::get(&candidate) {
        Some(file) => (candidate.as_str(), file),
        None if is_app_route || !candidate.contains('.') => match Assets::get("index.html") {
            Some(file) => ("index.html", file),
            None => return error_response(StatusCode::NOT_FOUND, ApiError::new("not_found", "file not found", "")),
        },
        None => return error_response(StatusCode::NOT_FOUND, ApiError::new("not_found", "file not found", "")),
    };
    let mime = content_type(served);
    let cache = if served.starts_with("assets/") {
        "public, max-age=31536000, immutable"
    } else {
        "no-store, no-cache, must-revalidate"
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(CONTENT_TYPE, mime)
        .header(CACHE_CONTROL, cache)
        .body(Body::from(file.data.into_owned()))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn content_type(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("");
    match ext {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

pub enum ServeOutcome {
    Exited,
    Restart(PathBuf),
}

pub async fn serve(config: Config, state_dir: PathBuf, managed: bool) -> anyhow::Result<ServeOutcome> {
    let addr = config.listen_addr()?;
    let listener = tokio::net::TcpListener::bind(addr).await?;
    let lan_url = config.lan_url();
    let public_url = config.resolved_public_url();
    let app_state = AppState::new(config, state_dir);
    let auto_update_enabled = managed && app_state.config.auto_update_enabled();
    if let Err(err) = app_state.push.ensure_vapid().await {
        eprintln!("herdr-bridge: failed to initialize VAPID keys: {err:#}");
    }
    let restart_notify = Arc::new(tokio::sync::Notify::new());
    let restart_path: Arc<Mutex<Option<PathBuf>>> = Arc::new(Mutex::new(None));
    let update_task = if auto_update_enabled {
        match std::env::current_exe().context("locate herdr-bridge executable") {
            Ok(exe) => {
                let notify = restart_notify.clone();
                let slot = restart_path.clone();
                Some(tokio::spawn(async move {
                    update::auto_update_loop(exe, notify, slot).await;
                }))
            }
            Err(err) => {
                eprintln!("herdr-bridge: auto-update disabled: {err:#}");
                None
            }
        }
    } else {
        None
    };
    let watcher_task = tokio::spawn(push::run_watcher(app_state.push.clone()));
    let relay_task =
        tokio::spawn(relay::run_relay(app_state.config.clone(), app_state.state_dir.clone(), app_state.relay.clone()));
    let app = router(app_state);
    println!("herdr-bridge listening on http://{addr}");
    if let Some(lan) = lan_url {
        println!("LAN URL: {lan}");
    }
    if let Some((url, source)) = public_url {
        println!("public URL: {url} ({source})");
    }
    let mut serve_fut =
        Box::pin(async move { axum::serve(listener, app).with_graceful_shutdown(shutdown_signal()).await });
    let mut restart_exe: Option<PathBuf> = None;
    let serve_result = if update_task.is_some() {
        tokio::select! {
            result = &mut serve_fut => result,
            _ = restart_notify.notified() => {
                restart_exe = restart_path.lock().ok().and_then(|mut slot| slot.take());
                Ok(())
            }
        }
    } else {
        serve_fut.await
    };
    if let Some(task) = update_task {
        task.abort();
    }
    relay_task.abort();
    watcher_task.abort();
    serve_result?;
    Ok(match restart_exe {
        Some(exe) => ServeOutcome::Restart(exe),
        None => ServeOutcome::Exited,
    })
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = async {
                if let Some(signal) = term.as_mut() {
                    signal.recv().await;
                } else {
                    std::future::pending::<()>().await;
                }
            } => {}
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn spawn_test_server(config: Config) -> (std::net::SocketAddr, PathBuf) {
        let dir = std::env::temp_dir().join(format!("herdr-pwa-srv-{}-{}", std::process::id(), state::random_hex(4)));
        std::fs::create_dir_all(&dir).unwrap();
        let app = router(AppState::new(config, dir.clone()));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (addr, dir)
    }

    async fn http_request(addr: std::net::SocketAddr, raw: &str) -> (u16, String, String) {
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        stream.write_all(raw.as_bytes()).await.unwrap();
        let mut buf = Vec::new();
        stream.read_to_end(&mut buf).await.unwrap();
        let text = String::from_utf8_lossy(&buf).into_owned();
        let (head, body) = text.split_once("\r\n\r\n").unwrap();
        let status: u16 = head.lines().next().unwrap().split_whitespace().nth(1).unwrap().parse().unwrap();
        (status, head.to_string(), body.to_string())
    }

    #[test]
    fn ws_origin_must_match_host_when_present() {
        let mut lan = HeaderMap::new();
        assert!(ws_origin_allowed(&lan), "no Origin (relay / non-browser client) is allowed");
        lan.insert(HOST, HeaderValue::from_static("192.168.1.10:8787"));
        lan.insert(ORIGIN, HeaderValue::from_static("http://192.168.1.10:8787"));
        assert!(ws_origin_allowed(&lan));
        lan.insert(ORIGIN, HeaderValue::from_static("https://evil.example"));
        assert!(!ws_origin_allowed(&lan));
        lan.insert(ORIGIN, HeaderValue::from_static("http://192.168.1.10:9999"));
        assert!(!ws_origin_allowed(&lan));
        lan.insert(ORIGIN, HeaderValue::from_static("null"));
        assert!(!ws_origin_allowed(&lan));

        // HTTPS tunnel with the default port: Host omits :443.
        let mut tunnel = HeaderMap::new();
        tunnel.insert(HOST, HeaderValue::from_static("herdr.example.com"));
        tunnel.insert(ORIGIN, HeaderValue::from_static("https://herdr.example.com"));
        assert!(ws_origin_allowed(&tunnel));

        let mut v6 = HeaderMap::new();
        v6.insert(HOST, HeaderValue::from_static("[::1]:8787"));
        v6.insert(ORIGIN, HeaderValue::from_static("http://[::1]:8787"));
        assert!(ws_origin_allowed(&v6));
    }

    #[tokio::test]
    async fn pair_cookie_secure_flag_matches_origin_and_rpc_enforces_allowlist() {
        let cfg = Config { public_url: "https://herdr.example.com".into(), ..Config::default() };
        let (addr, dir) = spawn_test_server(cfg).await;

        // Health endpoint works unauthenticated.
        let (status, _, body) =
            http_request(addr, "GET /api/health HTTP/1.1\r\nHost: 192.168.1.10:8787\r\nConnection: close\r\n\r\n")
                .await;
        assert_eq!(status, 200);
        assert!(body.contains("\"ok\":true"));

        // Pair over LAN HTTP -> cookie must NOT have Secure.
        let pairing = state::current_or_new_pairing(&dir, true, state::now_ms()).unwrap();
        let payload = json!({"code": pairing.code, "name": "LAN Phone"}).to_string();
        let req = format!(
            "POST /api/pair HTTP/1.1\r\nHost: 192.168.1.10:8787\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            payload.len(),
            payload
        );
        let (status, head, body) = http_request(addr, &req).await;
        assert_eq!(status, 200);
        assert!(!body.contains("\"token\""));
        let set_cookie = head.lines().find(|l| l.to_ascii_lowercase().starts_with("set-cookie:")).unwrap();
        assert!(set_cookie.contains("HttpOnly"));
        assert!(!set_cookie.contains("Secure"));
        let cookie_pair = set_cookie.split(':').nth(1).unwrap().trim().split(';').next().unwrap();

        // /api/me succeeds with paired cookie.
        let req = format!(
            "GET /api/me HTTP/1.1\r\nHost: 192.168.1.10:8787\r\nCookie: {cookie_pair}\r\nConnection: close\r\n\r\n"
        );
        let (status, _, _) = http_request(addr, &req).await;
        assert_eq!(status, 200);

        // Disallowed RPC method returns 403.
        let rpc_body = json!({"method": "server.stop", "params": {}}).to_string();
        let req = format!(
            "POST /api/rpc HTTP/1.1\r\nHost: 192.168.1.10:8787\r\nCookie: {cookie_pair}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            rpc_body.len(),
            rpc_body
        );
        let (status, _, _) = http_request(addr, &req).await;
        assert_eq!(status, 403);

        // Pair over HTTPS tunnel -> cookie MUST have Secure.
        let pairing2 = state::current_or_new_pairing(&dir, true, state::now_ms()).unwrap();
        let payload2 = json!({"code": pairing2.code, "name": "Tunnel Phone"}).to_string();
        let req = format!(
            "POST /api/pair HTTP/1.1\r\nHost: herdr.example.com\r\nX-Forwarded-Proto: https\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            payload2.len(),
            payload2
        );
        let (status, head, _) = http_request(addr, &req).await;
        assert_eq!(status, 200);
        let set_cookie = head.lines().find(|l| l.to_ascii_lowercase().starts_with("set-cookie:")).unwrap();
        assert!(set_cookie.contains("; Secure"));

        // Unknown API route returns 404 JSON.
        let (status, _, _) =
            http_request(addr, "GET /api/nope HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert_eq!(status, 404);

        // Static responses carry hardening headers.
        let (status, head, _) =
            http_request(addr, "GET / HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n").await;
        assert_eq!(status, 200);
        let lower = head.to_ascii_lowercase();
        assert!(lower.contains("x-content-type-options: nosniff"));
        assert!(lower.contains("referrer-policy: no-referrer"));
        assert!(lower.contains("x-frame-options: deny"));
        assert!(lower.contains("content-security-policy:") && lower.contains("frame-ancestors 'none'"));

        // Push status, subscribe, prefs, and unsubscribe work for authenticated device.
        let req = format!(
            "GET /api/push/status HTTP/1.1\r\nHost: 192.168.1.10:8787\r\nCookie: {cookie_pair}\r\nConnection: close\r\n\r\n"
        );
        let (status, _, body) = http_request(addr, &req).await;
        assert_eq!(status, 200);
        let push_status_val: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(push_status_val["subscribed"], Value::Bool(false));
        assert!(push_status_val["public_key"].as_str().is_some_and(|s| s.len() > 80));

        use base64::Engine;
        use p256::elliptic_curve::sec1::ToEncodedPoint;
        let ua = p256::SecretKey::random(&mut rand::thread_rng());
        let p256dh =
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(ua.public_key().to_encoded_point(false).as_bytes());
        let auth = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([3u8; 16]);
        let sub_body = json!({
            "endpoint": "https://web.push.apple.com/mock-endpoint",
            "keys": { "p256dh": p256dh, "auth": auth },
        })
        .to_string();
        let req = format!(
            "POST /api/push/subscribe HTTP/1.1\r\nHost: 192.168.1.10:8787\r\nCookie: {cookie_pair}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            sub_body.len(),
            sub_body
        );
        let (status, _, body) = http_request(addr, &req).await;
        assert_eq!(status, 200);
        let sub_val: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(sub_val["subscribed"], Value::Bool(true));

        let prefs_body = json!({"blocked": true, "done": false, "error": true, "finished": true}).to_string();
        let req = format!(
            "POST /api/push/prefs HTTP/1.1\r\nHost: 192.168.1.10:8787\r\nCookie: {cookie_pair}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            prefs_body.len(),
            prefs_body
        );
        let (status, _, body) = http_request(addr, &req).await;
        assert_eq!(status, 200);
        let prefs_val: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(prefs_val["prefs"]["done"], Value::Bool(false));
        assert_eq!(prefs_val["prefs"]["finished"], Value::Bool(true));

        let unsub_body = json!({"endpoint": "https://web.push.apple.com/mock-endpoint"}).to_string();
        let req = format!(
            "POST /api/push/unsubscribe HTTP/1.1\r\nHost: 192.168.1.10:8787\r\nCookie: {cookie_pair}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            unsub_body.len(),
            unsub_body
        );
        let (status, _, body) = http_request(addr, &req).await;
        assert_eq!(status, 200);
        let unsub_val: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(unsub_val["subscribed"], Value::Bool(false));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
