//! Web Push (RFC 8291 aes128gcm + RFC 8292 VAPID), foreground visibility
//! tracking, and the persistent `herdr-core` event watcher that dispatches
//! notifications to subscribed devices.

use crate::app;
use crate::config::Config;
use crate::core;
use crate::state::{self, PushPrefs, PushSubscription, VapidKeys};
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes128Gcm, Nonce};
use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use futures_util::future::join_all;
use hkdf::Hkdf;
use p256::ecdsa::signature::Signer;
use p256::ecdsa::{Signature, SigningKey};
use p256::elliptic_curve::sec1::ToEncodedPoint;
use p256::{PublicKey, SecretKey};
use rand::RngCore;
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const RECORD_SIZE: u32 = 4096;
const MAX_PLAINTEXT_BYTES: usize = 3500;
const PUSH_HTTP_TIMEOUT: Duration = Duration::from_secs(12);
const DEDUP_WINDOW: Duration = Duration::from_secs(15);
const VAPID_TTL_SECS: u64 = 12 * 3600;
const PUSH_TTL_SECS: u32 = 3600;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PushEventKind {
    Blocked,
    Done,
    Error,
    Finished,
    Test,
}

impl PushEventKind {
    pub fn as_str(self) -> &'static str {
        match self {
            PushEventKind::Blocked => "blocked",
            PushEventKind::Done => "done",
            PushEventKind::Error => "error",
            PushEventKind::Finished => "finished",
            PushEventKind::Test => "test",
        }
    }

    pub fn urgency(self) -> &'static str {
        match self {
            PushEventKind::Blocked | PushEventKind::Error | PushEventKind::Test => "high",
            PushEventKind::Done | PushEventKind::Finished => "normal",
        }
    }

    pub fn matches_prefs(self, prefs: PushPrefs) -> bool {
        match self {
            PushEventKind::Blocked => prefs.blocked,
            PushEventKind::Done => prefs.done,
            PushEventKind::Error => prefs.error,
            PushEventKind::Finished => prefs.finished,
            PushEventKind::Test => true,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct PushNotification {
    pub title: String,
    pub body: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    pub kind: &'static str,
    pub tag: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub badge: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeliverySummary {
    pub sent: usize,
    pub failed: usize,
    pub pruned: usize,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<String>,
}

/// Tracks which paired devices currently have a visible PWA window connected
/// over `/api/events` so automatic pushes are silenced while the user is actively
/// looking at the app on that device.
#[derive(Clone, Default)]
pub struct VisibilityTracker {
    next_id: Arc<AtomicU64>,
    visible: Arc<Mutex<HashMap<String, HashSet<u64>>>>,
}

pub struct VisibilityGuard {
    tracker: VisibilityTracker,
    device_id: String,
    conn_id: u64,
}

impl VisibilityGuard {
    pub fn set_visible(&self, visible: bool) {
        self.tracker.set_visible(&self.device_id, self.conn_id, visible);
    }
}

impl Drop for VisibilityGuard {
    fn drop(&mut self) {
        self.tracker.set_visible(&self.device_id, self.conn_id, false);
    }
}

impl VisibilityTracker {
    pub fn register(&self, device_id: &str, initially_visible: bool) -> VisibilityGuard {
        let conn_id = self.next_id.fetch_add(1, Ordering::Relaxed) + 1;
        if initially_visible {
            self.set_visible(device_id, conn_id, true);
        }
        VisibilityGuard { tracker: self.clone(), device_id: device_id.to_string(), conn_id }
    }

    fn set_visible(&self, device_id: &str, conn_id: u64, visible: bool) {
        let mut guard = self.visible.lock().unwrap_or_else(|e| e.into_inner());
        if visible {
            guard.entry(device_id.to_string()).or_default().insert(conn_id);
        } else if let Some(set) = guard.get_mut(device_id) {
            set.remove(&conn_id);
            if set.is_empty() {
                guard.remove(device_id);
            }
        }
    }

    pub fn is_visible(&self, device_id: &str) -> bool {
        let guard = self.visible.lock().unwrap_or_else(|e| e.into_inner());
        guard.get(device_id).is_some_and(|set| !set.is_empty())
    }
}

#[derive(Clone)]
pub struct PushService {
    config: Arc<Config>,
    state_dir: Arc<PathBuf>,
    visibility: VisibilityTracker,
    http: reqwest::Client,
}

impl PushService {
    pub fn new(config: Arc<Config>, state_dir: Arc<PathBuf>, visibility: VisibilityTracker) -> Self {
        let http = reqwest::Client::builder()
            .timeout(PUSH_HTTP_TIMEOUT)
            .user_agent(format!("herdr-bridge/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
        PushService { config, state_dir, visibility, http }
    }

    pub async fn ensure_vapid(&self) -> Result<VapidKeys> {
        let dir = self.state_dir.clone();
        tokio::task::spawn_blocking(move || state::ensure_vapid_keys(&dir))
            .await
            .map_err(|e| anyhow!("vapid task failed: {e}"))?
    }

    /// Send a test notification directly to one device (ignores foreground suppression).
    pub async fn send_test(&self, device_id: &str) -> Result<DeliverySummary> {
        let dir = self.state_dir.clone();
        let id = device_id.to_string();
        let subs = tokio::task::spawn_blocking(move || {
            Ok::<_, anyhow::Error>(state::device_push_status(&dir, &id)?.map(|(s, _)| s).unwrap_or_default())
        })
        .await
        .map_err(|e| anyhow!("load subscriptions task failed: {e}"))??;

        if subs.is_empty() {
            return Ok(DeliverySummary {
                sent: 0,
                failed: 0,
                pruned: 0,
                errors: vec!["no active push subscription for this device".into()],
            });
        }

        let payload = PushNotification {
            title: "Herdr · Test notification".into(),
            body: "Push notifications are working on this device.".into(),
            terminal: None,
            kind: PushEventKind::Test.as_str(),
            tag: "herdr:test".into(),
            url: "/".into(),
            badge: None,
        };
        self.deliver_to_subscriptions(&subs, PushEventKind::Test, &payload).await
    }

    /// Dispatch a terminal event notification to all eligible, non-foreground devices.
    pub async fn dispatch_event(&self, kind: PushEventKind, notification: PushNotification) {
        let dir = self.state_dir.clone();
        let targets = match tokio::task::spawn_blocking(move || state::all_push_targets(&dir)).await {
            Ok(Ok(targets)) => targets,
            Ok(Err(err)) => {
                eprintln!("herdr-bridge: push load targets failed: {err:#}");
                return;
            }
            Err(err) => {
                eprintln!("herdr-bridge: push load task failed: {err}");
                return;
            }
        };

        let mut verbose_subs = Vec::new();
        let mut compact_subs = Vec::new();
        for target in targets {
            if !kind.matches_prefs(target.prefs) {
                continue;
            }
            if self.visibility.is_visible(&target.device_id) {
                continue;
            }
            if target.prefs.include_body {
                verbose_subs.extend(target.subscriptions);
            } else {
                compact_subs.extend(target.subscriptions);
            }
        }

        for (subs, include_body) in [(compact_subs, false), (verbose_subs, true)] {
            if subs.is_empty() {
                continue;
            }
            let payload = notification_for_prefs(&notification, kind, include_body);
            match self.deliver_to_subscriptions(&subs, kind, &payload).await {
                Ok(summary) => {
                    if !summary.errors.is_empty() {
                        eprintln!(
                            "herdr-bridge: push {} sent={} failed={} pruned={}: {}",
                            kind.as_str(),
                            summary.sent,
                            summary.failed,
                            summary.pruned,
                            summary.errors.join("; ")
                        );
                    }
                }
                Err(err) => {
                    eprintln!("herdr-bridge: push delivery error: {err:#}");
                }
            }
        }
    }

    async fn deliver_to_subscriptions(
        &self,
        subs: &[PushSubscription],
        kind: PushEventKind,
        notification: &PushNotification,
    ) -> Result<DeliverySummary> {
        let vapid = self.ensure_vapid().await?;
        let subject = self.config.vapid_subject();
        let json_bytes = serialize_payload(notification)?;
        let topic = sanitize_topic(&notification.tag);

        let futs = subs.iter().map(|sub| {
            let http = self.http.clone();
            let sub = sub.clone();
            let vapid = vapid.clone();
            let subject = subject.clone();
            let body_bytes = json_bytes.clone();
            let topic = topic.clone();
            async move {
                let outcome =
                    send_one(&http, &sub, &vapid, &subject, &body_bytes, kind.urgency(), topic.as_deref()).await;
                (sub.endpoint, outcome)
            }
        });

        let results = join_all(futs).await;
        let mut sent = 0usize;
        let mut failed = 0usize;
        let mut stale = Vec::new();
        let mut errors = Vec::new();

        for (endpoint, outcome) in results {
            match outcome {
                SendOutcome::Sent => sent += 1,
                SendOutcome::Gone => {
                    failed += 1;
                    stale.push(endpoint);
                }
                SendOutcome::Failed(msg) => {
                    failed += 1;
                    errors.push(msg);
                }
            }
        }

        let pruned = if stale.is_empty() {
            0
        } else {
            let dir = self.state_dir.clone();
            tokio::task::spawn_blocking(move || state::prune_push_endpoints(&dir, &stale))
                .await
                .ok()
                .and_then(|r| r.ok())
                .unwrap_or(0)
        };

        Ok(DeliverySummary { sent, failed, pruned, errors })
    }
}

enum SendOutcome {
    Sent,
    Gone,
    Failed(String),
}

async fn send_one(
    http: &reqwest::Client,
    sub: &PushSubscription,
    vapid: &VapidKeys,
    subject: &str,
    plaintext: &[u8],
    urgency: &str,
    topic: Option<&str>,
) -> SendOutcome {
    let audience = match endpoint_origin(&sub.endpoint) {
        Ok(aud) => aud,
        Err(err) => return SendOutcome::Failed(format!("invalid endpoint: {err}")),
    };
    let auth_header = match build_vapid_header(vapid, &audience, subject, now_secs() + VAPID_TTL_SECS) {
        Ok(h) => h,
        Err(err) => return SendOutcome::Failed(format!("vapid sign failed: {err}")),
    };
    let encrypted = match encrypt_aes128gcm(plaintext, &sub.p256dh, &sub.auth) {
        Ok(body) => body,
        Err(err) => return SendOutcome::Failed(format!("encrypt failed: {err}")),
    };

    let mut req = http
        .post(&sub.endpoint)
        .header("Authorization", auth_header)
        .header("Content-Encoding", "aes128gcm")
        .header("Content-Type", "application/octet-stream")
        .header("TTL", PUSH_TTL_SECS.to_string())
        .header("Urgency", urgency)
        .body(encrypted);

    if let Some(topic) = topic {
        req = req.header("Topic", topic);
    }

    match req.send().await {
        Ok(res) => {
            let status = res.status();
            if status.is_success() {
                SendOutcome::Sent
            } else if status == reqwest::StatusCode::GONE || status == reqwest::StatusCode::NOT_FOUND {
                SendOutcome::Gone
            } else {
                let text = res.text().await.unwrap_or_default();
                let snippet: String = text.trim().chars().take(160).collect();
                SendOutcome::Failed(if snippet.is_empty() {
                    format!("push service returned {status}")
                } else {
                    format!("push service returned {status}: {snippet}")
                })
            }
        }
        Err(err) => SendOutcome::Failed(format!("push request error: {err}")),
    }
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_secs())
}

fn serialize_payload(notification: &PushNotification) -> Result<Vec<u8>> {
    let mut bytes = serde_json::to_vec(notification)?;
    if bytes.len() <= MAX_PLAINTEXT_BYTES {
        return Ok(bytes);
    }
    let mut trimmed = notification.clone();
    trimmed.body = truncate_chars(&trimmed.body, 200);
    trimmed.title = truncate_chars(&trimmed.title, 100);
    bytes = serde_json::to_vec(&trimmed)?;
    Ok(bytes)
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let mut iter = text.chars();
    let head: String = iter.by_ref().take(max_chars).collect();
    if iter.next().is_some() { format!("{head}…") } else { head }
}

/// Extract `scheme://host[:port]` from an endpoint URL for the VAPID `aud` claim.
pub fn endpoint_origin(endpoint: &str) -> Result<String> {
    let url = reqwest::Url::parse(endpoint).with_context(|| format!("parse push endpoint {endpoint:?}"))?;
    if url.scheme() != "https" {
        bail!("push endpoint must use https");
    }
    let host = url.host_str().ok_or_else(|| anyhow!("push endpoint missing host"))?;
    match url.port() {
        Some(port) => Ok(format!("https://{host}:{port}")),
        None => Ok(format!("https://{host}")),
    }
}

/// RFC 8030 Topic header must be <= 32 valid RFC 4648 base64url characters.
/// Apple Push Service (`web.push.apple.com`) strictly validates base64url
/// decoding (rejecting strings whose length % 4 == 1 with `BadWebPushTopic`),
/// so we encode a 12-byte SHA-256 prefix (always 16 valid base64url chars).
fn sanitize_topic(tag: &str) -> Option<String> {
    if tag.is_empty() {
        return None;
    }
    let digest = Sha256::digest(tag.as_bytes());
    Some(URL_SAFE_NO_PAD.encode(&digest[..12]))
}

/// Build an RFC 8292 `Authorization: vapid t=<jwt>, k=<pub>` header value.
pub fn build_vapid_header(vapid: &VapidKeys, audience: &str, subject: &str, exp: u64) -> Result<String> {
    let priv_bytes = state::decode_b64url(&vapid.private_key).context("decode vapid private key")?;
    let signing_key = SigningKey::from_slice(&priv_bytes).map_err(|_| anyhow!("invalid vapid private key"))?;

    let header_b64 = URL_SAFE_NO_PAD.encode(r#"{"typ":"JWT","alg":"ES256"}"#);
    let claims = json!({
        "aud": audience,
        "exp": exp,
        "sub": subject,
    });
    let claims_b64 = URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims)?);
    let signing_input = format!("{header_b64}.{claims_b64}");

    let signature: Signature = signing_key.sign(signing_input.as_bytes());
    let sig_b64 = URL_SAFE_NO_PAD.encode(signature.to_bytes());
    let jwt = format!("{signing_input}.{sig_b64}");
    Ok(format!("vapid t={jwt}, k={}", vapid.public_key))
}

/// Encrypt a Web Push payload using RFC 8291 (`aes128gcm` content coding).
pub fn encrypt_aes128gcm(plaintext: &[u8], ua_p256dh_b64: &str, auth_b64: &str) -> Result<Vec<u8>> {
    let ua_pub_bytes = state::decode_b64url(ua_p256dh_b64).context("decode p256dh")?;
    let auth_bytes = state::decode_b64url(auth_b64).context("decode auth")?;
    let as_secret = SecretKey::random(&mut rand::thread_rng());
    let mut salt = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut salt);
    encrypt_aes128gcm_with_keys(plaintext, &ua_pub_bytes, &auth_bytes, &as_secret, &salt, RECORD_SIZE)
}

fn encrypt_aes128gcm_with_keys(
    plaintext: &[u8],
    ua_pub_bytes: &[u8],
    auth_secret: &[u8],
    as_secret: &SecretKey,
    salt: &[u8; 16],
    record_size: u32,
) -> Result<Vec<u8>> {
    if ua_pub_bytes.len() != 65 || ua_pub_bytes[0] != 0x04 {
        bail!("invalid ua public key length");
    }
    if auth_secret.len() != 16 {
        bail!("invalid auth secret length");
    }
    if plaintext.len() + 17 > record_size as usize {
        bail!("plaintext exceeds single aes128gcm record size");
    }

    let ua_public = PublicKey::from_sec1_bytes(ua_pub_bytes).map_err(|_| anyhow!("invalid ua P-256 point"))?;
    let as_public_point = as_secret.public_key().to_encoded_point(false);
    let as_pub_bytes = as_public_point.as_bytes();

    // 1. ECDH shared secret
    let shared = p256::ecdh::diffie_hellman(as_secret.to_nonzero_scalar(), ua_public.as_affine());

    // 2. IKM = HKDF-SHA-256(salt = auth_secret, IKM = ecdh_secret, info = "WebPush: info\0" || ua_pub || as_pub, L = 32)
    let mut key_info = Vec::with_capacity(14 + 65 + 65);
    key_info.extend_from_slice(b"WebPush: info\0");
    key_info.extend_from_slice(ua_pub_bytes);
    key_info.extend_from_slice(as_pub_bytes);
    let hk_auth = Hkdf::<Sha256>::new(Some(auth_secret), shared.raw_secret_bytes().as_slice());
    let mut ikm = [0u8; 32];
    hk_auth.expand(&key_info, &mut ikm).map_err(|_| anyhow!("hkdf expand ikm failed"))?;

    // 3. CEK (16 bytes) and NONCE (12 bytes) from PRK = HKDF-Extract(salt, IKM)
    let hk_msg = Hkdf::<Sha256>::new(Some(salt), &ikm);
    let mut cek = [0u8; 16];
    hk_msg.expand(b"Content-Encoding: aes128gcm\0", &mut cek).map_err(|_| anyhow!("hkdf expand cek failed"))?;
    let mut nonce_bytes = [0u8; 12];
    hk_msg.expand(b"Content-Encoding: nonce\0", &mut nonce_bytes).map_err(|_| anyhow!("hkdf expand nonce failed"))?;

    // 4. Plaintext with final record delimiter (0x02)
    let mut padded = Vec::with_capacity(plaintext.len() + 1);
    padded.extend_from_slice(plaintext);
    padded.push(0x02);

    // 5. AES-128-GCM encrypt
    let cipher = Aes128Gcm::new_from_slice(&cek).map_err(|_| anyhow!("aes key init failed"))?;
    let ciphertext = cipher
        .encrypt(Nonce::from_slice(&nonce_bytes), padded.as_slice())
        .map_err(|_| anyhow!("aes-gcm encrypt failed"))?;

    // 6. RFC 8188 coding header: salt(16) || rs(4 BE) || idlen(1) || as_pub(65) || ciphertext
    let mut out = Vec::with_capacity(16 + 4 + 1 + as_pub_bytes.len() + ciphertext.len());
    out.extend_from_slice(salt);
    out.extend_from_slice(&record_size.to_be_bytes());
    out.push(as_pub_bytes.len() as u8);
    out.extend_from_slice(as_pub_bytes);
    out.extend_from_slice(&ciphertext);
    Ok(out)
}

// ---------------------------------------------------------------------------
// Background herdr-core event watcher
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct EffectiveStatus {
    state: String,
    kind: Option<String>,
    msg: Option<String>,
    app: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct TerminalState {
    address: String,
    name: Option<String>,
    title: Option<String>,
    cwd: Option<String>,
    state: String,
    status: Option<EffectiveStatus>,
    records_blocked: Option<EffectiveStatus>,
    exit_code: Option<i64>,
    signal: Option<String>,
    reason: Option<String>,
    is_app_pane: bool,
}

fn labels_have_app_pane(labels: Option<&Value>) -> bool {
    labels.and_then(Value::as_object).is_some_and(|map| {
        map.get("herdr.space").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
            || map.get("herdr.tab").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty())
    })
}

impl TerminalState {
    fn from_record(v: &Value) -> Option<Self> {
        let address = v.get("address")?.as_str()?.to_string();
        let mut t = TerminalState {
            address,
            name: str_field(v, "name"),
            title: str_field(v, "title"),
            cwd: str_field(v, "cwd"),
            state: str_field(v, "state").unwrap_or_else(|| "live".into()),
            status: v.get("status").and_then(parse_status),
            records_blocked: v.get("records").and_then(find_blocked_record),
            exit_code: v.get("exit_code").and_then(Value::as_i64),
            signal: str_field(v, "signal"),
            reason: str_field(v, "reason"),
            is_app_pane: labels_have_app_pane(v.get("labels")),
        };
        if t.state.is_empty() {
            t.state = "live".into();
        }
        Some(t)
    }

    fn effective_status(&self) -> Option<&EffectiveStatus> {
        self.status.as_ref().or(self.records_blocked.as_ref())
    }

    fn display_title(&self) -> String {
        if let Some(name) = self.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return name.to_string();
        }
        if let Some(title) = self.title.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return title.to_string();
        }
        if let Some(cwd) = self.cwd.as_deref()
            && let Some(base) = cwd.split('/').rfind(|s| !s.is_empty())
        {
            return base.to_string();
        }
        self.address.clone()
    }
}

