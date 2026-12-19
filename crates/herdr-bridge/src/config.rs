//! Configuration and path discovery for the bridge and its local core.

use anyhow::{Context, Result, bail};
use serde::Deserialize;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::path::{Path, PathBuf};

/// Default Cloudflare Worker relay URL compiled into the binary.
/// Overridden by `HERDR_PWA_DEFAULT_RELAY_URL` at compile time,
/// `HERDR_PWA_RELAY_URL` at runtime, or `relay_url` in `bridge.toml`
/// (set `relay_url = ""` to disable the relay).
pub const DEFAULT_RELAY_URL: &str = match option_env!("HERDR_PWA_DEFAULT_RELAY_URL") {
    Some(url) if !url.is_empty() => url,
    _ => "https://herdr-pwa.yankewei.site",
};

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    /// Local HTTP/WebSocket listen address.
    #[serde(default = "default_listen")]
    pub listen: String,
    /// Optional external HTTPS URL override (Cloudflare named tunnel / reverse proxy).
    #[serde(default)]
    pub public_url: String,
    /// Optional Cloudflare Worker relay URL (e.g. https://herdr-pwa.example.workers.dev).
    /// Set to "" in bridge.toml to explicitly disable the default relay.
    #[serde(default)]
    pub relay_url: Option<String>,
    /// Optional LAN URL override (e.g. http://192.168.1.20:8787).
    /// When empty and listening on a non-loopback address, the bridge
    /// detects the active LAN IP at runtime.
    #[serde(default)]
    pub lan_url: String,
    /// Explicit herdr-core socket path.
    #[serde(default)]
    pub core_socket: Option<String>,
    /// herdr-core session name.
    #[serde(default)]
    pub session: Option<String>,
    /// Optional VAPID subject (`mailto:...` or `https://...`) for Web Push.
    #[serde(default)]
    pub push_subject: String,
    /// Allow the managed background service to check GitHub Releases and
    /// re-exec itself after installing a newer version. Defaults to true.
    #[serde(default)]
    pub auto_update: Option<bool>,
    /// Lifetime of newly paired device tokens in days. `0` or unset means
    /// tokens never expire (existing devices without a stored expiry keep working).
    #[serde(default)]
    pub device_ttl_days: Option<u64>,
}

fn default_listen() -> String {
    "127.0.0.1:8787".into()
}

impl Default for Config {
    fn default() -> Self {
        Config {
            listen: default_listen(),
            public_url: String::new(),
            relay_url: None,
            lan_url: String::new(),
            core_socket: None,
            session: None,
            push_subject: String::new(),
            auto_update: None,
            device_ttl_days: None,
        }
    }
}

impl Config {
    /// Load the config file, returning it with the resolved path.
    pub fn load(explicit: Option<&Path>) -> Result<(Config, PathBuf)> {
        let path = match explicit {
            Some(path) => expand_tilde(path),
            None => default_config_path(),
        };
        let config = match std::fs::read_to_string(&path) {
            Ok(text) => toml::from_str(&text).with_context(|| format!("parse {}", path.display()))?,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound && explicit.is_none() => Config::default(),
            Err(err) => return Err(err).with_context(|| format!("read {}", path.display())),
        };
        config.listen_addr()?;
        Ok((config, path))
    }

    pub fn listen_addr(&self) -> Result<SocketAddr> {
        self.listen.parse().with_context(|| format!("invalid listen address {:?} (expected host:port)", self.listen))
    }

    pub fn listen_port(&self) -> u16 {
        self.listen_addr().map(|a| a.port()).unwrap_or(8787)
    }

    /// Explicitly configured public URL, without a trailing slash.
    pub fn explicit_public_url(&self) -> Option<String> {
        let configured = self.public_url.trim().trim_end_matches('/');
        (!configured.is_empty()).then(|| configured.to_string())
    }

    /// Whether the managed background service may self-update.
    pub fn auto_update_enabled(&self) -> bool {
        if let Ok(value) = std::env::var("HERDR_PWA_AUTO_UPDATE") {
            let normalized = value.trim().to_ascii_lowercase();
            if matches!(normalized.as_str(), "0" | "false" | "off" | "no" | "disabled") {
                return false;
            }
            if matches!(normalized.as_str(), "1" | "true" | "on" | "yes" | "enabled") {
                return true;
            }
        }
        self.auto_update.unwrap_or(true)
    }

