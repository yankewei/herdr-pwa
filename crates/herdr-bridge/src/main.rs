//! herdr-bridge: a local HTTP/WebSocket + PWA gateway for herdr-core.

mod app;
mod config;
mod core;
mod push;
mod relay;
mod server;
mod service;
mod setup;
mod state;
mod update;

use anyhow::{Context, Result, anyhow, bail};
use clap::{Parser, Subcommand};
use serde_json::json;
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "herdr-bridge", version, about = "Phone PWA bridge for herdr-core")]
struct Cli {
    /// Path to bridge.toml (default: ~/.config/herdr-pwa/bridge.toml).
    #[arg(long, global = true, value_name = "PATH")]
    config: Option<PathBuf>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run the bridge server in the foreground.
    Run {
        /// Started by `service start`; recorded in the pid file.
        #[arg(long, hide = true)]
        managed: bool,
    },
    /// Report whether the bridge is running.
    Status,
    /// List paired devices (no tokens).
    Devices,
    /// Create or show the current pairing code and QR link.
    Code {
        /// Replace any pending code with a fresh one.
        #[arg(long = "new")]
        new_code: bool,
        /// Only show an existing active code without creating a new one.
        #[arg(long)]
        existing: bool,
        /// Make the primary link/QR point at public_url / Cloudflare named tunnel instead of lan_url.
        #[arg(long)]
        public: bool,
        /// Accepted for the mod's JSON contract; output is always JSON.
        #[arg(long)]
        json: bool,
        /// Also write the pairing QR as an SVG in this folder.
        #[arg(long, value_name = "DIR")]
        qr_dir: Option<PathBuf>,
    },
    /// Revoke a paired device by id or id prefix.
    Revoke {
        /// Device id or unique id prefix (omit when using --all).
        device: Option<String>,
        /// Revoke every paired device.
        #[arg(long)]
        all: bool,
    },
    /// Rotate the relay secret and reconnect the relay.
    RotateSecret,
    /// Internal: refresh the embedded Herdr app mod from this executable.
    #[command(name = "__refresh-mod", hide = true)]
    RefreshMod,
    /// Check for or install a newer herdr-bridge release from GitHub.
    Update {
        /// Report whether an update is available without downloading it.
        #[arg(long)]
        check: bool,
        /// Install a specific release tag or version (for example v0.2.0 or 0.2.0).
        #[arg(long, value_name = "VERSION")]
        version: Option<String>,
        /// Reinstall even when the target version is already installed.
        #[arg(long)]
        force: bool,
        /// Do not restart a running bridge after updating.
        #[arg(long)]
        no_restart: bool,
    },
    /// Start, stop, or configure OS auto-start for the background bridge.
    Service {
        #[command(subcommand)]
        action: ServiceCmd,
    },
    /// Install the Herdr app mod, configure the relay, and enable background auto-start.
    Setup {
        /// Cloudflare Worker relay URL (e.g. https://herdr-pwa.example.workers.dev). Pass "" to disable.
        #[arg(long)]
        relay_url: Option<String>,
        /// Start in the background without installing a LaunchAgent / systemd auto-start service.
        #[arg(long)]
        no_autostart: bool,
        /// Skip installing the embedded Herdr app mod.
        #[arg(long)]
        no_mod: bool,
    },
}

#[derive(Subcommand)]
enum ServiceCmd {
    Start,
    Stop,
    /// Install and start login auto-start (LaunchAgent on macOS, systemd user service on Linux).
    Install,
    /// Remove login auto-start and stop the bridge.
    Uninstall,
}

#[tokio::main]
async fn main() {
    if let Err(err) = run().await {
        eprintln!("herdr-bridge: {err:#}");
        std::process::exit(1);
    }
}

fn print_json(value: &serde_json::Value) -> Result<()> {
    println!("{}", serde_json::to_string_pretty(value)?);
    Ok(())
}

fn reexec(exe: &std::path::Path) -> Result<()> {
    let args: Vec<std::ffi::OsString> = std::env::args_os().skip(1).collect();
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let err = std::process::Command::new(exe).args(&args).exec();
        Err(anyhow!("restart {}: {err}", exe.display()))
    }
    #[cfg(not(unix))]
    {
        std::process::Command::new(exe).args(&args).spawn().with_context(|| format!("restart {}", exe.display()))?;
        std::process::exit(0);
    }
}