fn str_field(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string)
}

fn parse_status(v: &Value) -> Option<EffectiveStatus> {
    let obj = v.as_object()?;
    let state = obj.get("state")?.as_str()?.trim().to_string();
    if state.is_empty() {
        return None;
    }
    Some(EffectiveStatus { state, kind: str_field(v, "kind"), msg: str_field(v, "msg"), app: str_field(v, "app") })
}

fn find_blocked_record(v: &Value) -> Option<EffectiveStatus> {
    let obj = v.as_object()?;
    for val in obj.values() {
        if let Some(st) = parse_status(val)
            && st.state == "blocked"
        {
            return Some(st);
        }
    }
    None
}

#[derive(Default)]
struct EventTracker {
    terminals: HashMap<String, TerminalState>,
    recent: HashMap<(String, PushEventKind), (String, Instant)>,
}

impl EventTracker {
    fn reset_snapshot(&mut self, list: Option<&Value>) {
        self.terminals.clear();
        if let Some(items) = list.and_then(Value::as_array) {
            for item in items {
                if let Some(t) = TerminalState::from_record(item) {
                    self.terminals.insert(t.address.clone(), t);
                }
            }
        }
    }

    fn blocked_count(&self) -> u32 {
        self.terminals
            .values()
            .filter(|t| t.state == "live" && t.effective_status().is_some_and(|s| s.state == "blocked"))
            .count() as u32
    }

