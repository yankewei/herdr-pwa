//! Pairing codes, paired devices and their persistent state.

use anyhow::{Context, Result, bail};
use rand::Rng;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

pub const PAIRING_TTL_MS: u64 = 5 * 60 * 1000;
pub const MAX_PAIR_ATTEMPTS: u8 = 5;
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub token: String,
    pub created_ms: u64,
    pub last_seen_ms: u64,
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
}

impl From<&Device> for DeviceView {
    fn from(d: &Device) -> Self {
        DeviceView { id: d.id.clone(), name: d.name.clone(), created_ms: d.created_ms, last_seen_ms: d.last_seen_ms }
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

fn ensure_dir(dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(dir)?;
    Ok(())
}

fn load_unlocked(dir: &Path) -> Result<Persisted> {
    let path = state_file(dir);
    match std::fs::read(&path) {
        Ok(bytes) => serde_json::from_slice(&bytes).with_context(|| format!("parse {}", path.display())),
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

pub fn list_devices(dir: &Path) -> Result<Vec<DeviceView>> {
    Ok(load(dir)?.devices.iter().map(DeviceView::from).collect())
}

pub fn has_device(dir: &Path, device_id: &str) -> Result<bool> {
    let state = load(dir)?;
    Ok(state.devices.iter().any(|d| d.id == device_id))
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
pub fn pair_device(dir: &Path, code: &str, name: Option<&str>, now: u64) -> Result<Result<Device, PairError>> {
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
    let device = Device { id: random_hex(8), name, token: random_hex(TOKEN_BYTES), created_ms: now, last_seen_ms: now };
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
                },
                Device {
                    id: "abcd2222".into(),
                    name: "Phone 2".into(),
                    token: random_hex(TOKEN_BYTES),
                    created_ms: 20,
                    last_seen_ms: 20,
                },
            ],
            pairing: None,
        };
        save_unlocked(&dir, &state).unwrap();
        assert!(revoke(&dir, "ab").is_err());
        assert_eq!(load(&dir).unwrap().devices.len(), 2);
        assert_eq!(revoke(&dir, "abcd1").unwrap().as_deref(), Some("abcd1111"));
        assert_eq!(load(&dir).unwrap().devices.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
