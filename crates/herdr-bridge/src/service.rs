//! Status checks and background service start/stop used by the CLI and mod.

use crate::config::{Config, state_dir as default_state_dir};
use crate::state;
use anyhow::{Context, Result, anyhow, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PidFile {
    pub pid: u32,
    pub managed: bool,
}

fn pid_path(state_dir: &Path) -> PathBuf {
    state_dir.join("bridge.pid.json")
}

pub fn write_pid(state_dir: &Path, managed: bool) -> Result<()> {
    ensure_state_dir(state_dir)?;
    let file = PidFile { pid: std::process::id(), managed };
    let tmp = state_dir.join(format!("bridge.pid.{}.{}.tmp", std::process::id(), state::random_hex(4)));
    let bytes = serde_json::to_vec_pretty(&file)?;
    let write_res = (|| -> Result<()> {
        #[cfg(unix)]
        let mut f = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp)?
        };
        #[cfg(not(unix))]
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        use std::io::Write;
        f.write_all(&bytes)?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    if let Err(err) = std::fs::rename(&tmp, pid_path(state_dir)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err).context("write bridge.pid.json");
    }
    Ok(())
}

pub fn remove_pid(state_dir: &Path) {
    let path = pid_path(state_dir);
    if let Ok(PidFile { pid, .. }) = read_pid(state_dir)
        && pid == std::process::id()
    {
        let _ = std::fs::remove_file(path);
    }
}

pub fn read_pid(state_dir: &Path) -> Result<PidFile> {
    let bytes = std::fs::read(pid_path(state_dir))?;
    Ok(serde_json::from_slice(&bytes)?)
}

pub fn ensure_state_dir(state_dir: &Path) -> Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(state_dir)?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(state_dir)?;
    Ok(())
}

fn local_connect_addr(addr: SocketAddr) -> SocketAddr {
    let ip = match addr.ip() {
        IpAddr::V4(v4) if v4.is_unspecified() => IpAddr::V4(Ipv4Addr::LOCALHOST),
        IpAddr::V6(v6) if v6.is_unspecified() => IpAddr::V6(Ipv6Addr::LOCALHOST),
        ip => ip,
    };
    SocketAddr::new(ip, addr.port())
}

fn parse_health_response(raw: &[u8]) -> Option<Value> {
    let text = String::from_utf8_lossy(raw);
    let (head, body) = text.split_once("\r\n\r\n").or_else(|| text.split_once("\n\n"))?;
    let status_line = head.lines().next()?.trim();
    let status_code = status_line.split_whitespace().nth(1)?;
    if status_code != "200" {
        return None;
    }
    let value: Value = serde_json::from_str(body.trim()).ok()?;
    if value.get("ok") != Some(&Value::Bool(true)) {
        return None;
    }
    Some(value)
}

/// Ask a running bridge for `/api/health`.
pub async fn health(config: &Config) -> Option<Value> {
    let addr = local_connect_addr(config.listen_addr().ok()?);
    let connect =
        tokio::time::timeout(Duration::from_millis(800), tokio::net::TcpStream::connect(addr)).await.ok()?.ok()?;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut stream = connect;
    let request = "GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n";
    if tokio::time::timeout(Duration::from_millis(800), stream.write_all(request.as_bytes())).await.ok()?.is_err() {
        return None;
    }
    let mut reply = Vec::new();
    tokio::time::timeout(Duration::from_millis(800), stream.read_to_end(&mut reply)).await.ok()?.ok()?;
    parse_health_response(&reply)
}

pub async fn status_json(config_path: &Path, config: &Config, state_dir: &Path) -> Value {
    let health = health(config).await;
    let running = health.is_some();
    let pid = read_pid(state_dir).ok();
    let live_pid = health.as_ref().and_then(|h| h["pid"].as_u64()).map(|pid| pid as u32);
    let matching = pid.as_ref().filter(|p| live_pid == Some(p.pid));
    let resolved_public = config.resolved_public_url();
    let https_url = resolved_public.as_ref().map(|(url, _)| url.clone());
    let public_source = resolved_public.as_ref().map(|(_, source)| *source);
    let relay_url = config.relay_url();
    let bridge_id = relay_url.as_ref().and_then(|_| {
        state::load(state_dir).ok().and_then(|s| s.relay_secret).map(|secret| state::derive_bridge_id(&secret))
    });

    json!({
        "running": running,
        "managed": running && matching.is_some_and(|p| p.managed),
        "connections": health.as_ref().and_then(|h| h["connections"].as_u64()),
        "pid": if running { live_pid } else { None },
        "listen": config.listen,
        "lan_url": config.lan_url(),
        "public_url": config.base_url(),
        "https_url": https_url,
        "public_source": public_source,
        "relay_url": relay_url,
        "relay_connected": running && health.as_ref().and_then(|h| h["relay_connected"].as_bool()).unwrap_or(false),
        "bridge_id": bridge_id,
        "config": config_path.display().to_string(),
        "config_exists": config_path.is_file(),
    })
}

