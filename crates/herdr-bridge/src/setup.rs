//! One-command installation helpers: embedded Herdr app mod deployment,
//! `bridge.toml` relay configuration, and OS login auto-start (launchd / systemd).

use crate::config::Config;
use crate::service;
use anyhow::{Context, Result, bail};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

const EMBEDDED_MOD_FILES: &[(&str, &[u8])] = &[
    ("mod.json", include_bytes!("../../../mods/herdr-pwa/mod.json")),
    ("main.js", include_bytes!("../../../mods/herdr-pwa/main.js")),
    ("config.js", include_bytes!("../../../mods/herdr-pwa/config.js")),
    ("remote.svg", include_bytes!("../../../mods/herdr-pwa/remote.svg")),
];

#[cfg(target_os = "macos")]
const LAUNCHD_LABEL: &str = "dev.herdr.bridge";

#[cfg(target_os = "linux")]
const SYSTEMD_UNIT: &str = "herdr-bridge.service";

pub fn herdr_app_home() -> PathBuf {
    if let Some(dir) = std::env::var_os("HERDR_APP_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir);
    }
    let config_home = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| home_dir().map(|h| h.join(".config")))
        .unwrap_or_else(|| PathBuf::from("."));
    config_home.join("herdr-app")
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).filter(|v| !v.is_empty()).map(PathBuf::from)
}

/// Extract the embedded Herdr app mod into `<HERDR_APP_HOME>/mods/herdr-pwa`.
/// Backs up an existing unmanaged directory before replacing it.
pub fn install_mod(app_home: &Path) -> Result<(PathBuf, Option<PathBuf>)> {
    let mods_dir = app_home.join("mods");
    std::fs::create_dir_all(&mods_dir).with_context(|| format!("create {}", mods_dir.display()))?;

    let target = mods_dir.join("herdr-pwa");
    let mut backup = None;
    if target.exists() {
        let managed = target.join(".managed-by-bridge").exists() || target.join(".managed-by-repo").exists();
        if !managed {
            let stamp = crate::state::now_ms() / 1000;
            let backup_path = mods_dir.join(format!("herdr-pwa.backup-{stamp}"));
            std::fs::rename(&target, &backup_path)
                .with_context(|| format!("backup {} to {}", target.display(), backup_path.display()))?;
            backup = Some(backup_path);
        } else {
            std::fs::remove_dir_all(&target).with_context(|| format!("replace {}", target.display()))?;
        }
    }

    std::fs::create_dir_all(&target).with_context(|| format!("create {}", target.display()))?;
    for (name, bytes) in EMBEDDED_MOD_FILES {
        let dest = target.join(name);
        std::fs::write(&dest, bytes).with_context(|| format!("write {}", dest.display()))?;
    }
    std::fs::write(target.join(".managed-by-bridge"), b"managed by herdr-bridge setup\n")
        .context("write mod marker")?;

    Ok((target, backup))
}

/// Write or update `relay_url = "..."` inside `bridge.toml`, preserving existing lines.
pub fn upsert_relay_url(config_path: &Path, relay_url: &str) -> Result<()> {
    let cleaned = relay_url.trim().trim_end_matches('/');
    if !cleaned.is_empty() && !cleaned.starts_with("https://") && !cleaned.starts_with("http://") {
        bail!("relay URL must start with https:// or http:// (got {relay_url:?})");
    }
    if let Some(parent) = config_path.parent() {
        std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
    }

    let existing = match std::fs::read_to_string(config_path) {
        Ok(text) => text,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(err) => return Err(err).with_context(|| format!("read {}", config_path.display())),
    };

    let escaped = toml::Value::String(cleaned.to_string()).to_string();
    let new_line = format!("relay_url = {escaped}");

    let mut replaced = false;
    let mut lines: Vec<String> = existing
        .lines()
        .map(|line| {
            let trimmed = line.trim_start();
            if !replaced
                && let Some(rest) = trimmed.strip_prefix("relay_url")
                && rest.trim_start().starts_with('=')
            {
                replaced = true;
                return new_line.clone();
            }
            line.to_string()
        })
        .collect();

    if !replaced {
        if lines.is_empty() {
            lines.push("# herdr-pwa bridge configuration".into());
        }
        lines.push(new_line);
    }

    let mut output = lines.join("\n");
    output.push('\n');
    // Validate the resulting TOML before writing to disk.
    let _: Config = toml::from_str(&output).context("validate updated bridge.toml")?;
    std::fs::write(config_path, output).with_context(|| format!("write {}", config_path.display()))?;
    Ok(())
}

