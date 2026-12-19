//! Pairing codes, paired devices and their persistent state.

use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use p256::elliptic_curve::sec1::ToSec1Point;
use rand::Rng;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const PAIRING_TTL_MS: u64 = 5 * 60 * 1000;
pub const MAX_PAIR_ATTEMPTS: u8 = 5;
const MAX_SUBSCRIPTIONS_PER_DEVICE: usize = 4;
const TOKEN_BYTES: usize = 32;
const CODE_ALPHABET: &[u8] = b"ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

static STATE_PROCESS_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

struct StateLock {
    _in_process: MutexGuard<'static, ()>,
    #[cfg(unix)]
    _file: std::fs::File,
}

impl StateLock {
    fn acquire(dir: &Path) -> Result<Self> {
        let mutex = STATE_PROCESS_LOCK.get_or_init(|| Mutex::new(()));
        let in_process = mutex.lock().unwrap_or_else(|e| e.into_inner());
        ensure_dir(dir)?;
        #[cfg(unix)]
        let file = {
            use std::os::unix::fs::OpenOptionsExt;
            use std::os::unix::io::AsRawFd;
            let lock_path = dir.join("state.lock");
            let file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .open(&lock_path)
                .with_context(|| format!("open {}", lock_path.display()))?;
            let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
            if rc != 0 {
                return Err(std::io::Error::last_os_error()).context("lock state.lock");
            }
            file
        };
        Ok(StateLock {
            _in_process: in_process,
            #[cfg(unix)]
            _file: file,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Persisted {
    #[serde(default)]
    pub devices: Vec<Device>,
    #[serde(default)]
    pub pairing: Option<Pairing>,
    #[serde(default)]
    pub vapid: Option<VapidKeys>,
    #[serde(default)]
    pub relay_secret: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct VapidKeys {
    /// Raw 32-byte P-256 private scalar, base64url without padding.
    pub private_key: String,
    /// Uncompressed 65-byte P-256 public key (0x04 || X || Y), base64url without padding.
    pub public_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushSubscription {
    pub endpoint: String,
    pub p256dh: String,
    pub auth: String,
    #[serde(default)]
    pub created_ms: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct PushPrefs {
    #[serde(default = "default_true")]
    pub blocked: bool,
    #[serde(default = "default_true")]
    pub done: bool,
    #[serde(default = "default_true")]
    pub error: bool,
    #[serde(default)]
    pub finished: bool,
    /// Include terminal screen text in the notification body. Legacy persisted
    /// devices without this field keep the old behavior (true); newly paired
    /// devices start with `false` (see `Default`).
    #[serde(default = "default_true")]
    pub include_body: bool,
}

fn default_true() -> bool {
    true
}

impl Default for PushPrefs {
    fn default() -> Self {
        PushPrefs { blocked: true, done: true, error: true, finished: false, include_body: false }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub token: String,
    pub created_ms: u64,
    pub last_seen_ms: u64,
    #[serde(default)]
    pub push_subscriptions: Vec<PushSubscription>,
    #[serde(default)]
    pub push_prefs: PushPrefs,
    /// Absolute expiry timestamp (ms since epoch); `None` means never expires.
    #[serde(default)]
    pub expires_ms: Option<u64>,
}

#[derive(Debug, Clone)]
pub struct PushTarget {
    pub device_id: String,
    pub prefs: PushPrefs,
    pub subscriptions: Vec<PushSubscription>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Pairing {
    pub code: String,
    pub expires_ms: u64,
    #[serde(default)]
    pub failed_attempts: u8,
}

/// What clients see about a paired device; never includes its token.
#[derive(Debug, Clone, Serialize)]
pub struct DeviceView {
    pub id: String,
    pub name: String,
    pub created_ms: u64,
    pub last_seen_ms: u64,
    pub expires_ms: Option<u64>,
}

impl From<&Device> for DeviceView {
    fn from(d: &Device) -> Self {
        DeviceView {
            id: d.id.clone(),
            name: d.name.clone(),
            created_ms: d.created_ms,
            last_seen_ms: d.last_seen_ms,
            expires_ms: d.expires_ms,
        }
    }
}

#[derive(Debug, Serialize)]
pub struct PairingView {
    pub code: String,
    pub expires_ms: u64,
    /// Preferred link (LAN when available, else public/tunnel).
    pub link: String,
    pub lan_link: Option<String>,
    pub public_link: String,
    pub qr_path: String,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

pub fn random_hex(bytes: usize) -> String {
    let mut buf = vec![0u8; bytes];
    rand::thread_rng().fill(&mut buf[..]);
    buf.iter().map(|b| format!("{b:02x}")).collect()
}

fn random_code() -> String {
    let mut rng = rand::thread_rng();
    let mut code = String::with_capacity(9);
    for i in 0..8 {
        if i == 4 {
            code.push('-');
        }
        let ch = CODE_ALPHABET[rng.gen_range(0..CODE_ALPHABET.len())] as char;
        code.push(ch);
    }
    code
}

pub fn normalize_code(input: &str) -> String {
    input.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_ascii_uppercase()
}

pub fn state_file(dir: &Path) -> std::path::PathBuf {
    dir.join("state.json")
}

#[cfg(unix)]
fn tighten_mode(path: &Path, mode: u32) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let meta = std::fs::metadata(path).with_context(|| format!("stat {}", path.display()))?;
    if meta.permissions().mode() & 0o777 != mode {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
            .with_context(|| format!("chmod {mode:o} {}", path.display()))?;
    }
    Ok(())
}

fn ensure_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
        // Tighten pre-existing directories that were not created by us.
        tighten_mode(dir, 0o700)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(dir)?;
    Ok(())
}

fn load_unlocked(dir: &Path) -> Result<Persisted> {
    let path = state_file(dir);
    match std::fs::read(&path) {
        Ok(bytes) => {
            // The state file holds device tokens, VAPID keys, and relay secret.
            #[cfg(unix)]
            tighten_mode(&path, 0o600)?;
            serde_json::from_slice(&bytes).with_context(|| format!("parse {}", path.display()))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(Persisted::default()),
        Err(err) => Err(err).with_context(|| format!("read {}", path.display())),
    }
}

pub fn load(dir: &Path) -> Result<Persisted> {
    let _lock = StateLock::acquire(dir)?;
    load_unlocked(dir)
}

fn save_unlocked(dir: &Path, state: &Persisted) -> Result<()> {
    ensure_dir(dir)?;
    let path = state_file(dir);
    let tmp = dir.join(format!("state.json.{}.{}.tmp", std::process::id(), random_hex(4)));
    let bytes = serde_json::to_vec_pretty(state)?;
    let write_res = (|| -> Result<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?
        };
        #[cfg(not(unix))]
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        use std::io::Write;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp, &path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("replace {}", path.display()));
    }
    Ok(())
}

/// Return the persisted relay secret, generating and saving a new 32-byte
/// base64url secret if none exists yet.
fn random_relay_secret() -> String {
    let mut raw = [0u8; 32];
    rand::thread_rng().fill(&mut raw);
    URL_SAFE_NO_PAD.encode(raw)
}

pub fn ensure_relay_secret(dir: &Path) -> Result<String> {
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    if let Some(secret) = state.relay_secret.as_deref().filter(|s| s.len() >= 32) {
        return Ok(secret.to_string());
    }
    let secret = random_relay_secret();
    state.relay_secret = Some(secret.clone());
    save_unlocked(dir, &state)?;
    Ok(secret)
}

/// Replace the relay secret with a fresh random one. The derived bridge ID
/// changes, so devices paired through the relay must pair again.
pub fn rotate_relay_secret(dir: &Path) -> Result<String> {
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    let secret = random_relay_secret();
    state.relay_secret = Some(secret.clone());
    save_unlocked(dir, &state)?;
    Ok(secret)
}

/// Deterministically derive the public 22-char bridge ID from `relay_secret`.
/// Matches the Cloudflare Worker's `deriveBridgeId` helper.
pub fn derive_bridge_id(secret: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"herdr-bridge-v1:");
    hasher.update(secret.as_bytes());
    let digest = hasher.finalize();
    URL_SAFE_NO_PAD.encode(&digest[..16])
}

/// Hash a pairing code for lookup in the Worker's short-lived `PairIndex`.
/// Matches the Cloudflare Worker's `hashPairCode` helper.
pub fn hash_pairing_code(code: &str) -> String {
    let normalized = normalize_code(code);
    let mut hasher = Sha256::new();
    hasher.update(b"herdr-pair-v1:");
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();
    digest.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn list_devices(dir: &Path) -> Result<Vec<DeviceView>> {
    Ok(load(dir)?.devices.iter().map(DeviceView::from).collect())
}

fn device_expired(device: &Device, now: u64) -> bool {
    device.expires_ms.is_some_and(|expires_ms| expires_ms <= now)
}

pub fn has_device(dir: &Path, device_id: &str) -> Result<bool> {
    let now = now_ms();
    let state = load(dir)?;
    Ok(state.devices.iter().any(|d| d.id == device_id && !device_expired(d, now)))
}

/// Return the currently active (unexpired) pairing code without creating a new one.
pub fn current_pairing(dir: &Path, now: u64) -> Result<Option<Pairing>> {
    let _lock = StateLock::acquire(dir)?;
    let state = load_unlocked(dir)?;
    Ok(state.pairing.filter(|p| p.expires_ms > now))
}

/// Return the current pending code, creating one when absent or expired.
pub fn current_or_new_pairing(dir: &Path, force_new: bool, now: u64) -> Result<Pairing> {
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    if !force_new
        && let Some(pairing) = &state.pairing
        && pairing.expires_ms > now
    {
        return Ok(pairing.clone());
    }
    let pairing = Pairing { code: random_code(), expires_ms: now + PAIRING_TTL_MS, failed_attempts: 0 };
    state.pairing = Some(pairing.clone());
    save_unlocked(dir, &state)?;
    Ok(pairing)
}

#[derive(Debug, PartialEq, Eq)]
pub enum PairError {
    InvalidCode,
    Expired,
    TooManyAttempts,
}

impl std::fmt::Display for PairError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            PairError::InvalidCode => f.write_str("pairing code is not valid or was already used"),
            PairError::Expired => f.write_str("pairing code expired; create a new one in Herdr"),
            PairError::TooManyAttempts => f.write_str("pairing code invalidated after too many wrong attempts"),
        }
    }
}

/// Consume a one-time pairing code and create a device with its own token.
#[cfg(test)]
pub fn pair_device(dir: &Path, code: &str, name: Option<&str>, now: u64) -> Result<Result<Device, PairError>> {
    pair_device_with_ttl(dir, code, name, now, None)
}

/// Like [`pair_device`], but sets an optional token lifetime (`ttl_ms`).
pub fn pair_device_with_ttl(
    dir: &Path,
    code: &str,
    name: Option<&str>,
    now: u64,
    ttl_ms: Option<u64>,
) -> Result<Result<Device, PairError>> {
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    let Some(mut pairing) = state.pairing.clone() else {
        return Ok(Err(PairError::InvalidCode));
    };
    if pairing.expires_ms <= now {
        state.pairing = None;
        save_unlocked(dir, &state)?;
        return Ok(Err(PairError::Expired));
    }
    let expected = normalize_code(&pairing.code);
    let actual = normalize_code(code);
    if !constant_time_eq(expected.as_bytes(), actual.as_bytes()) {
        pairing.failed_attempts = pairing.failed_attempts.saturating_add(1);
        if pairing.failed_attempts >= MAX_PAIR_ATTEMPTS {
            state.pairing = None;
            save_unlocked(dir, &state)?;
            return Ok(Err(PairError::TooManyAttempts));
        }
        state.pairing = Some(pairing);
        save_unlocked(dir, &state)?;
        return Ok(Err(PairError::InvalidCode));
    }
    let name = name
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .map(|n| n.chars().take(64).collect::<String>())
        .unwrap_or_else(|| "Phone".into());
    let device = Device {
        id: random_hex(8),
        name,
        token: random_hex(TOKEN_BYTES),
        created_ms: now,
        last_seen_ms: now,
        push_subscriptions: Vec::new(),
        push_prefs: PushPrefs::default(),
        expires_ms: ttl_ms.map(|ttl| now.saturating_add(ttl)),
    };
    state.devices.push(device.clone());
    state.pairing = None;
    save_unlocked(dir, &state)?;
    Ok(Ok(device))
}

pub fn find_token(dir: &Path, token: &str, now: u64) -> Result<Option<DeviceView>> {
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    let Some(index) = state.devices.iter().position(|d| constant_time_eq(d.token.as_bytes(), token.as_bytes())) else {
        return Ok(None);
    };
    if device_expired(&state.devices[index], now) {
        state.devices.remove(index);
        save_unlocked(dir, &state)?;
        return Ok(None);
    }
    if now.saturating_sub(state.devices[index].last_seen_ms) >= 30_000 {
        state.devices[index].last_seen_ms = now;
        save_unlocked(dir, &state)?;
    }
    Ok(Some(DeviceView::from(&state.devices[index])))
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn revoke(dir: &Path, selector: &str) -> Result<Option<String>> {
    let selector = selector.trim();
    if selector.is_empty() {
        bail!("give a device id or id prefix");
    }
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    let exact = state.devices.iter().position(|d| d.id == selector);
    let index = match exact {
        Some(index) => Some(index),
        None => {
            let matches: Vec<usize> =
                state.devices.iter().enumerate().filter(|(_, d)| d.id.starts_with(selector)).map(|(i, _)| i).collect();
            if matches.len() > 1 {
                bail!("device prefix {selector:?} matches {} devices; give a longer prefix", matches.len());
            }
            matches.into_iter().next()
        }
    };
    let Some(index) = index else { return Ok(None) };
    let removed = state.devices.remove(index);
    save_unlocked(dir, &state)?;
    Ok(Some(removed.id))
}

/// Remove every paired device and return how many were revoked.
pub fn revoke_all(dir: &Path) -> Result<usize> {
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    let removed = state.devices.len();
    if removed > 0 {
        state.devices.clear();
        save_unlocked(dir, &state)?;
    }
    Ok(removed)
}

/// Generate a random P-256 secret key using the crate's thread-local CSPRNG.
pub fn random_p256_secret() -> p256::SecretKey {
    loop {
        let mut bytes = [0u8; 32];
        rand::thread_rng().fill(&mut bytes);
        if let Ok(secret) = p256::SecretKey::from_slice(&bytes) {
            return secret;
        }
    }
}

fn generate_vapid_keys() -> VapidKeys {
    let secret = random_p256_secret();
    let public_point = secret.public_key().to_sec1_point(false);
    VapidKeys {
        private_key: URL_SAFE_NO_PAD.encode(secret.to_bytes()),
        public_key: URL_SAFE_NO_PAD.encode(public_point.as_bytes()),
    }
}

/// Return persisted VAPID keys, generating and saving a new P-256 keypair once if absent.
pub fn ensure_vapid_keys(dir: &Path) -> Result<VapidKeys> {
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    if let Some(keys) = state.vapid.clone() {
        return Ok(keys);
    }
    let keys = generate_vapid_keys();
    state.vapid = Some(keys.clone());
    save_unlocked(dir, &state)?;
    Ok(keys)
}

pub fn decode_b64url(input: &str) -> Result<Vec<u8>> {
    let trimmed = input.trim().trim_end_matches('=');
    URL_SAFE_NO_PAD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(trimmed))
        .with_context(|| "invalid base64url encoding")
}

/// Validate a browser PushSubscription payload before persisting it.
pub fn validate_push_subscription(sub: &PushSubscription) -> Result<()> {
    let endpoint = sub.endpoint.trim();
    if endpoint.len() > 2048 {
        bail!("push endpoint URL is too long");
    }
    let url =
        reqwest::Url::parse(endpoint).map_err(|_| anyhow::anyhow!("push endpoint must be a valid https:// URL"))?;
    if url.scheme() != "https" {
        bail!("push endpoint must be a valid https:// URL");
    }
    if !url.username().is_empty() || url.password().is_some() {
        bail!("push endpoint must not include credentials");
    }
    let Some(raw_host) = url.host_str() else {
        bail!("push endpoint missing host");
    };
    let ip_candidate = raw_host.trim_start_matches('[').trim_end_matches(']');
    if ip_candidate.parse::<std::net::IpAddr>().is_ok() {
        bail!("push endpoint must not be an IP address");
    }
    let host = raw_host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty()
        || host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || !host.contains('.')
    {
        bail!("push endpoint must use a public push service host");
    }
    let p256dh = decode_b64url(&sub.p256dh).context("invalid p256dh key")?;
    if p256dh.len() != 65 || p256dh[0] != 0x04 {
        bail!("p256dh must be a 65-byte uncompressed P-256 public key");
    }
    p256::PublicKey::from_sec1_bytes(&p256dh)
        .map_err(|_| anyhow::anyhow!("p256dh is not a valid P-256 curve point"))?;
    let auth = decode_b64url(&sub.auth).context("invalid auth secret")?;
    if auth.len() != 16 {
        bail!("auth secret must be 16 bytes");
    }
    Ok(())
}

pub fn device_push_status(dir: &Path, device_id: &str) -> Result<Option<(Vec<PushSubscription>, PushPrefs)>> {
    let state = load(dir)?;
    Ok(state.devices.iter().find(|d| d.id == device_id).map(|d| (d.push_subscriptions.clone(), d.push_prefs)))
}

pub fn upsert_push_subscription(
    dir: &Path,
    device_id: &str,
    mut sub: PushSubscription,
    prefs: Option<PushPrefs>,
) -> Result<Option<(Vec<PushSubscription>, PushPrefs)>> {
    sub.endpoint = sub.endpoint.trim().to_string();
    sub.p256dh = sub.p256dh.trim().trim_end_matches('=').to_string();
    sub.auth = sub.auth.trim().trim_end_matches('=').to_string();
    validate_push_subscription(&sub)?;
    if sub.created_ms == 0 {
        sub.created_ms = now_ms();
    }

    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    let Some(device) = state.devices.iter_mut().find(|d| d.id == device_id) else {
        return Ok(None);
    };
    if let Some(existing) = device.push_subscriptions.iter_mut().find(|s| s.endpoint == sub.endpoint) {
        *existing = sub;
    } else {
        device.push_subscriptions.push(sub);
        while device.push_subscriptions.len() > MAX_SUBSCRIPTIONS_PER_DEVICE {
            device.push_subscriptions.remove(0);
        }
    }
    if let Some(prefs) = prefs {
        device.push_prefs = prefs;
    }
    let out = (device.push_subscriptions.clone(), device.push_prefs);
    save_unlocked(dir, &state)?;
    Ok(Some(out))
}

pub fn remove_push_subscription(
    dir: &Path,
    device_id: &str,
    endpoint: Option<&str>,
) -> Result<Option<(Vec<PushSubscription>, PushPrefs)>> {
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    let Some(device) = state.devices.iter_mut().find(|d| d.id == device_id) else {
        return Ok(None);
    };
    let before = device.push_subscriptions.len();
    match endpoint.map(str::trim).filter(|e| !e.is_empty()) {
        Some(ep) => device.push_subscriptions.retain(|s| s.endpoint != ep),
        None => device.push_subscriptions.clear(),
    }
    let out = (device.push_subscriptions.clone(), device.push_prefs);
    if device.push_subscriptions.len() != before {
        save_unlocked(dir, &state)?;
    }
    Ok(Some(out))
}

pub fn update_push_prefs(dir: &Path, device_id: &str, prefs: PushPrefs) -> Result<Option<PushPrefs>> {
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    let Some(device) = state.devices.iter_mut().find(|d| d.id == device_id) else {
        return Ok(None);
    };
    device.push_prefs = prefs;
    save_unlocked(dir, &state)?;
    Ok(Some(prefs))
}

pub fn all_push_targets(dir: &Path) -> Result<Vec<PushTarget>> {
    let state = load(dir)?;
    Ok(state
        .devices
        .into_iter()
        .filter(|d| !d.push_subscriptions.is_empty())
        .map(|d| PushTarget { device_id: d.id, prefs: d.push_prefs, subscriptions: d.push_subscriptions })
        .collect())
}

pub fn prune_push_endpoints(dir: &Path, endpoints: &[String]) -> Result<usize> {
    if endpoints.is_empty() {
        return Ok(0);
    }
    let _lock = StateLock::acquire(dir)?;
    let mut state = load_unlocked(dir)?;
    let mut removed = 0usize;
    for device in &mut state.devices {
        let before = device.push_subscriptions.len();
        device.push_subscriptions.retain(|s| !endpoints.iter().any(|e| e == &s.endpoint));
        removed += before.saturating_sub(device.push_subscriptions.len());
    }
    if removed > 0 {
        save_unlocked(dir, &state)?;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("herdr-pwa-{name}-{}-{}", std::process::id(), random_hex(4)));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn pairing_code_is_one_time_and_creates_a_device() {
        let dir = temp_dir("pair");
        assert!(current_pairing(&dir, 1_000).unwrap().is_none());
        let pairing = current_or_new_pairing(&dir, false, 1_000).unwrap();
        assert!(pairing.code.contains('-'));
        assert_eq!(current_pairing(&dir, 1_100).unwrap().unwrap().code, pairing.code);
        assert_eq!(current_or_new_pairing(&dir, false, 1_100).unwrap().code, pairing.code);
        let device = pair_device(&dir, &pairing.code.to_lowercase(), Some("iPhone"), 1_200).unwrap().unwrap();
        assert_eq!(device.name, "iPhone");
        assert!(current_pairing(&dir, 1_250).unwrap().is_none());
        assert_eq!(pair_device(&dir, &pairing.code, None, 1_300).unwrap().unwrap_err(), PairError::InvalidCode);
        let state = load(&dir).unwrap();
        assert_eq!(state.devices.len(), 1);
        assert!(find_token(&dir, &device.token, 1_400).unwrap().is_some());
        assert!(has_device(&dir, &device.id).unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn expired_code_is_rejected_and_cleared() {
        let dir = temp_dir("expire");
        let pairing = current_or_new_pairing(&dir, false, 10).unwrap();
        assert!(current_pairing(&dir, pairing.expires_ms).unwrap().is_none());
        let result = pair_device(&dir, &pairing.code, None, pairing.expires_ms).unwrap();
        assert_eq!(result.unwrap_err(), PairError::Expired);
        assert!(load(&dir).unwrap().pairing.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn wrong_attempts_invalidate_pairing_code() {
        let dir = temp_dir("attempts");
        let pairing = current_or_new_pairing(&dir, true, 100).unwrap();
        for _ in 0..(MAX_PAIR_ATTEMPTS - 1) {
            let err = pair_device(&dir, "WRONG-CODE", None, 200).unwrap().unwrap_err();
            assert_eq!(err, PairError::InvalidCode);
        }
        let err = pair_device(&dir, "WRONG-CODE", None, 200).unwrap().unwrap_err();
        assert_eq!(err, PairError::TooManyAttempts);
        assert!(load(&dir).unwrap().pairing.is_none());
        let err = pair_device(&dir, &pairing.code, None, 200).unwrap().unwrap_err();
        assert_eq!(err, PairError::InvalidCode);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revoke_accepts_id_prefix_and_rejects_token() {
        let dir = temp_dir("revoke");
        let pairing = current_or_new_pairing(&dir, true, 10).unwrap();
        let device = pair_device(&dir, &pairing.code, None, 10).unwrap().unwrap();
        let prefix = &device.id[..4];
        assert_eq!(revoke(&dir, prefix).unwrap().as_deref(), Some(device.id.as_str()));
        assert!(find_token(&dir, &device.token, 20).unwrap().is_none());
        assert!(!has_device(&dir, &device.id).unwrap());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn revoke_rejects_ambiguous_prefix() {
        let dir = temp_dir("ambiguous");
        let state = Persisted {
            devices: vec![
                Device {
                    id: "abcd1111".into(),
                    name: "Phone 1".into(),
                    token: random_hex(TOKEN_BYTES),
                    created_ms: 10,
                    last_seen_ms: 10,
                    push_subscriptions: Vec::new(),
                    push_prefs: PushPrefs::default(),
                    expires_ms: None,
                },
                Device {
                    id: "abcd2222".into(),
                    name: "Phone 2".into(),
                    token: random_hex(TOKEN_BYTES),
                    created_ms: 20,
                    last_seen_ms: 20,
                    push_subscriptions: Vec::new(),
                    push_prefs: PushPrefs::default(),
                    expires_ms: None,
                },
            ],
            pairing: None,
            vapid: None,
            relay_secret: None,
        };
        save_unlocked(&dir, &state).unwrap();
        assert!(revoke(&dir, "ab").is_err());
        assert_eq!(load(&dir).unwrap().devices.len(), 2);
        assert_eq!(revoke(&dir, "abcd1").unwrap().as_deref(), Some("abcd1111"));
        assert_eq!(load(&dir).unwrap().devices.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn vapid_keys_persist_and_push_subscriptions_work() {
        let dir = temp_dir("push");
        let k1 = ensure_vapid_keys(&dir).unwrap();
        let k2 = ensure_vapid_keys(&dir).unwrap();
        assert_eq!(k1, k2);
        assert_eq!(decode_b64url(&k1.private_key).unwrap().len(), 32);
        assert_eq!(decode_b64url(&k1.public_key).unwrap().len(), 65);

        let pairing = current_or_new_pairing(&dir, true, 10).unwrap();
        let device = pair_device(&dir, &pairing.code, Some("iPhone"), 10).unwrap().unwrap();
        assert_eq!(
            device.push_prefs,
            PushPrefs { blocked: true, done: true, error: true, finished: false, include_body: false }
        );

        let ua = random_p256_secret();
        let p256dh = URL_SAFE_NO_PAD.encode(ua.public_key().to_sec1_point(false).as_bytes());
        let auth = URL_SAFE_NO_PAD.encode([7u8; 16]);
        let sub = PushSubscription {
            endpoint: "https://web.push.apple.com/test-sub-1".into(),
            p256dh,
            auth,
            created_ms: 100,
        };
        let (subs, prefs) = upsert_push_subscription(&dir, &device.id, sub.clone(), None).unwrap().unwrap();
        assert_eq!(subs.len(), 1);
        assert!(prefs.blocked && prefs.done && prefs.error && !prefs.finished);

        // Updating prefs persists cleanly.
        let updated = update_push_prefs(&dir, &device.id, PushPrefs { finished: true, ..prefs }).unwrap().unwrap();
        assert!(updated.finished);

        // Targets include the subscribed device.
        let targets = all_push_targets(&dir).unwrap();
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[0].device_id, device.id);

        // Pruning stale endpoint removes it.
        assert_eq!(prune_push_endpoints(&dir, std::slice::from_ref(&sub.endpoint)).unwrap(), 1);
        assert!(all_push_targets(&dir).unwrap().is_empty());

        // Invalid endpoint is rejected.
        let bad = PushSubscription { endpoint: "http://insecure.example/push".into(), ..sub };
        assert!(upsert_push_subscription(&dir, &device.id, bad, None).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn relay_secret_persists_and_hashes_match_worker_contract() {
        let dir = temp_dir("relay");
        let s1 = ensure_relay_secret(&dir).unwrap();
        let s2 = ensure_relay_secret(&dir).unwrap();
        assert_eq!(s1, s2);
        assert!(s1.len() >= 40);

        let id = derive_bridge_id(&s1);
        assert_eq!(id.len(), 22);
        assert!(id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));

        assert_eq!(hash_pairing_code("abcd-1234"), hash_pairing_code("ABCD1234"));
        assert_eq!(hash_pairing_code("ABCD-1234").len(), 64);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn state_dir_and_file_permissions_are_tightened_on_load() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("perms");
        let pairing = current_or_new_pairing(&dir, true, 10).unwrap();
        pair_device(&dir, &pairing.code, None, 10).unwrap().unwrap();
        let file = state_file(&dir);

        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o644);

        load(&dir).unwrap();
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn push_subscription_endpoint_must_be_public_https_host() {
        let ua = random_p256_secret();
        let p256dh = URL_SAFE_NO_PAD.encode(ua.public_key().to_sec1_point(false).as_bytes());
        let auth = URL_SAFE_NO_PAD.encode([9u8; 16]);
        let sub = |endpoint: &str| PushSubscription {
            endpoint: endpoint.into(),
            p256dh: p256dh.clone(),
            auth: auth.clone(),
            created_ms: 0,
        };

        for ok in [
            "https://web.push.apple.com/abc",
            "https://fcm.googleapis.com/fcm/send/xyz",
            "https://updates.push.services.mozilla.com/wpush/v2/abc",
        ] {
            validate_push_subscription(&sub(ok)).unwrap_or_else(|err| panic!("{ok} should be accepted: {err}"));
        }
        for bad in [
            "http://web.push.apple.com/abc",
            "https://127.0.0.1/push",
            "https://[::1]/push",
            "https://localhost/push",
            "https://push.localhost/abc",
            "https://printer.local/abc",
            "https://metadata.google.internal/abc",
            "https://intranet/push",
            "https://user:pass@web.push.apple.com/abc",
            "not a url",
        ] {
            assert!(validate_push_subscription(&sub(bad)).is_err(), "{bad} should be rejected");
        }
    }

    #[test]
    fn device_ttl_expires_tokens_and_revoke_all_clears_devices() {
        let dir = temp_dir("ttl");
        let pairing = current_or_new_pairing(&dir, true, 1_000).unwrap();
        let device = pair_device_with_ttl(&dir, &pairing.code, Some("Temp"), 1_000, Some(5_000)).unwrap().unwrap();
        assert_eq!(device.expires_ms, Some(6_000));
        assert!(find_token(&dir, &device.token, 5_999).unwrap().is_some());
        assert!(find_token(&dir, &device.token, 6_000).unwrap().is_none());
        assert!(!has_device(&dir, &device.id).unwrap());

        let pairing = current_or_new_pairing(&dir, true, 7_000).unwrap();
        let d1 = pair_device(&dir, &pairing.code, None, 7_000).unwrap().unwrap();
        assert!(d1.expires_ms.is_none());
        let pairing = current_or_new_pairing(&dir, true, 8_000).unwrap();
        pair_device(&dir, &pairing.code, None, 8_000).unwrap().unwrap();
        assert_eq!(revoke_all(&dir).unwrap(), 2);
        assert!(list_devices(&dir).unwrap().is_empty());
        assert_eq!(revoke_all(&dir).unwrap(), 0);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_push_prefs_keep_body_and_new_devices_default_to_private() {
        let legacy: PushPrefs = serde_json::from_str(r#"{"blocked":true,"done":true,"error":true}"#).unwrap();
        assert!(legacy.include_body);
        assert!(!PushPrefs::default().include_body);
    }

    #[test]
    fn rotate_relay_secret_changes_bridge_id_and_persists() {
        let dir = temp_dir("rotate");
        let first = ensure_relay_secret(&dir).unwrap();
        let rotated = rotate_relay_secret(&dir).unwrap();
        assert_ne!(first, rotated);
        assert_eq!(ensure_relay_secret(&dir).unwrap(), rotated);
        assert_ne!(derive_bridge_id(&first), derive_bridge_id(&rotated));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