    fn finished_app_panes(&self) -> Vec<String> {
        self.terminals.values().filter(|t| t.state == "finished" && t.is_app_pane).map(|t| t.address.clone()).collect()
    }

    fn is_finished_app_pane(&self, address: &str) -> bool {
        self.terminals.get(address).is_some_and(|t| t.state == "finished" && t.is_app_pane)
    }

    fn apply_event(&mut self, params: &Value, now: Instant) -> Option<(PushEventKind, PushNotification)> {
        let ev_type = params.get("type").and_then(Value::as_str)?;
        let data = params.get("data").unwrap_or(&Value::Null);

        if ev_type == "created" || ev_type == "restarted" {
            if let Some(t) = TerminalState::from_record(data) {
                self.terminals.insert(t.address.clone(), t);
            }
            return None;
        }
        if ev_type == "doc" {
            return None;
        }
        let address =
            data.get("address").and_then(Value::as_str).or_else(|| params.get("terminal").and_then(Value::as_str))?;

        if ev_type == "removed" {
            self.terminals.remove(address);
            return None;
        }
        if ev_type == "labels" {
            if let Some(rec) = data.get("record").and_then(TerminalState::from_record) {
                self.terminals.insert(rec.address.clone(), rec);
            } else if let Some(current) = self.terminals.get_mut(address) {
                if let Some(labels) = data.get("labels") {
                    current.is_app_pane = labels_have_app_pane(Some(labels));
                } else if data.get("record").is_some() {
                    current.is_app_pane = labels_have_app_pane(data.get("record").and_then(|r| r.get("labels")));
                }
            }
            return None;
        }

        let current = self.terminals.entry(address.to_string()).or_insert_with(|| TerminalState {
            address: address.to_string(),
            state: "live".into(),
            ..TerminalState::default()
        });

        let candidate: Option<(PushEventKind, PushNotification)> = match ev_type {
            "title" => {
                current.title = str_field(data, "title");
                None
            }
            "status" => {
                let prev = current.effective_status().cloned();
                if data.get("status").is_some() {
                    current.status = data.get("status").and_then(parse_status);
                }
                if let Some(records) = data.get("records") {
                    current.records_blocked = find_blocked_record(records);
                }
                let next = current.effective_status().cloned();
                classify_status_transition(current, prev.as_ref(), next.as_ref())
            }
            "finished" => {
                let was_finished = current.state == "finished";
                current.state = "finished".into();
                current.reason = str_field(data, "reason");
                current.exit_code = data.get("exit_code").and_then(Value::as_i64);
                current.signal = str_field(data, "signal");
                if !was_finished { Some((PushEventKind::Finished, build_finished_notification(current))) } else { None }
            }
            "lost" => {
                current.reason = str_field(data, "reason");
                current.exit_code = data.get("exit_code").and_then(Value::as_i64);
                current.signal = str_field(data, "signal");
                None
            }
            _ => None,
        };

        let (kind, mut notification) = candidate?;
        let key = (address.to_string(), kind);
        if let Some((last_body, at)) = self.recent.get(&key)
            && *last_body == notification.body
            && now.duration_since(*at) < DEDUP_WINDOW
        {
            return None;
        }
        self.recent.insert(key, (notification.body.clone(), now));
        notification.badge = Some(self.blocked_count());
        Some((kind, notification))
    }
}