/// Stop any OS-managed auto-start unit so `service stop` stays stopped.
pub fn stop_os_service_if_installed() {
    #[cfg(target_os = "macos")]
    {
        if let Some(plist) = launchd_plist_path()
            && plist.is_file()
        {
            let target = launchd_domain_target();
            let _ = std::process::Command::new("launchctl").args(["bootout", &target]).output();
        }
    }
    #[cfg(target_os = "linux")]
    {
        if let Some(unit) = systemd_unit_path()
            && unit.is_file()
        {
            let _ = std::process::Command::new("systemctl").args(["--user", "stop", SYSTEMD_UNIT]).output();
        }
    }
}

/// Install and start an OS login auto-start service (LaunchAgent on macOS,
/// user systemd service on Linux). Falls back to `service start` when systemd
/// is unavailable (e.g. inside a container).
pub fn has_os_autostart() -> bool {
    #[cfg(target_os = "macos")]
    {
        launchd_plist_path().is_some_and(|path| path.is_file())
    }
    #[cfg(target_os = "linux")]
    {
        systemd_unit_path().is_some_and(|path| path.is_file())
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        false
    }
}

/// Whether the installed OS auto-start definition currently runs `exe`.
#[cfg(target_os = "macos")]
pub fn autostart_uses_exe(exe: &Path) -> bool {
    let Some(plist) = launchd_plist_path() else { return false };
    let Ok(text) = std::fs::read_to_string(plist) else { return false };
    text.contains(&format!("<string>{}</string>", xml_escape(&exe.display().to_string())))
}

#[cfg(target_os = "linux")]
pub fn autostart_uses_exe(exe: &Path) -> bool {
    let Some(unit) = systemd_unit_path() else { return false };
    let Ok(text) = std::fs::read_to_string(unit) else { return false };
    let needle = systemd_quote(&exe.display().to_string());
    text.lines().any(|line| line.trim_start().starts_with("ExecStart=") && line.contains(needle.as_str()))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
pub fn autostart_uses_exe(_exe: &Path) -> bool {
    false
}

/// Restart the already-installed OS auto-start unit without rewriting its
/// executable path, arguments, or environment.
pub async fn restart_autostart(config: &Config, state_dir: &Path) -> Result<bool> {
    #[cfg(target_os = "macos")]
    {
        if !launchd_plist_path().is_some_and(|path| path.is_file()) {
            return Ok(false);
        }
        let target = launchd_domain_target();
        let output = std::process::Command::new("launchctl")
            .args(["kickstart", "-k", &target])
            .output()
            .context("run launchctl kickstart")?;
        if !output.status.success() {
            bail!("launchctl kickstart failed: {}", String::from_utf8_lossy(&output.stderr).trim());
        }
        wait_until_healthy(config, state_dir).await?;
        Ok(true)
    }
    #[cfg(target_os = "linux")]
    {
        if !systemd_unit_path().is_some_and(|path| path.is_file()) {
            return Ok(false);
        }
        let output = std::process::Command::new("systemctl")
            .args(["--user", "restart", SYSTEMD_UNIT])
            .output()
            .context("run systemctl restart")?;
        if !output.status.success() {
            bail!("systemctl restart failed: {}", String::from_utf8_lossy(&output.stderr).trim());
        }
        wait_until_healthy(config, state_dir).await?;
        Ok(true)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let _ = (config, state_dir);
        Ok(false)
    }
}

pub async fn install_autostart(
    explicit_config: Option<&Path>,
    config_path: &Path,
    config: &Config,
    state_dir: &Path,
) -> Result<Value> {
    let exe = std::env::current_exe().context("locate herdr-bridge executable")?;
    install_autostart_with_exe(&exe, explicit_config, config_path, config, state_dir).await
}

pub async fn install_autostart_with_exe(
    exe: &Path,
    explicit_config: Option<&Path>,
    config_path: &Path,
    config: &Config,
    state_dir: &Path,
) -> Result<Value> {
    service::ensure_state_dir(state_dir)?;
    // Stop any previously running managed process so the newly installed unit owns the port.
    let _ = service::stop_service(config_path, config, state_dir).await;

    #[cfg(target_os = "macos")]
    {
        let plist_path = launchd_plist_path().context("resolve ~/Library/LaunchAgents path")?;
        if let Some(parent) = plist_path.parent() {
            std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
        }
        let xml = render_launchd_plist(exe, explicit_config, state_dir);
        std::fs::write(&plist_path, xml).with_context(|| format!("write {}", plist_path.display()))?;

        let domain = launchd_domain();
        let target = launchd_domain_target();
        let _ = std::process::Command::new("launchctl").args(["bootout", &target]).output();
        let boot = std::process::Command::new("launchctl")
            .arg("bootstrap")
            .arg(&domain)
            .arg(&plist_path)
            .output()
            .context("run launchctl bootstrap")?;
        if !boot.status.success() {
            let stderr = String::from_utf8_lossy(&boot.stderr);
            bail!("launchctl bootstrap failed: {}", stderr.trim());
        }
        let _ = std::process::Command::new("launchctl").args(["kickstart", "-k", &target]).output();

        wait_until_healthy(config, state_dir).await?;
        let mut status = service::status_json(config_path, config, state_dir).await;
        if let Some(obj) = status.as_object_mut() {
            obj.insert("autostart".into(), json!("launchd"));
            obj.insert("service_file".into(), json!(plist_path.display().to_string()));
        }
        Ok(status)
    }

    #[cfg(target_os = "linux")]
    {
        let unit_path = systemd_unit_path().context("resolve ~/.config/systemd/user path")?;
        if let Some(parent) = unit_path.parent() {
            std::fs::create_dir_all(parent).with_context(|| format!("create {}", parent.display()))?;
        }
        let unit = render_systemd_unit(exe, explicit_config, state_dir);
        std::fs::write(&unit_path, unit).with_context(|| format!("write {}", unit_path.display()))?;

        let reload = std::process::Command::new("systemctl").args(["--user", "daemon-reload"]).output();
        let enabled = reload.ok().filter(|o| o.status.success()).and_then(|_| {
            std::process::Command::new("systemctl").args(["--user", "enable", "--now", SYSTEMD_UNIT]).output().ok()
        });

        if enabled.is_some_and(|o| o.status.success()) {
            let _ = std::process::Command::new("systemctl").args(["--user", "restart", SYSTEMD_UNIT]).output();
            wait_until_healthy(config, state_dir).await?;
            let mut status = service::status_json(config_path, config, state_dir).await;
            if let Some(obj) = status.as_object_mut() {
                obj.insert("autostart".into(), json!("systemd"));
                obj.insert("service_file".into(), json!(unit_path.display().to_string()));
            }
            return Ok(status);
        }

        // Fall back to detached background process when systemd --user is not active.
        let mut status = service::start_service_with_exe(exe, explicit_config, config_path, config, state_dir).await?;
        if let Some(obj) = status.as_object_mut() {
            obj.insert("autostart".into(), json!("detached"));
            obj.insert("service_file".into(), json!(unit_path.display().to_string()));
        }
        Ok(status)
    }

    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        let mut status = service::start_service_with_exe(exe, explicit_config, config_path, config, state_dir).await?;
        if let Some(obj) = status.as_object_mut() {
            obj.insert("autostart".into(), json!("detached"));
        }
        Ok(status)
    }
}

