import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { exec, home, appHome, theme, checking } from "herdr";
import config from "./config.js";

export default class HerdrPwa extends View {
  init(_props, cx) {
    this.status = null;
    this.devices = [];
    this.pairing = null;
    this.showPairing = false;
    this.qrMode = "lan";
    this.qrModePinned = false;
    this.busy = null;
    this.refreshing = false;
    this.loadGen = 0;
    this.resolvedBinary = config.binary || null;
    this.error = null;
    this.confirmRevoke = null;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(5000, (cx) => this.refresh(cx));
  }

  binaryCandidates() {
    if (this.resolvedBinary) return [this.resolvedBinary];
    return [
      `${home()}/.local/bin/herdr-bridge`,
      "/opt/homebrew/bin/herdr-bridge",
      "/usr/local/bin/herdr-bridge",
      `${home()}/.cargo/bin/herdr-bridge`,
      "herdr-bridge",
    ];
  }

  // Every command has a bounded lifetime. No shell and no service in a render.
  async command(args) {
    const prefix = config.config ? ["--config", config.config] : [];
    const exportQR = args[0] === "code" ? ["--qr-dir", `${appHome()}/data/herdr-pwa`] : [];
    const fullArgs = [...prefix, ...args, ...exportQR];
    let result = null;
    let lastError = null;
    for (const binary of this.binaryCandidates()) {
      try {
        result = await exec(binary, fullArgs, { timeout: 40000 });
        this.resolvedBinary = binary;
        break;
      } catch (err) {
        lastError = err;
      }
    }
    if (!result) throw lastError || new Error("Could not find herdr-bridge binary");
    if (result.code !== 0) throw new Error((result.stderr || result.stdout || "Bridge command failed").trim());
    const value = JSON.parse(result.stdout);
    if (args[0] === "code" && value.qr_path) {
      const file = value.qr_path.split(/[/\\]/).pop();
      value.qr_asset = `data/herdr-pwa/${file}`;
    }
    return value;
  }

  codeArgs(extra = []) {
    const args = ["code", ...extra];
    if (this.qrMode === "public") args.push("--public");
    args.push("--json");
    return args;
  }

  async load(gen) {
    const status = await this.command(["status"]);
    if (gen !== this.loadGen) return;
    // Keep loaded information only while it belongs to a live bridge.
    if (!status.running) {
      if (!this.qrModePinned && status.https_url) {
      this.qrMode = "public";
    }
    this.status = status;
      this.devices = [];
      this.pairing = null;
      this.showPairing = false;
      return;
    }
    const devices = await this.command(["devices"]);
    if (gen !== this.loadGen) return;
    let pairing = null;
    if (this.showPairing) {
      const existing = await this.command(this.codeArgs(["--existing"]));
      if (gen !== this.loadGen) return;
      if (existing && existing.code) {
        pairing = existing;
      } else if (this.pairing && this.pairing.expires_ms <= Date.now()) {
        // Keep the expired state visible until the user creates a fresh code.
        pairing = this.pairing;
      } else {
        // Code was consumed by a phone; hide the pairing panel cleanly.
        this.showPairing = false;
      }
    }
    if (!this.qrModePinned && status.https_url) {
      this.qrMode = "public";
    }
    this.status = status;
    this.devices = devices.devices;
    this.pairing = pairing;
  }

  refresh(cx) {
    if (this.busy || this.refreshing) return;
    this.refreshing = true;
    const gen = ++this.loadGen;
    cx.spawn(async (cx) => {
      try {
        await this.load(gen);
        if (gen === this.loadGen) this.error = null;
      } catch (error) {
        if (gen === this.loadGen) {
          this.error = String(error);
          this.status = null;
          this.pairing = null;
          this.devices = [];
        }
      } finally {
        this.refreshing = false;
        cx.notify();
      }
    });
  }