    /// Lifetime for newly paired device tokens, derived from `device_ttl_days`.
    pub fn device_ttl_ms(&self) -> Option<u64> {
        self.device_ttl_days.filter(|days| *days > 0).map(|days| days.saturating_mul(24 * 60 * 60 * 1000))
    }

    /// Effective Cloudflare Worker relay URL, without a trailing slash.
    /// Priority: `HERDR_PWA_RELAY_URL` env var -> `bridge.toml` `relay_url` -> `DEFAULT_RELAY_URL`.
    /// Setting the env var or `relay_url` to `""` disables the relay.
    pub fn relay_url(&self) -> Option<String> {
        if let Ok(env_val) = std::env::var("HERDR_PWA_RELAY_URL") {
            let trimmed = env_val.trim().trim_end_matches('/');
            return (!trimmed.is_empty()).then(|| trimmed.to_string());
        }
        if let Some(configured) = self.relay_url.as_deref() {
            let trimmed = configured.trim().trim_end_matches('/');
            return (!trimmed.is_empty()).then(|| trimmed.to_string());
        }
        let trimmed = DEFAULT_RELAY_URL.trim().trim_end_matches('/');
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    }

    /// External URL from `bridge.toml`, configured relay Worker, or a matching
    /// `~/.cloudflared/config.yml` ingress, along with its source.
    pub fn resolved_public_url(&self) -> Option<(String, &'static str)> {
        if let Some(url) = self.explicit_public_url() {
            return Some((url, "config"));
        }
        if let Some(url) = self.relay_url() {
            return Some((url, "relay"));
        }
        discover_cloudflared_url(self.listen_port()).map(|url| (url, "cloudflared"))
    }

    /// Localhost fallback URL when no LAN or public URL is available.
    pub fn local_fallback_url(&self) -> String {
        let addr = self.listen_addr().unwrap_or_else(|_| "127.0.0.1:8787".parse().unwrap());
        let ip = if addr.ip().is_unspecified() {
            match addr.ip() {
                IpAddr::V4(_) => IpAddr::V4(std::net::Ipv4Addr::LOCALHOST),
                IpAddr::V6(_) => IpAddr::V6(std::net::Ipv6Addr::LOCALHOST),
            }
        } else {
            addr.ip()
        };
        format_http_url(ip, addr.port())
    }

    /// Best public URL (configured, discovered from `~/.cloudflared/config.yml`,
    /// or localhost fallback).
    pub fn base_url(&self) -> String {
        self.resolved_public_url().map(|(url, _)| url).unwrap_or_else(|| self.local_fallback_url())
    }

    /// Configured LAN URL override, without a trailing slash.
    pub fn configured_lan_url(&self) -> Option<String> {
        let value = self.lan_url.trim().trim_end_matches('/');
        (!value.is_empty()).then(|| value.to_string())
    }

    /// Effective LAN URL: explicit `lan_url`, else auto-detected from the
    /// listen address and active network interface.
    pub fn lan_url(&self) -> Option<String> {
        if let Some(url) = self.configured_lan_url() {
            return Some(url);
        }
        let addr = self.listen_addr().ok()?;
        if addr.ip().is_loopback() {
            return None;
        }
        let ip = if addr.ip().is_unspecified() { detect_lan_ip()? } else { addr.ip() };
        Some(format_http_url(ip, addr.port()))
    }

    /// Origin used in the default pairing link/QR: LAN first on the same Wi-Fi,
    /// falling back to the public URL.
    pub fn preferred_url(&self) -> String {
        self.lan_url().unwrap_or_else(|| self.base_url())
    }

    /// VAPID `sub` claim (`mailto:...` or `https://...`) required by Web Push services
    /// such as Apple Push Service (APNs), FCM, and Mozilla autopush.
    pub fn vapid_subject(&self) -> String {
        let explicit = self.push_subject.trim();
        if explicit.starts_with("mailto:") || url_is_https(explicit) {
            return explicit.to_string();
        }
        if let Some((url, _)) = self.resolved_public_url()
            && url_is_https(&url)
        {
            return url;
        }
        "mailto:herdr-pwa@users.noreply.github.com".into()
    }