/// Strip terminal screen text from the notification body unless the device
/// opted in to previews (`PushPrefs::include_body`).
fn notification_for_prefs(
    notification: &PushNotification,
    kind: PushEventKind,
    include_body: bool,
) -> PushNotification {
    if include_body {
        return notification.clone();
    }
    let mut compact = notification.clone();
    compact.body = match kind {
        PushEventKind::Blocked => "Needs your input.",
        PushEventKind::Done => "Task completed.",
        PushEventKind::Error => "Terminal reported an error.",
        PushEventKind::Finished => "Process finished.",
        PushEventKind::Test => "Push notifications are working on this device.",
    }
    .into();
    compact
}

fn classify_status_transition(
    terminal: &TerminalState,
    prev: Option<&EffectiveStatus>,
    next: Option<&EffectiveStatus>,
) -> Option<(PushEventKind, PushNotification)> {
    let next = next?;
    let prev_state = prev.map(|s| s.state.as_str());
    let name = terminal.display_title();
    let tag = format!("herdr:{}", terminal.address);
    let url = format!("/terminal/{}", url_encode_component(&terminal.address));

    match next.state.as_str() {
        "blocked" => {
            let changed_detail = prev.is_some_and(|p| {
                p.state == "blocked" && (p.kind != next.kind || (next.msg.is_some() && p.msg != next.msg))
            });
            if prev_state == Some("blocked") && !changed_detail {
                return None;
            }
            let suffix = match next.kind.as_deref() {
                Some("approval") => "Needs approval",
                Some("question") => "Question",
                Some("input") => "Needs input",
                Some(other) => other,
                None => "Needs you",
            };
            let body = next
                .msg
                .clone()
                .or_else(|| next.app.as_ref().map(|app| format!("{app} is waiting for your input.")))
                .unwrap_or_else(|| "Waiting for your input.".into());
            Some((
                PushEventKind::Blocked,
                PushNotification {
                    title: format!("{name} · {suffix}"),
                    body: truncate_chars(&body, 220),
                    terminal: Some(terminal.address.clone()),
                    kind: PushEventKind::Blocked.as_str(),
                    tag,
                    url,
                    badge: None,
                },
            ))
        }
        "done" => {
            if prev_state == Some("done") {
                return None;
            }
            let body = next
                .msg
                .clone()
                .or_else(|| next.app.as_ref().map(|app| format!("{app} finished its task.")))
                .unwrap_or_else(|| "Task completed.".into());
            Some((
                PushEventKind::Done,
                PushNotification {
                    title: format!("{name} · Done"),
                    body: truncate_chars(&body, 220),
                    terminal: Some(terminal.address.clone()),
                    kind: PushEventKind::Done.as_str(),
                    tag,
                    url,
                    badge: None,
                },
            ))
        }
        "error" => {
            let changed_msg = prev.is_some_and(|p| p.state == "error" && next.msg.is_some() && p.msg != next.msg);
            if prev_state == Some("error") && !changed_msg {
                return None;
            }
            let body = next
                .msg
                .clone()
                .or_else(|| next.app.as_ref().map(|app| format!("{app} reported an error.")))
                .unwrap_or_else(|| "Terminal reported an error.".into());
            Some((
                PushEventKind::Error,
                PushNotification {
                    title: format!("{name} · Error"),
                    body: truncate_chars(&body, 220),
                    terminal: Some(terminal.address.clone()),
                    kind: PushEventKind::Error.as_str(),
                    tag,
                    url,
                    badge: None,
                },
            ))
        }
        _ => None,
    }
}