/// Remove the OS login auto-start service and stop the bridge.
pub async fn uninstall_autostart(config_path: &Path, config: &Config, state_dir: &Path) -> Result<Value> {
    #[cfg(target_os = "macos")]
    {
        let target = launchd_domain_target();
        let _ = std::process::Command::new("launchctl").args(["bootout", &target]).output();
        if let Some(plist) = launchd_plist_path()
            && plist.exists()
        {
            std::fs::remove_file(&plist).with_context(|| format!("remove {}", plist.display()))?;
        }
    }

    #[cfg(target_os = "linux")]
    {
        let _ = std::process::Command::new("systemctl").args(["--user", "disable", "--now", SYSTEMD_UNIT]).output();
        if let Some(unit) = systemd_unit_path()
            && unit.exists()
        {
            std::fs::remove_file(&unit).with_context(|| format!("remove {}", unit.display()))?;
        }
        let _ = std::process::Command::new("systemctl").args(["--user", "daemon-reload"]).output();
    }

    service::stop_service(config_path, config, state_dir).await
}

async fn wait_until_healthy(config: &Config, state_dir: &Path) -> Result<()> {
    for _ in 0..40 {
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        if service::health(config).await.is_some() {
            return Ok(());
        }
    }
    bail!("bridge did not become ready; see {}", state_dir.join("bridge.log").display())
}

#[cfg(target_os = "macos")]
fn launchd_plist_path() -> Option<PathBuf> {
    Some(home_dir()?.join("Library/LaunchAgents").join(format!("{LAUNCHD_LABEL}.plist")))
}

#[cfg(target_os = "macos")]
fn launchd_domain() -> String {
    let uid = unsafe { libc::getuid() };
    format!("gui/{uid}")
}

#[cfg(target_os = "macos")]
fn launchd_domain_target() -> String {
    format!("{}/{LAUNCHD_LABEL}", launchd_domain())
}

#[cfg(any(target_os = "macos", test))]
fn xml_escape(input: &str) -> String {
    input.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&apos;")
}