    /// The socket of the local herdr-core this bridge talks to.
    pub fn core_socket(&self) -> Result<PathBuf> {
        if let Some(path) = self.core_socket.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            return Ok(expand_tilde(Path::new(path)));
        }
        if self.session.as_deref().is_none_or(|s| s.trim().is_empty())
            && let Some(path) = std::env::var_os("HC_SOCKET").filter(|v| !v.is_empty())
        {
            return Ok(PathBuf::from(path));
        }
        let session = self
            .session
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| std::env::var("HC_SESSION").ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()))
            .unwrap_or_else(|| "default".into());
        validate_session(&session)?;
        if self.session.as_deref().is_none_or(|s| s.trim().is_empty())
            && let Some(socket) = core_config_socket()
        {
            return Ok(socket);
        }
        Ok(default_core_endpoint(&session))
    }
}

pub fn format_http_url(ip: IpAddr, port: u16) -> String {
    match ip {
        IpAddr::V4(v4) => format!("http://{v4}:{port}"),
        IpAddr::V6(v6) => format!("http://[{v6}]:{port}"),
    }
}

pub fn url_is_https(url: &str) -> bool {
    url.trim().get(..8).is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
}

/// Host (`host[:port]`) of an `https://` URL, used to decide whether a request
/// came through the HTTPS tunnel/proxy rather than directly over LAN HTTP.
pub fn https_host(url: &str) -> Option<&str> {
    let trimmed = url.trim();
    if !url_is_https(trimmed) {
        return None;
    }
    let host = trimmed.get(8..)?.split('/').next().unwrap_or("");
    (!host.is_empty()).then_some(host)
}

fn is_rfc1918(ip: std::net::Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

fn is_usable_lan_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    if ip.is_loopback() || ip.is_unspecified() || ip.is_link_local() || ip.is_multicast() || ip.is_broadcast() {
        return false;
    }
    // Exclude RFC 2544 benchmark / proxy fake-IP TUN ranges (198.18.0.0/15)
    // and CGNAT / overlay ranges (100.64.0.0/10).
    if a == 198 && (b == 18 || b == 19) {
        return false;
    }
    if a == 100 && (64..=127).contains(&b) {
        return false;
    }
    true
}

fn udp_route_ipv4() -> Option<std::net::Ipv4Addr> {
    for target in ["1.1.1.1:80", "192.168.1.1:80", "10.0.0.1:80"] {
        let Ok(socket) = UdpSocket::bind("0.0.0.0:0") else {
            continue;
        };
        if socket.connect(target).is_err() {
            continue;
        }
        if let Ok(SocketAddr::V4(v4)) = socket.local_addr()
            && is_usable_lan_ipv4(*v4.ip())
        {
            return Some(*v4.ip());
        }
    }
    None
}

