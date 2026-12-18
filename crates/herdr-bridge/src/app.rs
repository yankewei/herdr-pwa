//! Client for the running `herdr-app` desktop window control socket
//! (`$HERDR_APP_HOME/herdr-app.sock`), enabling space and pane management
//! from the phone PWA while keeping the desktop window in sync.

use crate::config::Config;
use crate::core::ApiError;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const SHORT_TIMEOUT: Duration = Duration::from_secs(8);
const LAUNCH_TIMEOUT: Duration = Duration::from_secs(45);

#[derive(Debug, Clone, Serialize)]
pub struct AgentPreset {
    pub key: &'static str,
    pub label: &'static str,
    pub argv: &'static [&'static str],
    pub installed: bool,
}

const KNOWN_AGENTS: &[(&str, &str, &[&str])] = &[
    ("claude", "Claude Code", &["claude"]),
    ("codex", "Codex", &["codex", "--no-daemon"]),
    ("opencode", "OpenCode", &["opencode"]),
    ("antigravity", "Antigravity", &["agy"]),
    ("pi", "Pi", &["pi"]),
    ("gemini", "Gemini", &["gemini"]),
    ("cursor", "Cursor", &["agent"]),
    ("copilot", "Copilot", &["copilot"]),
    ("amp", "Amp", &["amp"]),
    ("grok", "Grok", &["grok"]),
    ("kimi", "Kimi", &["kimi"]),
    ("kiro", "Kiro", &["kiro-cli"]),
    ("goose", "Goose", &["goose"]),
    ("hermes", "Hermes", &["hermes"]),
    ("crush", "Crush", &["crush"]),
    ("qoder", "Qoder", &["qodercli"]),
    ("omp", "oh-my-pi", &["omp"]),
    ("pig", "PiG", &["pig"]),
    ("dsh-tui", "DeepSeek", &["dsh-tui"]),
];

#[derive(Debug, Deserialize)]
pub struct SpaceNewRequest {
    pub name: Option<String>,
    pub folder: Option<String>,
    pub tab: Option<String>,
    pub argv: Option<Vec<String>>,
    pub task: Option<String>,
    pub machine: Option<String>,
    pub focus: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct SpaceCloseRequest {
    pub id: String,
}

#[derive(Debug, Deserialize)]
pub struct PaneNewRequest {
    pub space: Option<String>,
    pub pane: Option<String>,
    /// `"split-right"`, `"split-down"`, or `"tab"`.
    #[serde(default = "default_pane_mode")]
    pub mode: String,
    pub name: Option<String>,
    pub folder: Option<String>,
    pub argv: Option<Vec<String>>,
    pub task: Option<String>,
    pub focus: Option<bool>,
}

fn default_pane_mode() -> String {
    "split-right".into()
}

#[derive(Debug, Deserialize)]
pub struct PaneCloseRequest {
    pub pane: String,
    pub space: Option<String>,
    #[serde(default)]
    pub allow_close_space: bool,
}

/// Resolve the `herdr-app` home directory, matching `herdr-app`'s own lookup.
pub fn app_home_dir() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("HERDR_APP_HOME")
        && !custom.trim().is_empty()
    {
        return Some(PathBuf::from(custom));
    }
    if let Ok(xdg) = std::env::var("XDG_CONFIG_HOME")
        && !xdg.trim().is_empty()
    {
        return Some(PathBuf::from(xdg).join("herdr-app"));
    }
    home_dir().map(|h| h.join(".config").join("herdr-app"))
}

pub fn app_socket_path() -> Option<PathBuf> {
    app_home_dir().map(|dir| dir.join("herdr-app.sock"))
}

fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        std::env::var_os("USERPROFILE").map(PathBuf::from)
    }
    #[cfg(not(windows))]
    {
        std::env::var_os("HOME").map(PathBuf::from)
    }
}

/// Fast local lookup of which known coding agent CLIs exist on PATH or common user bin dirs.
pub fn discover_agent_presets() -> Vec<AgentPreset> {
    let mut dirs: Vec<PathBuf> =
        std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
    if let Some(home) = home_dir() {
        for rel in [".local/bin", ".cargo/bin", ".bun/bin", ".npm-global/bin"] {
            dirs.push(home.join(rel));
        }
    }
    #[cfg(not(windows))]
    {
        dirs.push(PathBuf::from("/opt/homebrew/bin"));
        dirs.push(PathBuf::from("/usr/local/bin"));
    }
    let mut seen = HashSet::new();
    dirs.retain(|d| seen.insert(d.clone()));

    KNOWN_AGENTS
        .iter()
        .map(|(key, label, argv)| {
            let cmd = argv[0];
            let installed = command_exists(cmd, &dirs);
            AgentPreset { key, label, argv, installed }
        })
        .collect()
}