  action(args, cx) {
    if (this.busy) return;
    this.busy = args[0];
    this.error = null;
    this.confirmRevoke = null;
    const gen = ++this.loadGen;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const result = await this.command(args);
        if (args[0] === "code") {
          if (result && result.code) {
            this.showPairing = true;
            this.pairing = result;
          } else {
            this.showPairing = false;
            this.pairing = null;
          }
        }
        if (args[0] === "revoke") this.showPairing = false;
        await this.load(gen);
      } catch (error) {
        this.error = String(error);
        if (args[0] === "code") this.pairing = null;
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  switchQrMode(mode, cx) {
    if (this.busy || this.qrMode === mode) return;
    this.qrModePinned = true;
    this.qrMode = mode;
    this.action(this.codeArgs(["--existing"]), cx);
  }

  render() {
    const t = theme();
    const running = this.status?.running === true;
    const managed = this.status?.managed === true;
    const waiting = Boolean(this.busy);
    const pair = running && this.pairing;
    const expired = pair && pair.expires_ms <= Date.now();
    const button = (id, text, click, active = false) => div().id(id).px(12).py(7).rounded(6)
      .border_1().border_color(active ? t.ansi2 : t.border).bg(active ? t.hover : t.raised).text_size(12).cursor_pointer()
      .when(waiting, (el) => el.opacity(0.5))
      .hover((s) => s.bg(t.hover))
      .on_click((_event, cx) => { if (!waiting) click(cx); }).child(text);
    const serviceLabel = running ? (managed ? "Stop" : "Refresh") : "Start bridge";
    const serviceClick = (cx) => {
      if (running && !managed) this.refresh(cx);
      else this.action(["service", running ? "stop" : "start"], cx);
    };

    const httpsUrl = this.status?.https_url;
    const lanUrl = this.status?.lan_url;
    const hasBothUrls = Boolean(
      pair && httpsUrl && pair.lan_link && pair.public_link && pair.lan_link !== pair.public_link,
    );

    return v_flex().id("herdr-pwa").size_full().min_h(0).bg(t.surface).text_color(t.foreground)
      .child(h_flex().px(20).py(16).items_center().justify_between()
        .child(div().text_size(17).font_semibold().child("Herdr PWA"))
        .child(div().text_size(12).text_color(running ? t.ansi2 : t.muted)
          .child(this.busy ? "Working…" : running ? "Running" : this.error ? "Unavailable" : this.status ? "Stopped" : "Checking…")))
      .child(v_flex().id("pwa-content").flex_1().min_h(0).overflow_y_scroll().px(20).pb(20).gap(16)
        .child(div().text_size(13).text_color(t.muted)
          .child("Connect your phone to the terminals and agents on this computer with the Herdr PWA."))
        .child(h_flex().gap(8).items_center()
          .child(button("pwa-service", serviceLabel, serviceClick))
          .child(button("pwa-refresh", "Refresh", (cx) => this.refresh(cx))))
        .when(running, (el) => el
          .child(div().text_size(12).text_color(t.dim).child(`${this.status.connections == null ? "Bridge" : `${this.status.connections} connected`} · ${this.devices.length} paired`))
          .child(div().text_size(12).text_color(t.muted).child(managed
            ? "Runs in the background. Stop ends it."
            : "Started in a terminal. Stop it there."))
          .when(Boolean(lanUrl), (el) => el.child(div().text_size(12).text_color(t.muted).child(`Wi-Fi: ${lanUrl}`)))
          .when(Boolean(httpsUrl), (el) => el.child(div().text_size(12).text_color(t.muted).child(
            this.status.public_source === "relay"
              ? `HTTPS: ${httpsUrl} (${this.status.relay_connected ? "relay connected" : "connecting…"})`
              : `HTTPS: ${httpsUrl}`,
          )))
          .child(button("pwa-pair", pair ? "New pairing code" : "Pair a device", (cx) => this.action(this.codeArgs(["--new"]), cx))))
        .when(Boolean(pair), (el) => el.child(v_flex().items_center().gap(10).py(12)
          .when(!expired && hasBothUrls, (qr) => qr.child(h_flex().gap(8)
            .child(button("pwa-qr-lan", "Wi-Fi QR", (cx) => this.switchQrMode("lan", cx), this.qrMode !== "public"))
            .child(button("pwa-qr-public", "HTTPS QR", (cx) => this.switchQrMode("public", cx), this.qrMode === "public"))))
          .when(!expired && Boolean(pair.qr_asset), (qr) => qr.child(image(pair.qr_asset).w(240).h(240)))
          .child(div().text_size(24).font_semibold().child(expired ? "Code expired" : pair.code))
          .child(div().text_size(12).text_color(t.muted).child(expired
            ? "Create a new code to pair your device."
            : `One use · expires ${new Date(pair.expires_ms).toLocaleTimeString()}`))
          .when(!expired, (qr) => qr.child(h_flex().gap(8)
            .child(button("pwa-copy-link", pair.lan_link && pair.link === pair.lan_link ? "Copy Wi-Fi link" : "Copy pairing link", (cx) => cx.write_to_clipboard(pair.link)))
            .when(hasBothUrls, (row) => row
              .child(button("pwa-copy-alt", this.qrMode === "public" ? "Copy Wi-Fi link" : "Copy HTTPS link", (cx) => cx.write_to_clipboard(this.qrMode === "public" ? pair.lan_link : pair.public_link))))))
          .child(div().text_size(12).text_color(t.muted).child(hasBothUrls
            ? "Scan with your phone's camera. Wi-Fi connects locally; HTTPS works outside Wi-Fi and installs as a PWA."
            : "Scan with your phone's camera on the same Wi-Fi, or open the link and enter the code."))))
        .when(running, (el) => el
          .child(div().pt(4).text_size(13).font_semibold().child("Paired devices"))
          .when(this.devices.length === 0, (empty) => empty.child(div().text_size(12).text_color(t.muted).child("Pair your first device to open terminals on your phone.")))
          .children(this.devices.map((device) => v_flex().gap(8).py(10).border_b(1).border_color(t.border)
            .child(h_flex().items_center().gap(12)
              .child(v_flex().flex_1().min_w(0).gap(3)
                .child(div().truncate().text_size(13).child(device.name))
                .child(div().text_size(11).text_color(t.dim).child(`Last seen ${new Date(device.last_seen_ms).toLocaleString()}`)))
              .child(button(`pwa-revoke-${device.id}`, "Revoke", (cx) => { this.confirmRevoke = device.id; cx.notify(); })))
            .when(this.confirmRevoke === device.id, (row) => row
              .child(div().text_size(12).text_color(t.muted).child("Disconnect this device and require pairing again?"))
              .child(h_flex().gap(8)
                .child(button(`pwa-confirm-${device.id}`, "Revoke access", (cx) => this.action(["revoke", device.id], cx)))
                .child(button(`pwa-cancel-${device.id}`, "Cancel", (cx) => { this.confirmRevoke = null; cx.notify(); })))))))
        .when(Boolean(this.error), (el) => el.child(div().p(10).rounded(6).border_1().border_color(t.blocked).text_size(12).text_color(t.blocked).child(this.error)))
        .when(!running && !this.error, (el) => el
          .child(div().text_size(12).text_color(t.muted)
            .child("Start the bridge to accept phone connections. Your terminals stay on this computer."))));
  }
}
