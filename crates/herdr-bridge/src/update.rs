//! Self-update support for the `herdr-bridge` CLI.

use anyhow::{Context, Result, bail};
use flate2::read::GzDecoder;
use semver::Version;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::Notify;

const DEFAULT_REPO: &str = "yankewei/herdr-pwa";
const DEFAULT_API_BASE: &str = "https://api.github.com";
const DEFAULT_DOWNLOAD_BASE: &str = "https://github.com";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_ARCHIVE_BYTES: usize = 64 * 1024 * 1024;
const MAX_CHECKSUM_BYTES: usize = 1024 * 1024;
const MAX_UNPACKED_TAR_BYTES: usize = 256 * 1024 * 1024;
const AUTO_UPDATE_INITIAL_DELAY: Duration = Duration::from_secs(20);
const AUTO_UPDATE_INTERVAL: Duration = Duration::from_secs(12 * 60 * 60);

#[derive(Debug, Clone, Serialize)]
pub struct UpdateOutcome {
    pub current: String,
    pub latest: String,
    pub target: String,
    pub update_available: bool,
    pub updated: bool,
    pub install_path: Option<String>,
    pub restarted: bool,
    pub restart_required: bool,
}

#[derive(Debug, Clone, Default)]
pub struct UpdateRequest {
    pub version: Option<String>,
    pub check_only: bool,
    pub force: bool,
}

#[derive(Debug, Clone)]
pub struct UpdateOptions {
    pub current_version: String,
    pub target: String,
    pub api_base: String,
    pub download_base: String,
    pub repo: String,
    pub install_path: PathBuf,
}

impl UpdateOptions {
    pub fn production(install_path: PathBuf) -> Result<Self> {
        let repo = std::env::var("HERDR_REPO")
            .ok()
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
            .or_else(|| option_env!("HERDR_PWA_GITHUB_REPO").map(str::to_string))
            .unwrap_or_else(|| DEFAULT_REPO.to_string());
        validate_repo(&repo)?;
        Ok(Self {
            current_version: env!("CARGO_PKG_VERSION").to_string(),
            target: detect_target().to_string(),
            api_base: DEFAULT_API_BASE.to_string(),
            download_base: DEFAULT_DOWNLOAD_BASE.to_string(),
            repo,
            install_path,
        })
    }
}

fn validate_repo(repo: &str) -> Result<()> {
    let mut parts = repo.split('/');
    let owner = parts.next().unwrap_or_default();
    let name = parts.next().unwrap_or_default();
    let valid_part = |part: &str| {
        !part.is_empty()
            && part != "."
            && part != ".."
            && part.chars().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
    };
    if parts.next().is_some() || !valid_part(owner) || !valid_part(name) {
        bail!("invalid GitHub repository {repo:?} (expected owner/name)");
    }
    Ok(())
}

fn detect_target_for(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("aarch64-apple-darwin"),
        ("macos", "x86_64") => Some("x86_64-apple-darwin"),
        ("linux", "x86_64") => Some("x86_64-unknown-linux-musl"),
        ("linux", "aarch64") => Some("aarch64-unknown-linux-musl"),
        _ => None,
    }
}

pub fn detect_target() -> &'static str {
    detect_target_for(std::env::consts::OS, std::env::consts::ARCH).unwrap_or("unsupported")
}

fn normalized_tag(version: &str) -> String {
    let trimmed = version.trim();
    if trimmed.starts_with('v') { trimmed.to_string() } else { format!("v{trimmed}") }
}