#[cfg(unix)]
fn interface_lan_ipv4(preferred: Option<std::net::Ipv4Addr>) -> Option<std::net::Ipv4Addr> {
    use std::ffi::CStr;

    let mut addrs: *mut libc::ifaddrs = std::ptr::null_mut();
    if unsafe { libc::getifaddrs(&mut addrs) } != 0 || addrs.is_null() {
        return preferred;
    }

    let mut best: Option<(u8, std::net::Ipv4Addr)> = None;
    let mut cur = addrs;
    while !cur.is_null() {
        let ifa = unsafe { &*cur };
        cur = ifa.ifa_next;
        if ifa.ifa_addr.is_null() || ifa.ifa_name.is_null() {
            continue;
        }
        let flags = ifa.ifa_flags as i32;
        if (flags & libc::IFF_UP) == 0 || (flags & libc::IFF_LOOPBACK) != 0 || (flags & libc::IFF_POINTOPOINT) != 0 {
            continue;
        }
        let sa = unsafe { &*ifa.ifa_addr };
        if i32::from(sa.sa_family) != libc::AF_INET {
            continue;
        }
        let sin = unsafe { &*(ifa.ifa_addr as *const libc::sockaddr_in) };
        let ip = std::net::Ipv4Addr::from(u32::from_be(sin.sin_addr.s_addr));
        if !is_usable_lan_ipv4(ip) {
            continue;
        }
        let name = unsafe { CStr::from_ptr(ifa.ifa_name) }.to_string_lossy();
        let is_virtual = name.starts_with("docker")
            || name.starts_with("veth")
            || name.starts_with("br-")
            || name.starts_with("bridge")
            || name.starts_with("vmnet")
            || name.starts_with("vboxnet")
            || name.starts_with("virbr")
            || name.starts_with("anpi")
            || name.starts_with("awdl")
            || name.starts_with("llw")
            || name.starts_with("utun")
            || name.starts_with("tun");
        let is_primary = name.starts_with("en") || name.starts_with("eth") || name.starts_with("wl");
        let mut score = 0u8;
        if Some(ip) == preferred {
            score += 8;
        }
        if is_rfc1918(ip) {
            score += 4;
        }
        if is_primary {
            score += 2;
        }
        if !is_virtual {
            score += 1;
        }
        if best.is_none_or(|(best_score, _)| score > best_score) {
            best = Some((score, ip));
        }
    }

    unsafe { libc::freeifaddrs(addrs) };
    best.map(|(_, ip)| ip).or(preferred)
}

/// Detect the active physical LAN IPv4 address, ignoring loopback, link-local,
/// and VPN/proxy fake-IP TUN interfaces (such as 198.18.0.0/15).
pub fn detect_lan_ip() -> Option<IpAddr> {
    let preferred = udp_route_ipv4();
    #[cfg(unix)]
    {
        interface_lan_ipv4(preferred).map(IpAddr::V4)
    }
    #[cfg(not(unix))]
    {
        preferred.map(IpAddr::V4)
    }
}

/// Look up an existing Cloudflare named tunnel hostname from
/// `~/.cloudflared/config.yml` (or `.yaml`) whose ingress targets our local port.
pub fn discover_cloudflared_url(port: u16) -> Option<String> {
    let dir = home_dir().join(".cloudflared");
    for name in ["config.yml", "config.yaml"] {
        if let Ok(text) = std::fs::read_to_string(dir.join(name))
            && let Some(url) = parse_cloudflared_ingress(&text, port)
        {
            return Some(url);
        }
    }
    None
}

pub fn parse_cloudflared_ingress(yaml: &str, port: u16) -> Option<String> {
    let mut in_ingress = false;
    let mut current_hostname: Option<String> = None;
    let mut current_service: Option<String> = None;

    let matches_port = |service: &str| -> bool {
        let trimmed = service.trim().trim_matches('"').trim_matches('\'').trim_end_matches('/');
        let lower = trimmed.to_ascii_lowercase();
        let rest = lower.strip_prefix("http://").or_else(|| lower.strip_prefix("https://")).unwrap_or(&lower);
        rest == format!("127.0.0.1:{port}") || rest == format!("localhost:{port}") || rest == format!("[::1]:{port}")
    };

    let flush = |hostname: &mut Option<String>, service: &mut Option<String>| -> Option<String> {
        let h = hostname.take();
        let s = service.take();
        if let (Some(h), Some(s)) = (h, s)
            && !h.is_empty()
            && !h.contains('*')
            && matches_port(&s)
        {
            return Some(format!("https://{h}"));
        }
        None
    };

    for raw in yaml.lines() {
        let line = raw.split('#').next().unwrap_or("").trim_end();
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if !line.starts_with(' ') && !line.starts_with('\t') && !line.starts_with('-') {
            if in_ingress && let Some(found) = flush(&mut current_hostname, &mut current_service) {
                return Some(found);
            }
            in_ingress = trimmed.starts_with("ingress:");
            continue;
        }
        if !in_ingress {
            continue;
        }
        let item = if let Some(after_dash) = trimmed.strip_prefix('-') {
            if let Some(found) = flush(&mut current_hostname, &mut current_service) {
                return Some(found);
            }
            after_dash.trim()
        } else {
            trimmed
        };
        if let Some(val) = item.strip_prefix("hostname:") {
            current_hostname = Some(val.trim().trim_matches('"').trim_matches('\'').to_string());
        } else if let Some(val) = item.strip_prefix("service:") {
            current_service = Some(val.trim().trim_matches('"').trim_matches('\'').to_string());
        }
    }
    flush(&mut current_hostname, &mut current_service)
}