fn build_finished_notification(terminal: &TerminalState) -> PushNotification {
    let name = terminal.display_title();
    let (suffix, body) = if terminal.reason.as_deref() == Some("killed") {
        ("Killed".into(), "Process was killed.".into())
    } else if let Some(code) = terminal.exit_code {
        if code == 0 {
            ("Exited".into(), "Process exited normally (code 0).".into())
        } else {
            (format!("Exit {code}"), format!("Process exited with code {code}."))
        }
    } else if let Some(sig) = terminal.signal.as_deref() {
        (format!("Signal {sig}"), format!("Process terminated by signal {sig}."))
    } else {
        ("Finished".into(), terminal.reason.clone().unwrap_or_else(|| "Process finished.".into()))
    };

    // Herdr app panes are auto-removed after exit, so their finished notification must
    // open the list instead of a terminal deep link that will already be gone.
    let (terminal_ref, url) = if terminal.is_app_pane {
        (None, "/".to_string())
    } else {
        (Some(terminal.address.clone()), format!("/terminal/{}", url_encode_component(&terminal.address)))
    };

    PushNotification {
        title: format!("{name} · {suffix}"),
        body,
        terminal: terminal_ref,
        kind: PushEventKind::Finished.as_str(),
        tag: format!("herdr:{}", terminal.address),
        url,
        badge: None,
    }
}