fn parse_version(value: &str) -> Result<Version> {
    Version::parse(value.trim().trim_start_matches('v')).with_context(|| format!("invalid version {value:?}"))
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

fn parse_checksum(checksums: &str, asset: &str) -> Result<String> {
    for line in checksums.lines() {
        let mut parts = line.split_whitespace();
        let Some(hash) = parts.next() else { continue };
        let Some(name) = parts.next() else { continue };
        let name = name.trim_start_matches('*');
        if name == asset {
            if hash.len() == 64 && hash.chars().all(|ch| ch.is_ascii_hexdigit()) {
                return Ok(hash.to_ascii_lowercase());
            }
            bail!("invalid checksum for {asset}");
        }
    }
    bail!("checksums.txt does not contain {asset}");
}

fn verify_checksum(bytes: &[u8], expected: &str) -> Result<()> {
    let actual = sha256_hex(bytes);
    if !actual.eq_ignore_ascii_case(expected) {
        bail!("checksum mismatch for release archive (expected {expected}, got {actual})");
    }
    Ok(())
}

fn parse_tar_size(field: &[u8]) -> Result<usize> {
    let raw: Vec<u8> = field.iter().copied().take_while(|&byte| byte != 0).collect();
    let text = String::from_utf8_lossy(&raw);
    let text = text.trim();
    if text.is_empty() {
        return Ok(0);
    }
    usize::from_str_radix(text, 8).with_context(|| format!("invalid tar entry size {text:?}"))
}

fn normalize_tar_name(name: &str) -> &str {
    let mut trimmed = name.trim_end_matches('\0');
    while let Some(rest) = trimmed.strip_prefix("./") {
        trimmed = rest;
    }
    trimmed.trim_start_matches('/')
}

fn extract_binary_from_tar_gz(archive: &[u8]) -> Result<Vec<u8>> {
    let decoder = GzDecoder::new(archive);
    let mut tar = Vec::new();
    decoder.take((MAX_UNPACKED_TAR_BYTES as u64) + 1).read_to_end(&mut tar).context("decompress release archive")?;
    if tar.len() > MAX_UNPACKED_TAR_BYTES {
        bail!("release archive is too large");
    }

    let mut offset = 0usize;
    while offset + 512 <= tar.len() {
        let header = &tar[offset..offset + 512];
        if header.iter().all(|&byte| byte == 0) {
            break;
        }
        let name_end = header[..100].iter().position(|&byte| byte == 0).unwrap_or(100);
        let name = String::from_utf8_lossy(&header[..name_end]);
        let size = parse_tar_size(&header[124..136])?;
        let typeflag = header[156];
        let data_start = offset + 512;
        let data_end = data_start.checked_add(size).context("tar entry overflow")?;
        if data_end > tar.len() {
            bail!("truncated tar entry {name:?}");
        }
        if matches!(typeflag, 0 | b'0') && normalize_tar_name(&name) == "herdr-bridge" {
            return Ok(tar[data_start..data_end].to_vec());
        }
        let padded = size.div_ceil(512) * 512;
        offset = data_start.checked_add(padded).context("tar entry overflow")?;
    }
    bail!("release archive does not contain the herdr-bridge binary")
}

fn install_binary(install_path: &Path, bytes: &[u8]) -> Result<()> {
    let parent = install_path.parent().filter(|path| !path.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    let file_name = install_path.file_name().and_then(|name| name.to_str()).unwrap_or("herdr-bridge");
    let tmp = parent.join(format!(".{file_name}.update.{}.{}", std::process::id(), crate::state::random_hex(4)));

    let write_result = (|| -> Result<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new().write(true).create_new(true).mode(0o755).open(&tmp)?
        };
        #[cfg(not(unix))]
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(bytes).with_context(|| format!("write {}", tmp.display()))?;
        file.sync_all().with_context(|| format!("sync {}", tmp.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755))
                .with_context(|| format!("chmod {}", tmp.display()))?;
        }
        Ok(())
    })();
    if let Err(err) = write_result {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp, install_path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("replace {}", install_path.display()));
    }
    #[cfg(unix)]
    if let Ok(dir) = std::fs::File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

async fn fetch_latest_tag(client: &reqwest::Client, opts: &UpdateOptions) -> Result<String> {
    let url = format!("{}/repos/{}/releases/latest", opts.api_base.trim_end_matches('/'), opts.repo);
    let res = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .with_context(|| format!("request {url}"))?;
    if !res.status().is_success() {
        bail!("GET {url} failed with {}", res.status());
    }
    let body = res.bytes().await.with_context(|| format!("read response from {url}"))?;
    let value: serde_json::Value =
        serde_json::from_slice(&body).with_context(|| format!("parse response from {url}"))?;
    let tag = value
        .get("tag_name")
        .and_then(|tag| tag.as_str())
        .filter(|tag| !tag.trim().is_empty())
        .context("GitHub release response did not include tag_name")?;
    Ok(tag.trim().to_string())
}