async fn run() -> Result<()> {
    let cli = Cli::parse();
    if matches!(&cli.cmd, Cmd::RefreshMod) {
        let app_home = setup::herdr_app_home();
        let (mod_path, _) = setup::install_mod(&app_home)?;
        println!("{}", mod_path.display());
        return Ok(());
    }
    let (config, config_path) = config::Config::load(cli.config.as_deref())?;
    let state_dir = service::state_dir();

    match cli.cmd {
        Cmd::Run { managed } => {
            service::ensure_state_dir(&state_dir)?;
            if service::health(&config).await.is_some() {
                bail!("bridge is already running for {}", config.listen);
            }
            service::write_pid(&state_dir, managed)?;
            let result = server::serve(config, state_dir.clone(), managed).await;
            service::remove_pid(&state_dir);
            match result? {
                server::ServeOutcome::Exited => Ok(()),
                server::ServeOutcome::Restart(exe) => reexec(&exe),
            }
        }
        Cmd::Status => {
            let status = service::status_json(&config_path, &config, &state_dir).await;
            print_json(&status)
        }
        Cmd::Devices => {
            let devices = state::list_devices(&state_dir)?;
            print_json(&json!({"devices": devices}))
        }
        Cmd::Code { new_code, existing, public, json: _, qr_dir } => {
            let now = state::now_ms();
            let pairing = if existing && !new_code {
                match state::current_pairing(&state_dir, now)? {
                    Some(pairing) => pairing,
                    None => return print_json(&json!({"pairing": null})),
                }
            } else {
                state::current_or_new_pairing(&state_dir, new_code, now)?
            };
            let public_base = config.base_url();
            let public_link = format!("{public_base}/pair?code={}", pairing.code);
            let lan_link = config.lan_url().map(|base| format!("{base}/pair?code={}", pairing.code));
            let preferred_base = if public { public_base } else { config.preferred_url() };
            let preferred = format!("{preferred_base}/pair?code={}", pairing.code);
            let variant = if public { "public" } else { "lan" };
            let qr_path = render_qr(&preferred, &pairing.code, variant, qr_dir.as_deref().unwrap_or(&state_dir))?;
            let view = state::PairingView {
                code: pairing.code,
                expires_ms: pairing.expires_ms,
                link: preferred,
                lan_link,
                public_link,
                qr_path: qr_path.display().to_string(),
            };
            print_json(&serde_json::to_value(view)?)
        }
        Cmd::Revoke { device, all } => {
            if all {
                if device.is_some() {
                    bail!("pass either a device id or --all, not both");
                }
                let count = state::revoke_all(&state_dir)?;
                print_json(&json!({"revoked_all": count}))
            } else {
                let device = device.as_deref().context("give a device id or prefix, or pass --all")?;
                match state::revoke(&state_dir, device)? {
                    Some(id) => print_json(&json!({"revoked": id})),
                    None => bail!("no paired device matches {device:?}"),
                }
            }
        }
        Cmd::RotateSecret => {
            let secret = state::rotate_relay_secret(&state_dir)?;
            let bridge_id = state::derive_bridge_id(&secret);
            let status = service::status_json(&config_path, &config, &state_dir).await;
            let running = status["running"].as_bool() == Some(true);
            let managed = status["managed"].as_bool() == Some(true);
            let mut restarted = false;
            if running && managed {
                if setup::has_os_autostart() {
                    restarted = setup::restart_autostart(&config, &state_dir).await?;
                } else {
                    let exe = std::env::current_exe().context("locate herdr-bridge executable")?;
                    service::stop_service(&config_path, &config, &state_dir).await?;
                    service::start_service_with_exe(&exe, cli.config.as_deref(), &config_path, &config, &state_dir)
                        .await?;
                    restarted = true;
                }
            }
            print_json(&json!({
                "rotated": true,
                "bridge_id": bridge_id,
                "restarted": restarted,
                "restart_required": running && !restarted,
                "note": "Devices paired through the relay must pair again; direct LAN/Wi-Fi devices keep working.",
            }))
        }
        Cmd::RefreshMod => unreachable!("handled before loading config"),
        Cmd::Update { check, version, force, no_restart } => {
            let exe = std::env::current_exe().context("locate herdr-bridge executable")?;
            let opts = update::UpdateOptions::production(exe.clone())?;
            let request = update::UpdateRequest { version, check_only: check, force };
            let mut outcome = update::run_update(&opts, &request).await?;
            if outcome.updated {
                if let Err(err) = update::refresh_embedded_mod(&exe) {
                    eprintln!("herdr-bridge: failed to refresh Herdr mod: {err:#}");
                }
                let status = service::status_json(&config_path, &config, &state_dir).await;
                let running = status["running"].as_bool() == Some(true);
                let managed = status["managed"].as_bool() == Some(true);
                if running {
                    if no_restart || !managed {
                        outcome.restart_required = true;
                    } else if setup::has_os_autostart() {
                        if !setup::autostart_uses_exe(&exe) {
                            eprintln!(
                                "herdr-bridge: the running service uses a different executable path; restart it manually"
                            );
                            outcome.restart_required = true;
                        } else {
                            let restarted = setup::restart_autostart(&config, &state_dir).await?;
                            outcome.restarted = restarted;
                            outcome.restart_required = !restarted;
                        }
                    } else {
                        service::stop_service(&config_path, &config, &state_dir).await?;
                        service::start_service_with_exe(&exe, cli.config.as_deref(), &config_path, &config, &state_dir)
                            .await?;
                        outcome.restarted = true;
                    }
                }
            }
            print_json(&serde_json::to_value(outcome)?)
        }
        Cmd::Service { action } => {
            let status = match action {
                ServiceCmd::Start => {
                    service::start_service(cli.config.as_deref(), &config_path, &config, &state_dir).await?
                }
                ServiceCmd::Stop => service::stop_service(&config_path, &config, &state_dir).await?,
                ServiceCmd::Install => {
                    setup::install_autostart(cli.config.as_deref(), &config_path, &config, &state_dir).await?
                }
                ServiceCmd::Uninstall => setup::uninstall_autostart(&config_path, &config, &state_dir).await?,
            };
            print_json(&status)
        }
        Cmd::Setup { relay_url, no_autostart, no_mod } => {
            if let Some(url) = relay_url.as_deref() {
                setup::upsert_relay_url(&config_path, url)?;
            }
            let (config, config_path) = config::Config::load(cli.config.as_deref())?;
            if !no_mod {
                let app_home = setup::herdr_app_home();
                let (mod_path, backup) = setup::install_mod(&app_home)?;
                if let Some(backup_path) = backup {
                    println!("Backed up existing mod to {}", backup_path.display());
                }
                println!("Installed Herdr app mod at {}", mod_path.display());
            }
            let status = if no_autostart {
                service::start_service(cli.config.as_deref(), &config_path, &config, &state_dir).await?
            } else {
                setup::install_autostart(cli.config.as_deref(), &config_path, &config, &state_dir).await?
            };
            println!("herdr-bridge is running.");
            if let Some(https_url) = status["https_url"].as_str() {
                println!("HTTPS URL: {https_url}");
            }
            if let Some(lan_url) = status["lan_url"].as_str() {
                println!("Wi-Fi URL: {lan_url}");
            }
            println!("Next: open Herdr -> Cmd/Ctrl+Shift+P -> Herdr PWA -> Pair a device.");
            Ok(())
        }
    }
}

fn render_qr(link: &str, code: &str, variant: &str, dir: &std::path::Path) -> Result<PathBuf> {
    std::fs::create_dir_all(dir).with_context(|| format!("create QR folder {}", dir.display()))?;
    let name = format!("pairing-qr-{}-{variant}.svg", code.replace('-', "").to_lowercase());
    let path = dir.join(&name);
    // Remove stale QR SVGs from previous pairing codes so they don't accumulate.
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let text = file_name.to_string_lossy();
            if text.starts_with("pairing-qr-") && text.ends_with(".svg") && text != name {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }
    let qr = qrcode::QrCode::new(link.as_bytes()).map_err(|err| anyhow!("pairing QR: {err}"))?;
    let svg = qr
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(240, 240)
        .dark_color(qrcode::render::svg::Color("#0b0f14"))
        .light_color(qrcode::render::svg::Color("#ffffff"))
        .quiet_zone(true)
        .build();
    std::fs::write(&path, svg).with_context(|| format!("write {}", path.display()))?;
    Ok(path)
}