fn command_exists(cmd: &str, dirs: &[PathBuf]) -> bool {
    for dir in dirs {
        let candidate = dir.join(cmd);
        if is_executable(&candidate) {
            return true;
        }
        #[cfg(windows)]
        {
            for ext in ["exe", "cmd", "bat"] {
                if candidate.with_extension(ext).is_file() {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(unix)]
fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && (m.permissions().mode() & 0o111) != 0)
}

#[cfg(not(unix))]
fn is_executable(path: &Path) -> bool {
    path.is_file()
}

/// Send one JSON line command to `herdr-app.sock` and read one JSON line reply.
#[cfg(unix)]
pub async fn send_control_at(path: &Path, cmd: &Value, timeout: Duration) -> Result<Value, ApiError> {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let mut stream = tokio::time::timeout(CONNECT_TIMEOUT, tokio::net::UnixStream::connect(path))
        .await
        .map_err(|_| ApiError::new("unavailable", "timed out connecting to Herdr app", "check that Herdr is open"))?
        .map_err(|err| {
            ApiError::new(
                "unavailable",
                format!("Herdr app window is not reachable: {err}"),
                "open the Herdr desktop app to manage spaces and panes",
            )
        })?;

    let line = format!("{cmd}\n");
    tokio::time::timeout(timeout, async {
        stream
            .write_all(line.as_bytes())
            .await
            .map_err(|e| ApiError::unavailable(format!("cannot write to Herdr app: {e}")))?;
        let mut reader = BufReader::new(stream);
        let mut reply_line = String::new();
        let n = reader
            .read_line(&mut reply_line)
            .await
            .map_err(|e| ApiError::unavailable(format!("cannot read from Herdr app: {e}")))?;
        if n == 0 {
            return Err(ApiError::unavailable("Herdr app closed the control connection"));
        }
        let reply: Value = serde_json::from_str(&reply_line)
            .map_err(|e| ApiError::internal(format!("invalid reply from Herdr app: {e}")))?;
        if let Some(err) = reply.get("error").and_then(Value::as_str) {
            return Err(ApiError::new("app_error", err, ""));
        }
        Ok(reply)
    })
    .await
    .map_err(|_| ApiError::unavailable("Herdr app timed out handling request"))?
}

#[cfg(not(unix))]
pub async fn send_control_at(_path: &Path, _cmd: &Value, _timeout: Duration) -> Result<Value, ApiError> {
    Err(ApiError::new("unsupported", "Herdr app control socket is currently supported on macOS and Linux", ""))
}

async fn send_control(cmd: &Value, timeout: Duration) -> Result<Value, ApiError> {
    let path =
        app_socket_path().ok_or_else(|| ApiError::new("unavailable", "cannot locate Herdr app home directory", ""))?;
    send_control_at(&path, cmd, timeout).await
}

/// Inspect spaces, tabs, panes, recent folders, and installed coding agent presets.
pub async fn list_spaces() -> Value {
    let presets = discover_agent_presets();
    match send_control(&json!({ "ls": true }), SHORT_TIMEOUT).await {
        Ok(value) => json!({
            "available": true,
            "spaces": value.get("spaces").cloned().unwrap_or_else(|| json!([])),
            "recent": value.get("recent").cloned().unwrap_or_else(|| json!([])),
            "agents": presets,
        }),
        Err(_) => json!({
            "available": false,
            "spaces": [],
            "recent": [],
            "agents": presets,
        }),
    }
}

fn clean_opt(v: Option<String>) -> Option<String> {
    v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn clean_argv(v: Option<Vec<String>>) -> Option<Vec<String>> {
    let items: Vec<String> = v?.into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
    if items.is_empty() { None } else { Some(items) }
}

pub async fn space_new(req: SpaceNewRequest) -> Result<Value, ApiError> {
    let mut args = serde_json::Map::new();
    if let Some(name) = clean_opt(req.name) {
        args.insert("name".into(), Value::String(name));
    }
    if let Some(folder) = clean_opt(req.folder) {
        args.insert("folder".into(), Value::String(folder));
    }
    if let Some(tab) = clean_opt(req.tab) {
        args.insert("tab".into(), Value::String(tab));
    }
    if let Some(argv) = clean_argv(req.argv) {
        args.insert("argv".into(), json!(argv));
    }
    if let Some(task) = clean_opt(req.task) {
        args.insert("task".into(), Value::String(task));
    }
    if let Some(machine) = req.machine {
        // Empty string explicitly selects this computer in herdr-app.
        args.insert("machine".into(), Value::String(machine.trim().to_string()));
    }
    args.insert("focus".into(), Value::Bool(req.focus.unwrap_or(false)));

    send_control(&json!({ "do": "space.new", "args": Value::Object(args) }), LAUNCH_TIMEOUT).await
}

pub async fn space_close(req: SpaceCloseRequest) -> Result<Value, ApiError> {
    let id = req.id.trim();
    if id.is_empty() {
        return Err(ApiError::new("invalid", "space id is required", ""));
    }
    send_control(&json!({ "do": "space.close", "args": { "id": id, "confirmed": true } }), SHORT_TIMEOUT).await
}

pub async fn pane_new(req: PaneNewRequest) -> Result<Value, ApiError> {
    let mode = req.mode.trim();
    let argv = clean_argv(req.argv);
    match mode {
        "split-right" | "split-down" => {
            let direction = if mode == "split-down" { "down" } else { "right" };
            let mut args = serde_json::Map::new();
            args.insert("direction".into(), Value::String(direction.into()));
            if let Some(pane) = clean_opt(req.pane) {
                args.insert("pane".into(), Value::String(pane));
            }
            if let Some(argv) = argv {
                args.insert("argv".into(), json!(argv));
            }
            send_control(&json!({ "do": "pane.split", "args": Value::Object(args) }), LAUNCH_TIMEOUT).await
        }
        "tab" => {
            let mut args = serde_json::Map::new();
            if let Some(space) = clean_opt(req.space) {
                args.insert("space".into(), Value::String(space));
            }
            if let Some(name) = clean_opt(req.name) {
                args.insert("name".into(), Value::String(name));
            }
            if let Some(folder) = clean_opt(req.folder) {
                args.insert("folder".into(), Value::String(folder));
            }
            if let Some(argv) = argv {
                args.insert("argv".into(), json!(argv));
            }
            if let Some(task) = clean_opt(req.task) {
                args.insert("task".into(), Value::String(task));
            }
            args.insert("focus".into(), Value::Bool(req.focus.unwrap_or(false)));
            send_control(&json!({ "do": "tab.new", "args": Value::Object(args) }), LAUNCH_TIMEOUT).await
        }
        other => Err(ApiError::new(
            "invalid",
            format!("unsupported pane mode {other:?}"),
            "use \"split-right\", \"split-down\", or \"tab\"",
        )),
    }
}

pub async fn pane_close(req: PaneCloseRequest) -> Result<Value, ApiError> {
    let path =
        app_socket_path().ok_or_else(|| ApiError::new("unavailable", "cannot locate Herdr app home directory", ""))?;
    pane_close_at(&path, req).await
}

async fn pane_close_at(path: &Path, req: PaneCloseRequest) -> Result<Value, ApiError> {
    let pane = req.pane.trim().to_string();
    if pane.is_empty() {
        return Err(ApiError::new("invalid", "pane id is required", ""));
    }
    match send_control_at(path, &json!({ "do": "pane.close", "args": { "pane": pane } }), SHORT_TIMEOUT).await {
        Ok(val) => Ok(val),
        Err(err)
            if req.allow_close_space
                && err.kind == "app_error"
                && err.message.contains("space.close")
                && err.message.contains("confirmed") =>
        {
            let space_id = match clean_opt(req.space) {
                Some(id) => Some(id),
                None => find_space_of_pane_at(path, &pane).await,
            };
            let Some(space_id) = space_id else {
                return Err(err);
            };
            let closed = send_control_at(
                path,
                &json!({ "do": "space.close", "args": { "id": space_id, "confirmed": true } }),
                SHORT_TIMEOUT,
            )
            .await?;
            Ok(json!({ "closed_space": space_id, "reply": closed }))
        }
        Err(err) => Err(err),
    }
}

/// Close the Herdr pane backed by `terminal` (if it still exists, closing its
/// space when it was the last pane) and remove the finished core terminal record.
pub async fn cleanup_exited_pane(config: &Config, terminal: &str) {
    let terminal = terminal.trim();
    if terminal.is_empty() {
        return;
    }
    if !terminal_is_finished(config, terminal).await {
        return;
    }
    let Some(path) = app_socket_path() else {
        eprintln!("herdr-bridge: leaving exited terminal {terminal} for retry: cannot locate Herdr app home");
        return;
    };
    let pane = match find_pane_by_terminal_at(&path, terminal).await {
        Ok(pane) => pane,
        Err(err) => {
            eprintln!("herdr-bridge: leaving exited terminal {terminal} for retry: {err}");
            return;
        }
    };
    if let Some((pane, space)) = pane {
        // The terminal may have been restarted/reattached while the app listing was in flight.
        if !terminal_is_finished(config, terminal).await {
            return;
        }
        let req = PaneCloseRequest { pane, space: Some(space), allow_close_space: true };
        if let Err(err) = pane_close_at(&path, req).await {
            eprintln!("herdr-bridge: failed to close exited pane for {terminal}: {err}");
            return;
        }
    }
    if !terminal_is_finished(config, terminal).await {
        return;
    }
    if let Err(err) = crate::core::call(config, "terminal.rm", json!({ "terminal": terminal })).await
        && err.kind != "not_found"
    {
        eprintln!("herdr-bridge: failed to remove exited terminal {terminal}: {err}");
    }
}

async fn terminal_is_finished(config: &Config, terminal: &str) -> bool {
    match crate::core::call(config, "terminal.get", json!({ "terminal": terminal })).await {
        Ok(record) => record.get("state").and_then(Value::as_str) == Some("finished"),
        Err(err) => {
            if err.kind != "not_found" {
                eprintln!("herdr-bridge: cannot verify state of exited terminal {terminal}: {err}");
            }
            false
        }
    }
}

async fn find_pane_by_terminal_at(path: &Path, terminal: &str) -> Result<Option<(String, String)>, ApiError> {
    let ls = send_control_at(path, &json!({ "ls": true }), SHORT_TIMEOUT).await?;
    let spaces = ls
        .get("spaces")
        .and_then(Value::as_array)
        .ok_or_else(|| ApiError::internal("Herdr app ls reply is missing the spaces list"))?;
    for space in spaces {
        let Some(sid) = space.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(tabs) = space.get("tabs").and_then(Value::as_array) else {
            continue;
        };
        for tab in tabs {
            let Some(terms) = tab.get("terminals").and_then(Value::as_array) else {
                continue;
            };
            for term in terms {
                if term.get("terminal").and_then(Value::as_str) == Some(terminal)
                    && let Some(pane) = term.get("pane").and_then(Value::as_str)
                {
                    return Ok(Some((pane.to_string(), sid.to_string())));
                }
            }
        }
    }
    Ok(None)
}

async fn find_space_of_pane_at(path: &Path, pane_id: &str) -> Option<String> {
    let ls = send_control_at(path, &json!({ "ls": true }), SHORT_TIMEOUT).await.ok()?;
    for space in ls.get("spaces")?.as_array()? {
        let sid = space.get("id")?.as_str()?;
        for tab in space.get("tabs")?.as_array()? {
            for term in tab.get("terminals")?.as_array()? {
                if term.get("pane").and_then(Value::as_str) == Some(pane_id) {
                    return Some(sid.to_string());
                }
            }
        }
    }
    None
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::os::unix::net::UnixListener;

    #[tokio::test]
    async fn pane_close_falls_back_to_confirmed_space_close_on_last_pane() {
        let dir = std::env::temp_dir().join(format!("herdr-pwa-app-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("herdr-app.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let server = std::thread::spawn(move || {
            let mut seen = Vec::new();
            for _ in 0..2 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                BufReader::new(&stream).read_line(&mut line).unwrap();
                let cmd: Value = serde_json::from_str(&line).unwrap();
                let action = cmd["do"].as_str().unwrap_or("").to_string();
                seen.push(cmd);
                let reply = if action == "pane.close" {
                    json!({ "error": "space.close ends its terminals: pass confirmed: true" })
                } else {
                    json!({ "ok": true })
                };
                stream.write_all(format!("{reply}\n").as_bytes()).unwrap();
            }
            seen
        });

        let result = pane_close_at(
            &sock,
            PaneCloseRequest { pane: "p1".into(), space: Some("sp1".into()), allow_close_space: true },
        )
        .await
        .unwrap();
        assert_eq!(result["closed_space"], "sp1");

        let seen = server.join().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!(seen[0]["do"], "pane.close");
        assert_eq!(seen[0]["args"]["pane"], "p1");
        assert_eq!(seen[1]["do"], "space.close");
        assert_eq!(seen[1]["args"]["id"], "sp1");
        assert_eq!(seen[1]["args"]["confirmed"], true);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