async fn download_bytes(client: &reqwest::Client, url: &str, max_bytes: usize) -> Result<Vec<u8>> {
    let mut res = client.get(url).send().await.with_context(|| format!("request {url}"))?;
    if !res.status().is_success() {
        bail!("GET {url} failed with {}", res.status());
    }
    if let Some(length) = res.content_length()
        && length > max_bytes as u64
    {
        bail!("response from {url} is too large ({length} bytes)");
    }
    let mut out = Vec::new();
    while let Some(chunk) = res.chunk().await.with_context(|| format!("read response from {url}"))? {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            bail!("response from {url} is too large (more than {max_bytes} bytes)");
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

async fn install_release(client: &reqwest::Client, opts: &UpdateOptions, tag: &str) -> Result<()> {
    let asset = format!("herdr-bridge-{}.tar.gz", opts.target);
    let base = format!("{}/{}/releases/download/{tag}", opts.download_base.trim_end_matches('/'), opts.repo);
    let archive_url = format!("{base}/{asset}");
    let checksums_url = format!("{base}/checksums.txt");

    let archive = download_bytes(client, &archive_url, MAX_ARCHIVE_BYTES).await?;
    let checksums = download_bytes(client, &checksums_url, MAX_CHECKSUM_BYTES).await?;
    let checksums_text = String::from_utf8_lossy(&checksums);
    let expected = parse_checksum(&checksums_text, &asset)?;
    verify_checksum(&archive, &expected)?;
    let binary = extract_binary_from_tar_gz(&archive).context("extract release binary")?;
    install_binary(&opts.install_path, &binary)?;
    Ok(())
}

pub async fn run_update(opts: &UpdateOptions, request: &UpdateRequest) -> Result<UpdateOutcome> {
    let current_version = parse_version(&opts.current_version)
        .with_context(|| format!("invalid current version {:?}", opts.current_version))?;
    let client = reqwest::Client::builder()
        .user_agent(format!("herdr-bridge/{}", opts.current_version))
        .connect_timeout(Duration::from_secs(10))
        .timeout(REQUEST_TIMEOUT)
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .context("build HTTP client")?;

    let requested = request
        .version
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && !value.eq_ignore_ascii_case("latest"));
    let tag = match requested {
        Some(version) => normalized_tag(version),
        None => fetch_latest_tag(&client, opts).await?,
    };
    let latest_version = parse_version(&tag)?;
    let update_available = latest_version > current_version;
    let should_install = match requested {
        Some(_) => request.force || latest_version != current_version,
        None => request.force || update_available,
    };

    let mut outcome = UpdateOutcome {
        current: current_version.to_string(),
        latest: latest_version.to_string(),
        target: opts.target.clone(),
        update_available,
        updated: false,
        install_path: None,
        restarted: false,
        restart_required: false,
    };

    if request.check_only || !should_install {
        return Ok(outcome);
    }
    if opts.target == "unsupported" {
        bail!("automatic updates are not supported on {} {}", std::env::consts::OS, std::env::consts::ARCH);
    }

    install_release(&client, opts, &tag).await?;
    outcome.updated = true;
    outcome.install_path = Some(opts.install_path.display().to_string());
    Ok(outcome)
}

/// Refresh the embedded Herdr app mod using the newly installed executable, so
/// the mod matches the new binary's compile-time embedded resources.
pub fn refresh_embedded_mod(exe: &Path) -> Result<()> {
    let output = std::process::Command::new(exe)
        .arg("__refresh-mod")
        .output()
        .with_context(|| format!("run {}", exe.display()))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        bail!("{} __refresh-mod exited with {}: {}", exe.display(), output.status, stderr.trim());
    }
    Ok(())
}