fn validate_session(session: &str) -> Result<()> {
    if session == "." || session == ".." || session.chars().any(|c| c.is_control() || r#"/\:*?"<>|"#.contains(c)) {
        bail!("HC_SESSION {session:?} can't be a folder name");
    }
    Ok(())
}

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."))
}

fn expand_tilde(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    if text == "~" {
        return home_dir();
    }
    if let Some(rest) = text.strip_prefix("~/") {
        return home_dir().join(rest);
    }
    path.to_path_buf()
}

fn xdg(var: &str, fallback: PathBuf) -> PathBuf {
    std::env::var_os(var).filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or(fallback)
}

pub fn config_home() -> PathBuf {
    xdg("XDG_CONFIG_HOME", home_dir().join(".config"))
}

pub fn default_config_path() -> PathBuf {
    config_home().join("herdr-pwa").join("bridge.toml")
}

pub fn state_dir() -> PathBuf {
    if let Some(dir) = std::env::var_os("HERDR_PWA_STATE").filter(|v| !v.is_empty()) {
        return PathBuf::from(dir);
    }
    #[cfg(windows)]
    let root = xdg(
        "XDG_STATE_HOME",
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(|| home_dir().join("AppData/Local")),
    );
    #[cfg(not(windows))]
    let root = xdg("XDG_STATE_HOME", home_dir().join(".local/state"));
    root.join("herdr-pwa")
}

#[cfg(not(windows))]
fn core_state_dir(session: &str) -> PathBuf {
    let root = xdg("XDG_STATE_HOME", home_dir().join(".local/state"));
    root.join("herdr-core").join(session)
}

fn core_config_socket() -> Option<PathBuf> {
    let path = config_home().join("herdr-core").join("config.toml");
    let text = std::fs::read_to_string(path).ok()?;
    let value: toml::Value = toml::from_str(&text).ok()?;
    let socket = value.get("socket")?.as_str()?.trim();
    (!socket.is_empty()).then(|| expand_tilde(Path::new(socket)))
}

#[cfg(not(windows))]
fn default_core_endpoint(session: &str) -> PathBuf {
    let state = core_state_dir(session);
    let runtime = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).or_else(|| {
        let uid = unsafe { libc::getuid() };
        let path = PathBuf::from(format!("/run/user/{uid}"));
        path.is_dir().then_some(path)
    });
    let run = runtime.map_or_else(|| state.clone(), |dir| dir.join("herdr-core"));
    run.join(format!("{session}.sock"))
}