#[cfg(any(target_os = "macos", test))]
fn render_launchd_plist(exe: &Path, explicit_config: Option<&Path>, state_dir: &Path) -> String {
    let mut args = vec![exe.display().to_string()];
    if let Some(cfg) = explicit_config {
        args.push("--config".into());
        args.push(cfg.display().to_string());
    }
    args.push("run".into());
    args.push("--managed".into());

    let args_xml: String = args.iter().map(|a| format!("    <string>{}</string>\n", xml_escape(a))).collect();
    let log_path = xml_escape(&state_dir.join("bridge.log").display().to_string());
    let home = home_dir().map(|h| h.display().to_string()).unwrap_or_default();
    let path_env = xml_escape(&format!("{home}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"));

    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.herdr.bridge</string>
  <key>ProgramArguments</key>
  <array>
{args_xml}  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>{path_env}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>{log_path}</string>
  <key>StandardErrorPath</key>
  <string>{log_path}</string>
</dict>
</plist>
"#
    )
}

#[cfg(target_os = "linux")]
fn systemd_unit_path() -> Option<PathBuf> {
    let base = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| home_dir().map(|h| h.join(".config")))?;
    Some(base.join("systemd/user").join(SYSTEMD_UNIT))
}

#[cfg(any(target_os = "linux", test))]
fn systemd_quote(arg: &str) -> String {
    let escaped = arg.replace('\\', "\\\\").replace('"', "\\\"");
    format!("\"{escaped}\"")
}

#[cfg(any(target_os = "linux", test))]
fn render_systemd_unit(exe: &Path, explicit_config: Option<&Path>, state_dir: &Path) -> String {
    let mut parts = vec![systemd_quote(&exe.display().to_string())];
    if let Some(cfg) = explicit_config {
        parts.push("--config".into());
        parts.push(systemd_quote(&cfg.display().to_string()));
    }
    parts.push("run".into());
    parts.push("--managed".into());
    let exec_start = parts.join(" ");
    let log_path = state_dir.join("bridge.log").display().to_string();

    format!(
        "[Unit]\n\
         Description=Herdr PWA Bridge\n\
         After=network-online.target\n\
         \n\
         [Service]\n\
         ExecStart={exec_start}\n\
         Restart=always\n\
         RestartSec=3\n\
         StandardOutput=append:{log_path}\n\
         StandardError=append:{log_path}\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "herdr-pwa-setup-{name}-{}-{}",
            std::process::id(),
            crate::state::random_hex(4)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn install_mod_extracts_runtime_files_and_backs_up_unmanaged() {
        let dir = temp_dir("mod");
        let existing = dir.join("mods/herdr-pwa");
        std::fs::create_dir_all(&existing).unwrap();
        std::fs::write(existing.join("custom.txt"), b"keep").unwrap();

        let (installed, backup) = install_mod(&dir).unwrap();
        assert!(backup.as_ref().is_some_and(|p| p.join("custom.txt").exists()));
        assert!(installed.join("mod.json").is_file());
        assert!(installed.join("main.js").is_file());
        assert!(installed.join("config.js").is_file());
        assert!(installed.join("remote.svg").is_file());
        assert!(installed.join(".managed-by-bridge").is_file());

        // Second run replaces cleanly without creating another backup.
        let (_, backup2) = install_mod(&dir).unwrap();
        assert!(backup2.is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn upsert_relay_url_preserves_other_settings() {
        let dir = temp_dir("cfg");
        let path = dir.join("bridge.toml");
        std::fs::write(&path, "listen = \"127.0.0.1:9000\"\n# comment\n").unwrap();

        upsert_relay_url(&path, "https://herdr-pwa.example.workers.dev/").unwrap();
        let (cfg, _) = Config::load(Some(&path)).unwrap();
        assert_eq!(cfg.listen, "127.0.0.1:9000");
        assert_eq!(cfg.relay_url().as_deref(), Some("https://herdr-pwa.example.workers.dev"));

        // Updating replaces existing line instead of duplicating.
        upsert_relay_url(&path, "https://new.example.com").unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        assert_eq!(text.matches("relay_url").count(), 1);
        let (cfg2, _) = Config::load(Some(&path)).unwrap();
        assert_eq!(cfg2.relay_url().as_deref(), Some("https://new.example.com"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn launchd_and_systemd_templates_render_valid_entries() {
        let exe = Path::new("/Users/me/.local/bin/herdr-bridge");
        let state = Path::new("/Users/me/.local/state/herdr-pwa");
        let plist = render_launchd_plist(exe, None, state);
        assert!(plist.contains("<string>/Users/me/.local/bin/herdr-bridge</string>"));
        assert!(plist.contains("<key>KeepAlive</key>"));

        let unit = render_systemd_unit(exe, Some(Path::new("/tmp/my bridge.toml")), state);
        assert!(unit.contains(
            "ExecStart=\"/Users/me/.local/bin/herdr-bridge\" --config \"/tmp/my bridge.toml\" run --managed"
        ));
    }
}