/// Background check used by the managed bridge service. When an update is
/// installed atomically, the new executable path is published and `notify` is
/// signalled so the server can shut down and re-exec the new binary.
pub async fn auto_update_loop(install_path: PathBuf, notify: Arc<Notify>, restart_path: Arc<Mutex<Option<PathBuf>>>) {
    tokio::time::sleep(AUTO_UPDATE_INITIAL_DELAY).await;
    loop {
        let opts = match UpdateOptions::production(install_path.clone()) {
            Ok(opts) => opts,
            Err(err) => {
                eprintln!("herdr-bridge: auto-update disabled: {err:#}");
                return;
            }
        };
        match run_update(&opts, &UpdateRequest::default()).await {
            Ok(outcome) if outcome.updated => {
                if let Err(err) = refresh_embedded_mod(&install_path) {
                    eprintln!("herdr-bridge: failed to refresh Herdr mod: {err:#}");
                }
                eprintln!("herdr-bridge: updated {} -> {}; restarting", outcome.current, outcome.latest);
                if let Ok(mut slot) = restart_path.lock() {
                    *slot = Some(install_path);
                }
                notify.notify_one();
                return;
            }
            Ok(_) => {}
            Err(err) => eprintln!("herdr-bridge: auto-update check failed: {err:#}"),
        }
        tokio::time::sleep(AUTO_UPDATE_INTERVAL).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::Router;
    use axum::extract::State;
    use axum::routing::get;
    use flate2::Compression;
    use flate2::write::GzEncoder;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "herdr-pwa-update-{name}-{}-{}",
            std::process::id(),
            crate::state::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn tar_gz(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let mut tar = Vec::new();
        for (name, data) in entries {
            let mut header = [0u8; 512];
            let name_bytes = name.as_bytes();
            header[..name_bytes.len()].copy_from_slice(name_bytes);
            let size = format!("{:011o}\0", data.len());
            header[124..136].copy_from_slice(size.as_bytes());
            header[156] = b'0';
            header[257..263].copy_from_slice(b"ustar\0");
            header[263..265].copy_from_slice(b"00");
            let checksum: u32 = header.iter().map(|&byte| byte as u32).sum();
            let checksum_text = format!("{checksum:06o}\0 ");
            header[148..156].copy_from_slice(checksum_text.as_bytes());
            tar.extend_from_slice(&header);
            tar.extend_from_slice(data);
            let pad = (512 - data.len() % 512) % 512;
            tar.extend(std::iter::repeat_n(0u8, pad));
        }
        tar.extend(std::iter::repeat_n(0u8, 1024));
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&tar).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn matches_targets_and_validates_repo_slugs() {
        assert_eq!(detect_target_for("macos", "aarch64"), Some("aarch64-apple-darwin"));
        assert_eq!(detect_target_for("macos", "x86_64"), Some("x86_64-apple-darwin"));
        assert_eq!(detect_target_for("linux", "x86_64"), Some("x86_64-unknown-linux-musl"));
        assert_eq!(detect_target_for("linux", "aarch64"), Some("aarch64-unknown-linux-musl"));
        assert_eq!(detect_target_for("windows", "x86_64"), None);
        assert!(validate_repo("yankewei/herdr-pwa").is_ok());
        assert!(validate_repo("owner/repo").is_ok());
        assert!(validate_repo("no-slash").is_err());
        assert!(validate_repo("../evil/repo").is_err());
        assert!(validate_repo("../evil").is_err());
        assert!(validate_repo("owner/..").is_err());
        assert!(validate_repo("./repo").is_err());
    }

    #[test]
    fn normalizes_tags_and_compares_versions() {
        assert_eq!(normalized_tag("0.2.0"), "v0.2.0");
        assert_eq!(normalized_tag("v0.2.0"), "v0.2.0");
        assert_eq!(parse_version("v0.2.0").unwrap(), Version::new(0, 2, 0));
        assert!(parse_version("v0.2.0").unwrap() > parse_version("0.1.0").unwrap());
    }

    #[test]
    fn parses_checksums_and_rejects_mismatches() {
        let hash = sha256_hex(b"archive");
        let text = format!("deadbeef  other.tar.gz\n{hash}  herdr-bridge-test.tar.gz\n");
        assert_eq!(parse_checksum(&text, "herdr-bridge-test.tar.gz").unwrap(), hash);
        assert!(parse_checksum(&text, "missing.tar.gz").is_err());
        verify_checksum(b"archive", &hash).unwrap();
        assert!(verify_checksum(b"tampered", &hash).is_err());
    }

    #[test]
    fn extracts_herdr_bridge_from_tar_gz() {
        let archive = tar_gz(&[("README.txt", b"hello"), ("./herdr-bridge", b"new-binary")]);
        assert_eq!(extract_binary_from_tar_gz(&archive).unwrap(), b"new-binary");
        let missing = tar_gz(&[("other", b"nope")]);
        assert!(extract_binary_from_tar_gz(&missing).is_err());
    }

    #[test]
    fn installs_binary_atomically_with_executable_mode() {
        let dir = temp_dir("install");
        let path = dir.join("herdr-bridge");
        std::fs::write(&path, b"old-binary").unwrap();
        install_binary(&path, b"new-binary").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"new-binary");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o755);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[derive(Clone)]
    struct MockState {
        archive: Arc<Vec<u8>>,
        checksums: Arc<String>,
        tag: Arc<str>,
    }

    async fn mock_latest(State(st): State<MockState>) -> axum::Json<serde_json::Value> {
        axum::Json(serde_json::json!({ "tag_name": st.tag.as_ref() }))
    }

    async fn mock_checksums(State(st): State<MockState>) -> String {
        st.checksums.as_ref().clone()
    }

    async fn mock_archive(State(st): State<MockState>) -> Vec<u8> {
        st.archive.as_ref().clone()
    }

    #[tokio::test]
    async fn downloads_verifies_and_installs_a_release() {
        let binary = b"#!/bin/sh\necho new\n";
        let archive = tar_gz(&[("herdr-bridge", binary)]);
        let archive_hash = sha256_hex(&archive);
        let asset = "herdr-bridge-test-target.tar.gz";
        let state = MockState {
            archive: Arc::new(archive),
            checksums: Arc::new(format!("{archive_hash}  {asset}\n")),
            tag: Arc::from("v0.2.0"),
        };
        let app = Router::new()
            .route("/repos/test/repo/releases/latest", get(mock_latest))
            .route("/test/repo/releases/download/v0.2.0/{asset}", get(mock_archive))
            .route("/test/repo/releases/download/v0.2.0/checksums.txt", get(mock_checksums))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = temp_dir("e2e");
        let install_path = dir.join("herdr-bridge");
        std::fs::write(&install_path, b"old").unwrap();
        let opts = UpdateOptions {
            current_version: "0.1.0".into(),
            target: "test-target".into(),
            api_base: format!("http://{addr}"),
            download_base: format!("http://{addr}"),
            repo: "test/repo".into(),
            install_path: install_path.clone(),
        };

        let check = run_update(&opts, &UpdateRequest { check_only: true, ..Default::default() }).await.unwrap();
        assert!(check.update_available);
        assert!(!check.updated);
        assert_eq!(std::fs::read(&install_path).unwrap(), b"old");

        let outcome = run_update(&opts, &UpdateRequest::default()).await.unwrap();
        assert!(outcome.update_available);
        assert!(outcome.updated);
        assert_eq!(outcome.current, "0.1.0");
        assert_eq!(outcome.latest, "0.2.0");
        assert_eq!(std::fs::read(&install_path).unwrap(), binary);

        let already = UpdateOptions { current_version: "0.2.0".into(), ..opts };
        let outcome = run_update(&already, &UpdateRequest::default()).await.unwrap();
        assert!(!outcome.update_available);
        assert!(!outcome.updated);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn rejects_tampered_release_archive() {
        let archive = tar_gz(&[("herdr-bridge", b"evil")]);
        let asset = "herdr-bridge-test-target.tar.gz";
        let state = MockState {
            archive: Arc::new(archive),
            checksums: Arc::new(format!("{}  {asset}\n", "0".repeat(64))),
            tag: Arc::from("v0.2.0"),
        };
        let app = Router::new()
            .route("/repos/test/repo/releases/latest", get(mock_latest))
            .route("/test/repo/releases/download/v0.2.0/{asset}", get(mock_archive))
            .route("/test/repo/releases/download/v0.2.0/checksums.txt", get(mock_checksums))
            .with_state(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = temp_dir("tampered");
        let install_path = dir.join("herdr-bridge");
        std::fs::write(&install_path, b"old").unwrap();
        let opts = UpdateOptions {
            current_version: "0.1.0".into(),
            target: "test-target".into(),
            api_base: format!("http://{addr}"),
            download_base: format!("http://{addr}"),
            repo: "test/repo".into(),
            install_path: install_path.clone(),
        };
        let err = run_update(&opts, &UpdateRequest::default()).await.unwrap_err();
        assert!(format!("{err:#}").contains("checksum mismatch"));
        assert_eq!(std::fs::read(&install_path).unwrap(), b"old");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