fn url_encode_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn cleanup_finished_panes(config: &Config, tracker: &EventTracker) {
    for address in tracker.finished_app_panes() {
        let config = config.clone();
        tokio::spawn(async move {
            app::cleanup_exited_pane(&config, &address).await;
        });
    }
}

/// Long-running background task that keeps an `events.subscribe` stream open
/// to `herdr-core` and triggers Web Push notifications on terminal transitions.
pub async fn run_watcher(push: PushService) {
    let mut backoff = Duration::from_secs(1);
    let mut tracker = EventTracker::default();

    loop {
        match core::subscribe_events(&push.config, json!({})).await {
            Ok((initial, mut reader)) => {
                backoff = Duration::from_secs(1);
                tracker.reset_snapshot(initial.get("terminals"));
                cleanup_finished_panes(&push.config, &tracker);

                loop {
                    let mut line = String::new();
                    match tokio::io::AsyncBufReadExt::read_line(&mut reader, &mut line).await {
                        Ok(0) => break,
                        Ok(_) => {
                            let trimmed = line.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                                continue;
                            };
                            match msg.get("method").and_then(Value::as_str) {
                                Some("missed") => {
                                    tracker.reset_snapshot(msg.get("params").and_then(|p| p.get("terminals")));
                                    cleanup_finished_panes(&push.config, &tracker);
                                }
                                Some("event") => {
                                    if let Some(params) = msg.get("params") {
                                        if let Some((kind, notification)) = tracker.apply_event(params, Instant::now())
                                        {
                                            let push_clone = push.clone();
                                            tokio::spawn(async move {
                                                push_clone.dispatch_event(kind, notification).await;
                                            });
                                        }
                                        if params.get("type").and_then(Value::as_str) == Some("finished")
                                            && let Some(address) = params
                                                .get("data")
                                                .and_then(|d| d.get("address"))
                                                .and_then(Value::as_str)
                                                .or_else(|| params.get("terminal").and_then(Value::as_str))
                                            && tracker.is_finished_app_pane(address)
                                        {
                                            let config = push.config.clone();
                                            let address = address.to_string();
                                            tokio::spawn(async move {
                                                app::cleanup_exited_pane(&config, &address).await;
                                            });
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                        Err(_) => break,
                    }
                }
            }
            Err(_) => {
                // herdr-core may not be running yet; retry quietly with backoff.
            }
        }
        tokio::time::sleep(backoff).await;
        backoff = (backoff * 2).min(Duration::from_secs(10));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::VerifyingKey;
    use p256::ecdsa::signature::Verifier;

    #[test]
    fn aes128gcm_matches_rfc8291_appendix_a_and_decrypts_cleanly() {
        // Official RFC 8291 Section 5 (Appendix A) test vector.
        let plaintext = b"When I grow up, I want to be a watermelon";
        let auth_secret = state::decode_b64url("BTBZMqHH6r4Tts7J_aSIgg").unwrap();
        let ua_priv_bytes = state::decode_b64url("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94").unwrap();
        let ua_pub_bytes = state::decode_b64url(
            "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
        )
        .unwrap();
        let as_priv_bytes = state::decode_b64url("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw").unwrap();
        let salt: [u8; 16] = state::decode_b64url("DGv6ra1nlYgDCS1FRnbzlw").unwrap().try_into().unwrap();

        let as_secret = SecretKey::from_slice(&as_priv_bytes).unwrap();
        let encrypted =
            encrypt_aes128gcm_with_keys(plaintext, &ua_pub_bytes, &auth_secret, &as_secret, &salt, 4096).unwrap();

        // Verify RFC 8188 / RFC 8291 header, exact Appendix A derived keys, and full decryption.
        assert_eq!(&encrypted[0..16], &salt);
        assert_eq!(u32::from_be_bytes(encrypted[16..20].try_into().unwrap()), 4096);
        assert_eq!(encrypted[20], 65);
        let as_pub_from_hdr = &encrypted[21..86];
        let ciphertext = &encrypted[86..];

        let ua_secret = SecretKey::from_slice(&ua_priv_bytes).unwrap();
        let as_public = PublicKey::from_sec1_bytes(as_pub_from_hdr).unwrap();
        let shared = p256::ecdh::diffie_hellman(ua_secret.to_nonzero_scalar(), as_public.as_affine());

        let mut key_info = Vec::new();
        key_info.extend_from_slice(b"WebPush: info\0");
        key_info.extend_from_slice(&ua_pub_bytes);
        key_info.extend_from_slice(as_pub_from_hdr);
        let hk_auth = Hkdf::<Sha256>::new(Some(&auth_secret), shared.raw_secret_bytes().as_slice());
        let mut ikm = [0u8; 32];
        hk_auth.expand(&key_info, &mut ikm).unwrap();
        // RFC 8291 Appendix A exact IKM value:
        assert_eq!(URL_SAFE_NO_PAD.encode(ikm), "S4lYMb_L0FxCeq0WhDx813KgSYqU26kOyzWUdsXYyrg");

        let hk_msg = Hkdf::<Sha256>::new(Some(&salt), &ikm);
        let mut cek = [0u8; 16];
        hk_msg.expand(b"Content-Encoding: aes128gcm\0", &mut cek).unwrap();
        // RFC 8291 Appendix A exact CEK value:
        assert_eq!(URL_SAFE_NO_PAD.encode(cek), "oIhVW04MRdy2XN9CiKLxTg");

        let mut nonce = [0u8; 12];
        hk_msg.expand(b"Content-Encoding: nonce\0", &mut nonce).unwrap();
        let decrypted =
            Aes128Gcm::new_from_slice(&cek).unwrap().decrypt(Nonce::from_slice(&nonce), ciphertext).unwrap();
        assert_eq!(decrypted.last(), Some(&0x02));
        assert_eq!(&decrypted[..decrypted.len() - 1], plaintext);
    }

    #[test]
    fn vapid_jwt_verifies_with_es256_public_key() {
        let secret = SecretKey::random(&mut rand::thread_rng());
        let pub_bytes = secret.public_key().to_encoded_point(false);
        let vapid = VapidKeys {
            private_key: URL_SAFE_NO_PAD.encode(secret.to_bytes()),
            public_key: URL_SAFE_NO_PAD.encode(pub_bytes.as_bytes()),
        };

        let header =
            build_vapid_header(&vapid, "https://web.push.apple.com", "https://herdr.example.com", 1_900_000_000)
                .unwrap();
        let rest = header.strip_prefix("vapid t=").unwrap();
        let (jwt, k) = rest.split_once(", k=").unwrap();
        assert_eq!(k, vapid.public_key);

        let parts: Vec<&str> = jwt.split('.').collect();
        assert_eq!(parts.len(), 3);
        let claims: Value = serde_json::from_slice(&state::decode_b64url(parts[1]).unwrap()).unwrap();
        assert_eq!(claims["aud"], "https://web.push.apple.com");
        assert_eq!(claims["sub"], "https://herdr.example.com");
        assert_eq!(claims["exp"], 1_900_000_000);

        let sig_bytes = state::decode_b64url(parts[2]).unwrap();
        assert_eq!(sig_bytes.len(), 64);
        let sig = Signature::from_slice(&sig_bytes).unwrap();
        let vk = VerifyingKey::from_sec1_bytes(pub_bytes.as_bytes()).unwrap();
        let signing_input = format!("{}.{}", parts[0], parts[1]);
        vk.verify(signing_input.as_bytes(), &sig).unwrap();
    }

    #[test]
    fn tracker_tracks_finished_app_panes_for_cleanup() {
        let mut tracker = EventTracker::default();
        tracker.reset_snapshot(Some(&json!([
            {
                "address": "t-pane-finished",
                "state": "finished",
                "labels": { "herdr.space": "s1", "herdr.tab": "tab1" }
            },
            {
                "address": "t-pane-live",
                "state": "live",
                "labels": { "herdr.space": "s1", "herdr.tab": "tab1" }
            },
            {
                "address": "t-headless-finished",
                "state": "finished",
                "labels": { "project": "demo" }
            }
        ])));

        assert_eq!(tracker.finished_app_panes(), vec!["t-pane-finished".to_string()]);
        assert!(tracker.is_finished_app_pane("t-pane-finished"));
        assert!(!tracker.is_finished_app_pane("t-headless-finished"));

        // A live pane becomes a cleanup target once it exits.
        let finished = json!({
            "type": "finished",
            "terminal": "t-pane-live",
            "data": { "address": "t-pane-live", "reason": "exited", "exit_code": 0 }
        });
        tracker.apply_event(&finished, Instant::now());
        let mut finished_panes = tracker.finished_app_panes();
        finished_panes.sort();
        assert_eq!(finished_panes, vec!["t-pane-finished".to_string(), "t-pane-live".to_string()]);
    }

    #[test]
    fn event_tracker_triggers_only_on_transitions_and_deduplicates() {
        let mut tracker = EventTracker::default();
        let now = Instant::now();

        // Snapshot populates state without triggering push.
        tracker.reset_snapshot(Some(&json!([
            {
                "address": "t1",
                "name": "claude-code",
                "state": "live",
                "status": { "state": "working", "app": "claude" }
            }
        ])));

        // working -> blocked triggers Blocked.
        let (kind, notif) = tracker
            .apply_event(
                &json!({
                    "type": "status",
                    "terminal": "t1",
                    "data": { "status": { "state": "blocked", "kind": "approval", "msg": "Run npm test?" } }
                }),
                now,
            )
            .unwrap();
        assert_eq!(kind, PushEventKind::Blocked);
        assert_eq!(notif.title, "claude-code · Needs approval");
        assert_eq!(notif.body, "Run npm test?");
        assert_eq!(notif.url, "/terminal/t1");
        assert_eq!(notif.badge, Some(1));

        // Identical blocked event does not re-trigger.
        assert!(
            tracker
                .apply_event(
                    &json!({
                        "type": "status",
                        "terminal": "t1",
                        "data": { "status": { "state": "blocked", "kind": "approval", "msg": "Run npm test?" } }
                    }),
                    now + Duration::from_secs(2),
                )
                .is_none()
        );

        // blocked -> done triggers Done.
        let (kind, notif) = tracker
            .apply_event(
                &json!({
                    "type": "status",
                    "terminal": "t1",
                    "data": { "status": { "state": "done", "msg": "All tests green" } }
                }),
                now + Duration::from_secs(5),
            )
            .unwrap();
        assert_eq!(kind, PushEventKind::Done);
        assert_eq!(notif.title, "claude-code · Done");
        assert_eq!(notif.badge, Some(0));

        // live -> finished triggers Finished.
        let (kind, notif) = tracker
            .apply_event(
                &json!({
                    "type": "finished",
                    "terminal": "t1",
                    "data": { "exit_code": 1 }
                }),
                now + Duration::from_secs(6),
            )
            .unwrap();
        assert_eq!(kind, PushEventKind::Finished);
        assert_eq!(notif.title, "claude-code · Exit 1");
        assert_eq!(notif.terminal.as_deref(), Some("t1"));
        assert_eq!(notif.url, "/terminal/t1");
        assert_eq!(notif.badge, Some(0));
    }

    #[test]
    fn finished_app_pane_notification_opens_list_instead_of_auto_removed_terminal() {
        let mut tracker = EventTracker::default();
        tracker.reset_snapshot(Some(&json!([
            {
                "address": "t-pane",
                "state": "live",
                "labels": { "herdr.space": "s1", "herdr.tab": "tab1" }
            }
        ])));

        let (kind, notif) = tracker
            .apply_event(
                &json!({
                    "type": "finished",
                    "terminal": "t-pane",
                    "data": { "address": "t-pane", "reason": "exited", "exit_code": 0 }
                }),
                Instant::now(),
            )
            .unwrap();
        assert_eq!(kind, PushEventKind::Finished);
        assert!(notif.terminal.is_none());
        assert_eq!(notif.url, "/");
        assert!(tracker.is_finished_app_pane("t-pane"));
    }

    #[test]
    fn sanitize_topic_always_produces_valid_rfc4648_base64url() {
        for tag in ["herdr:t1", "herdr:t70", "herdr:test", "herdr:a/b/c:1234567890"] {
            let topic = sanitize_topic(tag).unwrap();
            assert!(topic.len() <= 32);
            assert_eq!(topic.len() % 4, 0);
            assert_eq!(URL_SAFE_NO_PAD.decode(&topic).unwrap().len(), 12);
        }
        assert!(sanitize_topic("").is_none());
    }

    #[test]
    fn visibility_tracker_handles_multiple_connections() {
        let tracker = VisibilityTracker::default();
        assert!(!tracker.is_visible("dev1"));
        let g1 = tracker.register("dev1", true);
        let g2 = tracker.register("dev1", true);
        assert!(tracker.is_visible("dev1"));
        g1.set_visible(false);
        assert!(tracker.is_visible("dev1"));
        drop(g2);
        assert!(!tracker.is_visible("dev1"));
        drop(g1);
        assert!(!tracker.is_visible("dev1"));
    }

    #[test]
    fn compact_notification_strips_terminal_body_unless_enabled() {
        let original = PushNotification {
            title: "dev · Blocked".into(),
            body: "secret token in terminal output".into(),
            terminal: Some("t1".into()),
            kind: "blocked",
            tag: "herdr:t1".into(),
            url: "/terminal/t1".into(),
            badge: Some(1),
        };
        let compact = notification_for_prefs(&original, PushEventKind::Blocked, false);
        assert_eq!(compact.title, original.title);
        assert_eq!(compact.body, "Needs your input.");
        assert!(!compact.body.contains("secret"));
        assert_eq!(compact.url, original.url);
        let full = notification_for_prefs(&original, PushEventKind::Blocked, true);
        assert_eq!(full.body, original.body);
    }
}