#[cfg(windows)]
fn default_core_endpoint(session: &str) -> PathBuf {
    let user: String =
        std::env::var("USERNAME").unwrap_or_default().chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    PathBuf::from(r"\\.\pipe\").join(format!("herdr-core-{user}-{session}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_config_listens_on_loopback_only() {
        let cfg = Config::default();
        assert_eq!(cfg.listen, "127.0.0.1:8787");
        assert!(cfg.explicit_public_url().is_none());
        assert!(cfg.lan_url().is_none());
        assert!(cfg.device_ttl_ms().is_none());
    }

    #[test]
    fn device_ttl_days_maps_to_milliseconds() {
        let cfg = Config { device_ttl_days: Some(30), ..Config::default() };
        assert_eq!(cfg.device_ttl_ms(), Some(30 * 24 * 60 * 60 * 1000));
        let cfg = Config { device_ttl_days: Some(0), ..Config::default() };
        assert!(cfg.device_ttl_ms().is_none());
    }

    #[test]
    fn ipv6_local_fallback_wraps_brackets() {
        let cfg = Config { listen: "[::]:9000".into(), ..Config::default() };
        assert_eq!(cfg.local_fallback_url(), "http://[::1]:9000");
        let cfg = Config { listen: "[::1]:9000".into(), ..Config::default() };
        assert_eq!(cfg.local_fallback_url(), "http://[::1]:9000");
        assert!(cfg.lan_url().is_none());
    }

    #[test]
    fn https_host_is_case_insensitive_and_utf8_safe() {
        assert_eq!(https_host("HTTPS://Herdr.Example.com/app"), Some("Herdr.Example.com"));
        assert_eq!(https_host("http://192.168.1.20:8787"), None);
        assert!(url_is_https("HTTPS://herdr.example.com"));
        assert!(!url_is_https("http://例え.jp"));
        assert_eq!(https_host("http://例え.jp"), None);
        assert!(url_is_https("https://例え.jp/path"));
        assert_eq!(https_host("https://例え.jp/path"), Some("例え.jp"));
    }

    #[test]
    fn local_fallback_url_preserves_explicit_host() {
        let cfg = Config { listen: "192.168.1.20:9000".into(), ..Config::default() };
        assert_eq!(cfg.local_fallback_url(), "http://192.168.1.20:9000");
        let cfg = Config { listen: "0.0.0.0:9000".into(), ..Config::default() };
        assert_eq!(cfg.local_fallback_url(), "http://127.0.0.1:9000");
    }

    #[test]
    fn parse_cloudflared_ingress_matches_port() {
        let yaml = r#"
tunnel: herdr-pwa
credentials-file: /Users/me/.cloudflared/abc.json
ingress:
  - hostname: other.example.com
    service: http://127.0.0.1:3000
  - hostname: "herdr.example.com"
    service: http://localhost:8787
  - service: http_status:404
"#;
        assert_eq!(parse_cloudflared_ingress(yaml, 8787).as_deref(), Some("https://herdr.example.com"));
        assert_eq!(parse_cloudflared_ingress(yaml, 9999), None);
    }

    #[test]
    fn parse_cloudflared_ingress_ignores_wildcards() {
        let yaml = r#"
ingress:
  - hostname: "*.example.com"
    service: http://127.0.0.1:8787
"#;
        assert_eq!(parse_cloudflared_ingress(yaml, 8787), None);
    }

    #[test]
    fn lan_ipv4_filter_excludes_fake_ip_and_cgnat() {
        assert!(is_usable_lan_ipv4(std::net::Ipv4Addr::new(192, 168, 1, 20)));
        assert!(is_usable_lan_ipv4(std::net::Ipv4Addr::new(10, 0, 0, 5)));
        assert!(!is_usable_lan_ipv4(std::net::Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_usable_lan_ipv4(std::net::Ipv4Addr::new(100, 64, 0, 1)));
        assert!(!is_usable_lan_ipv4(std::net::Ipv4Addr::new(169, 254, 1, 1)));
        assert!(!is_usable_lan_ipv4(std::net::Ipv4Addr::LOCALHOST));
    }

    #[test]
    fn relay_url_resolves_and_can_be_disabled() {
        let cfg = Config { relay_url: Some("https://herdr-pwa.example.workers.dev/".into()), ..Config::default() };
        assert_eq!(cfg.relay_url().as_deref(), Some("https://herdr-pwa.example.workers.dev"));
        assert_eq!(cfg.resolved_public_url(), Some(("https://herdr-pwa.example.workers.dev".into(), "relay")));

        let disabled = Config { relay_url: Some(String::new()), ..Config::default() };
        assert!(disabled.relay_url().is_none());

        let explicit_wins = Config {
            public_url: "https://custom.example.com".into(),
            relay_url: Some("https://herdr-pwa.example.workers.dev".into()),
            ..Config::default()
        };
        assert_eq!(explicit_wins.resolved_public_url(), Some(("https://custom.example.com".into(), "config")));
    }

    #[test]
    fn auto_update_can_be_disabled_in_config() {
        let cfg: Config = toml::from_str("auto_update = false\n").unwrap();
        assert_eq!(cfg.auto_update, Some(false));
        let enabled = Config { auto_update: Some(true), ..Config::default() };
        assert_eq!(enabled.auto_update, Some(true));
    }
}