fn spawn_detached(exe: &Path, explicit_config: Option<&Path>, state_dir: &Path) -> Result<std::process::Child> {
    ensure_state_dir(state_dir)?;
    let log_path = state_dir.join("bridge.log");
    #[cfg(unix)]
    let log = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&log_path)?
    };
    #[cfg(not(unix))]
    let log = std::fs::OpenOptions::new().create(true).append(true).open(&log_path)?;
    let log_err = log.try_clone()?;
    let mut cmd = std::process::Command::new(exe);
    if let Some(config_path) = explicit_config {
        cmd.arg("--config").arg(config_path);
    }
    cmd.arg("run")
        .arg("--managed")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::from(log))
        .stderr(std::process::Stdio::from(log_err));
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                libc::setsid();
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NO_WINDOW);
    }
    cmd.spawn().with_context(|| format!("start {}", exe.display()))
}

pub async fn start_service(
    explicit_config: Option<&Path>,
    config_path: &Path,
    config: &Config,
    state_dir: &Path,
) -> Result<Value> {
    let exe = std::env::current_exe().context("locate herdr-bridge executable")?;
    start_service_with_exe(&exe, explicit_config, config_path, config, state_dir).await
}

pub async fn start_service_with_exe(
    exe: &Path,
    explicit_config: Option<&Path>,
    config_path: &Path,
    config: &Config,
    state_dir: &Path,
) -> Result<Value> {
    if health(config).await.is_some() {
        return Ok(status_json(config_path, config, state_dir).await);
    }
    let mut child = spawn_detached(exe, explicit_config, state_dir)?;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        if health(config).await.is_some() {
            return Ok(status_json(config_path, config, state_dir).await);
        }
        if let Ok(Some(status)) = child.try_wait() {
            bail!("bridge exited during startup ({status}); see {}", state_dir.join("bridge.log").display());
        }
    }
    let _ = child.kill();
    bail!("bridge did not become ready; see {}", state_dir.join("bridge.log").display());
}

pub async fn stop_service(config_path: &Path, config: &Config, state_dir: &Path) -> Result<Value> {
    crate::setup::stop_os_service_if_installed();
    let current = health(config).await;
    if current.is_none() {
        let _ = std::fs::remove_file(pid_path(state_dir));
        return Ok(status_json(config_path, config, state_dir).await);
    }
    let running_pid = current.as_ref().and_then(|h| h["pid"].as_u64()).map(|pid| pid as u32);
    let managed_pid = read_pid(state_dir).ok().filter(|p| Some(p.pid) == running_pid && p.managed);
    if let Some(pid_file) = managed_pid.as_ref() {
        stop_process(pid_file.pid)?;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if health(config).await.is_none() {
                let _ = std::fs::remove_file(pid_path(state_dir));
                return Ok(status_json(config_path, config, state_dir).await);
            }
        }
    }
    if health(config).await.is_some() {
        let message = if managed_pid.is_none() {
            "the bridge is running outside the managed service; stop it in its terminal"
        } else {
            "the bridge is still responding after stop"
        };
        return Err(anyhow!(message));
    }
    let _ = std::fs::remove_file(pid_path(state_dir));
    Ok(status_json(config_path, config, state_dir).await)
}

fn stop_process(pid: u32) -> Result<()> {
    #[cfg(unix)]
    {
        let result = unsafe { libc::kill(pid as i32, libc::SIGTERM) };
        if result != 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() != std::io::ErrorKind::NotFound && err.raw_os_error() != Some(libc::ESRCH) {
                return Err(err).context("signal bridge process");
            }
        }
        Ok(())
    }
    #[cfg(windows)]
    {
        let status =
            std::process::Command::new("taskkill").arg("/PID").arg(pid.to_string()).arg("/T").arg("/F").status();
        match status {
            Ok(status) if status.success() || status.code() == Some(128) => Ok(()),
            Ok(status) => bail!("taskkill exited with {status}"),
            Err(err) => Err(err).context("run taskkill"),
        }
    }
}

pub fn state_dir() -> PathBuf {
    default_state_dir()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_parser_requires_200_and_ok_true() {
        let ok = b"HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"ok\":true,\"pid\":123}";
        assert_eq!(parse_health_response(ok).unwrap()["pid"], 123);

        let not_found = b"HTTP/1.1 404 Not Found\r\n\r\n{\"ok\":true}";
        assert!(parse_health_response(not_found).is_none());

        let other_service = b"HTTP/1.1 200 OK\r\n\r\n{\"status\":\"healthy\"}";
        assert!(parse_health_response(other_service).is_none());
    }

    #[test]
    fn local_connect_maps_unspecified_to_loopback() {
        let v4: SocketAddr = "0.0.0.0:8787".parse().unwrap();
        assert_eq!(local_connect_addr(v4), "127.0.0.1:8787".parse().unwrap());
        let v6: SocketAddr = "[::]:8787".parse().unwrap();
        assert_eq!(local_connect_addr(v6), "[::1]:8787".parse().unwrap());
    }
}
