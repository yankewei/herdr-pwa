import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import AgentIcon from "./AgentIcon";
import { describeError, getMe, rpc, wsUrl } from "./api";
import { statusBadge, terminalTitle, type TerminalRecord } from "./types";

const DATA = 0;
const CREDIT = 1;
const CLOSE = 2;
const RESIZE = 3;
const FOCUS = 4;
const SIZE_CONTROL = 7;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

type OverlayState = { title: string; detail?: string; retry?: boolean };

function u16le(view: Uint8Array, offset: number): number {
  return view[offset] | (view[offset + 1] << 8);
}

function u32le(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function closeMessage(info: { reason?: string; exit_code?: number | null; signal?: number | null }): string {
  const reason = info.reason || "closed";
  if (reason === "exited") {
    if (info.signal != null) return `Program ended by signal ${info.signal}`;
    if (info.exit_code != null) return `Program exited with code ${info.exit_code}`;
    return "Program exited";
  }
  switch (reason) {
    case "killed":
      return "Terminal was killed";
    case "server_stop":
      return "Core stopped";
    case "host_shutdown":
      return "Machine shut down";
    case "holder_lost":
      return "Terminal holder was lost";
    case "stopped_by_restart":
      return "Stopped after core restart";
    case "size_control_lost":
      return "Terminal size control changed";
    default:
      return reason;
  }
}

export default function TerminalView({ terminal, onBack }: { terminal: TerminalRecord; onBack: () => void }) {
  const isLive = terminal.state === "live";
  const badge = statusBadge(terminal);
  const title = terminalTitle(terminal);

  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const readyRef = useRef(false);
  const sizeControlRef = useRef(true);

  const [connState, setConnState] = useState<"connecting" | "connected" | "reconnecting" | "closed">("connecting");
  const [overlay, setOverlay] = useState<OverlayState | null>(null);
  const [composer, setComposer] = useState("");
  const [sending, setSending] = useState(false);
  const [flash, setFlash] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const [read, setRead] = useState<{ text: string; loading: boolean; error?: string } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);

  const sendFrame = useCallback((kind: number, payload: Uint8Array) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const frame = new Uint8Array(1 + payload.length);
    frame[0] = kind;
    frame.set(payload, 1);
    ws.send(frame);
  }, []);

  const sendBytes = useCallback(
    (data: string | Uint8Array) => {
      const bytes = typeof data === "string" ? encoder.encode(data) : data;
      sendFrame(DATA, bytes);
    },
    [sendFrame],
  );

  const sendResize = useCallback(() => {
    const term = termRef.current;
    if (!term || !readyRef.current) return;
    const payload = new Uint8Array(4);
    const view = new DataView(payload.buffer);
    view.setUint16(0, term.cols, true);
    view.setUint16(2, term.rows, true);
    sendFrame(RESIZE, payload);
  }, [sendFrame]);

  // Create the terminal renderer once per terminal address.
  useEffect(() => {
    if (!isLive) return;
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      allowProposedApi: false,
      allowTransparency: false,
      cursorBlink: false,
      convertEol: false,
      scrollback: 2000,
      minimumContrastRatio: 4.5,
      fontSize: window.innerWidth < 390 ? 12 : 13,
      lineHeight: 1.12,
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      theme: {
        background: "#ffffff",
        foreground: "#18202a",
        cursor: "#0f766e",
        cursorAccent: "#ffffff",
        selectionBackground: "#0d948833",
        black: "#18202a",
        red: "#dc2626",
        green: "#15803d",
        yellow: "#b45309",
        blue: "#2563eb",
        magenta: "#9333ea",
        cyan: "#0e7490",
        white: "#64748b",
        brightBlack: "#64748b",
        brightRed: "#ef4444",
        brightGreen: "#16a34a",
        brightYellow: "#d97706",
        brightBlue: "#3b82f6",
        brightMagenta: "#a855f7",
        brightCyan: "#0891b2",
        brightWhite: "#334155",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(host);
    try {
      fit.fit();
    } catch {
      // The layout may not have settled yet; ResizeObserver fits again.
    }
    const onData = term.onData((data) => {
      if (readyRef.current) sendBytes(data);
    });
    const onResize = term.onResize(() => {
      // Resize is sent explicitly by our ResizeObserver, not by SIZE_CONTROL updates.
    });
    termRef.current = term;
    fitRef.current = fit;

    // Touch scrolling for mobile: xterm v6's custom viewport does not reliably
    // handle vertical touch drag on iOS/Android, and full-screen TUIs
    // (opencode, claude, vim, less) need mouse wheel or arrow events instead of
    // scrollback scrolling.
    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastTime = 0;
    let velocityY = 0;
    let accumY = 0;
    let axis: "none" | "x" | "y" = "none";
    let momentumRaf: number | null = null;
    let touchCol = 1;
    let touchRow = 1;

    const stopMomentum = () => {
      if (momentumRaf != null) {
        window.cancelAnimationFrame(momentumRaf);
        momentumRaf = null;
      }
    };

    const lineHeightPx = () => {
      const fs = term.options.fontSize ?? 13;
      const lh = term.options.lineHeight ?? 1.12;
      return Math.max(14, Math.round(fs * lh));
    };

    const applyScrollLines = (lines: number) => {
      if (lines === 0) return;
      if (term.modes.mouseTrackingMode !== "none") {
        if (!readyRef.current) return;
        const btn = lines > 0 ? 65 : 64;
        const count = Math.min(Math.abs(lines), 5);
        const seq = `\x1b[<${btn};${touchCol};${touchRow}M`;
        sendBytes(seq.repeat(count));
        return;
      }
      if (term.buffer.active.type === "alternate") {
        if (!readyRef.current) return;
        const appKeys = term.modes.applicationCursorKeysMode;
        const key = lines > 0 ? (appKeys ? "\x1bOB" : "\x1b[B") : appKeys ? "\x1bOA" : "\x1b[A";
        const count = Math.min(Math.abs(lines), 5);
        sendBytes(key.repeat(count));
        return;
      }
      term.scrollLines(lines);
    };

    const updateTouchCell = (touch: Touch) => {
      const rect = host.getBoundingClientRect();
      const relX = Math.max(0, Math.min(rect.width - 1, touch.clientX - rect.left));
      const relY = Math.max(0, Math.min(rect.height - 1, touch.clientY - rect.top));
      touchCol = Math.max(1, Math.min(term.cols || 80, Math.floor((relX / Math.max(1, rect.width)) * (term.cols || 80)) + 1));
      touchRow = Math.max(1, Math.min(term.rows || 24, Math.floor((relY / Math.max(1, rect.height)) * (term.rows || 24)) + 1));
    };

    const onTouchStart = (e: TouchEvent) => {
      stopMomentum();
      if (e.touches.length !== 1) {
        touchId = null;
        axis = "none";
        return;
      }
      const t = e.touches[0];
      touchId = t.identifier;
      startX = t.clientX;
      startY = t.clientY;
      lastY = t.clientY;
      lastTime = performance.now();
      velocityY = 0;
      accumY = 0;
      axis = "none";
      updateTouchCell(t);
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchId == null || e.touches.length !== 1) return;
      const t = Array.from(e.touches).find((item) => item.identifier === touchId);
      if (!t) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (axis === "none") {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        const canPanX = host.scrollWidth > host.clientWidth + 1;
        axis = canPanX && Math.abs(dx) > Math.abs(dy) * 1.2 ? "x" : "y";
      }
      if (axis !== "y") return;
      e.preventDefault();
      updateTouchCell(t);
      const now = performance.now();
      const stepY = lastY - t.clientY; // finger up -> positive -> scroll down
      const dt = Math.max(1, now - lastTime);
      velocityY = velocityY * 0.4 + (stepY / dt) * 0.6;
      lastY = t.clientY;
      lastTime = now;
      accumY += stepY;
      const lh = lineHeightPx();
      const lines = Math.trunc(accumY / lh);
      if (lines !== 0) {
        accumY -= lines * lh;
        applyScrollLines(lines);
      }
    };

    const onTouchEnd = () => {
      const wasVertical = axis === "y";
      touchId = null;
      axis = "none";
      if (!wasVertical || Math.abs(velocityY) < 0.25) return;
      let v = Math.max(-2.5, Math.min(2.5, velocityY));
      let carry = 0;
      let prev = performance.now();
      const tick = (now: number) => {
        const dt = Math.min(32, Math.max(1, now - prev));
        prev = now;
        carry += v * dt;
        const lh = lineHeightPx();
        const lines = Math.trunc(carry / lh);
        if (lines !== 0) {
          carry -= lines * lh;
          applyScrollLines(lines);
        }
        v *= Math.pow(0.92, dt / 16);
        if (Math.abs(v) > 0.08) {
          momentumRaf = window.requestAnimationFrame(tick);
        } else {
          momentumRaf = null;
        }
      };
      momentumRaf = window.requestAnimationFrame(tick);
    };

    host.addEventListener("touchstart", onTouchStart, { passive: true });
    host.addEventListener("touchmove", onTouchMove, { passive: false });
    host.addEventListener("touchend", onTouchEnd, { passive: true });
    host.addEventListener("touchcancel", onTouchEnd, { passive: true });

    return () => {
      stopMomentum();
      host.removeEventListener("touchstart", onTouchStart);
      host.removeEventListener("touchmove", onTouchMove);
      host.removeEventListener("touchend", onTouchEnd);
      host.removeEventListener("touchcancel", onTouchEnd);
      onData.dispose();
      onResize.dispose();
      readyRef.current = false;
      termRef.current = null;
      fitRef.current = null;
      term.dispose();
    };
  }, [isLive, terminal.address, sendBytes]);

  // Keep the terminal screen fitted to the visual viewport so the iOS soft
  // keyboard never covers the keybar or composer.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      setViewportHeight(Math.round(vv.height));
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
    };
  }, []);

  // Attach stream with automatic reconnect for live terminals.
  useEffect(() => {
    if (!isLive) return;
    const term = termRef.current;
    if (!term) return;
    let stopped = false;
    let fatal = false;
    let connectedOnce = false;
    let retry = 0;
    let retryTimer: number | null = null;

    const closeSocket = () => {
      const old = wsRef.current;
      wsRef.current = null;
      readyRef.current = false;
      if (old) {
        old.onopen = null;
        old.onmessage = null;
        old.onclose = null;
        old.onerror = null;
        try {
          old.close();
        } catch {
          // ignore
        }
      }
    };

    const scheduleReconnect = (delay: number) => {
      if (stopped) return;
      if (retryTimer != null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      setConnState("reconnecting");
      setOverlay({ title: "Reconnecting…", detail: "Waiting for the terminal", retry: true });
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (stopped) return;
      closeSocket();
      setConnState("connecting");
      setOverlay(null);
      fatal = false;
      let opened = false;
      try {
        fitRef.current?.fit();
      } catch {
        // ignore
      }
      const cols = Math.max(1, term.cols || 80);
      const rows = Math.max(1, term.rows || 24);
      const params = new URLSearchParams({
        terminal: terminal.address,
        cols: String(cols),
        rows: String(rows),
        history: "1000",
      });
      const ws = new WebSocket(wsUrl(`/api/attach?${params.toString()}`));
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onopen = () => {
        opened = true;
      };

      ws.onmessage = (ev) => {
        if (stopped || wsRef.current !== ws) return;
        if (typeof ev.data === "string") {
          let msg: Record<string, unknown>;
          try {
            msg = JSON.parse(ev.data) as Record<string, unknown>;
          } catch {
            return;
          }
          if (msg.type === "ready") {
            if (connectedOnce) {
              term.reset();
            }
            connectedOnce = true;
            readyRef.current = true;
            sizeControlRef.current = true;
            setConnState("connected");
            setOverlay(null);
            retry = 0;
            sendFrame(FOCUS, new Uint8Array([document.visibilityState === "visible" && document.hasFocus() ? 1 : 0]));
            sendResize();
          } else if (msg.type === "error") {
            fatal = true;
            const err = (msg.error as { kind?: string; message?: string; hint?: string } | undefined) ?? {};
            if (err.kind === "unauthorized") {
              ws.close();
              window.dispatchEvent(new Event("herdr-unauthorized"));
              return;
            }
            setConnState("closed");
            setOverlay({
              title: err.message || "Cannot open terminal",
              detail: [err.hint, err.kind ? `(${err.kind})` : null].filter(Boolean).join(" "),
              retry: true,
            });
            ws.close();
          }
          return;
        }
        const view = new Uint8Array(ev.data as ArrayBuffer);
        if (view.length === 0) return;
        const kind = view[0];
        const payload = view.subarray(1);
        switch (kind) {
          case DATA: {
            const length = payload.length;
            term.write(payload, () => {
              if (length > 0 && wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
                sendFrame(CREDIT, u32le(length));
              }
            });
            break;
          }
          case CLOSE: {
            let info: { reason?: string; exit_code?: number | null; signal?: number | null } = {};
            try {
              info = JSON.parse(decoder.decode(payload));
            } catch {
              // empty close payload
            }
            const reason = info.reason || "closed";
            const recoverable =
              reason === "lost" ||
              reason === "signaled" ||
              reason === "holder_lost" ||
              reason === "size_control_lost";
            if (recoverable) {
              closeSocket();
              scheduleReconnect(reason === "size_control_lost" ? 500 : 1500);
              return;
            }
            fatal = true;
            setConnState("closed");
            setOverlay({ title: closeMessage(info), detail: `Terminal ${terminal.address}`, retry: false });
            break;
          }
          case SIZE_CONTROL: {
            if (payload.length >= 5) {
              const cols = u16le(payload, 0);
              const rows = u16le(payload, 2);
              const flags = payload[4];
              const prevLeads = sizeControlRef.current;
              const nextLeads = (flags & 1) !== 0;
              sizeControlRef.current = nextLeads;
              if (cols > 0 && rows > 0 && (term.cols !== cols || term.rows !== rows)) {
                try {
                  term.resize(cols, rows);
                } catch {
                  // ignore impossible grid sizes
                }
              }
              if (!prevLeads && nextLeads) {
                try {
                  fitRef.current?.fit();
                } catch {
                  // ignore
                }
                if (term.cols !== cols || term.rows !== rows) {
                  sendResize();
                }
              }
            }
            break;
          }
          case RESIZE: {
            if (payload.length >= 4) {
              const cols = u16le(payload, 0);
              const rows = u16le(payload, 2);
              if (cols > 0 && rows > 0 && (term.cols !== cols || term.rows !== rows)) {
                try {
                  term.resize(cols, rows);
                } catch {
                  // ignore
                }
              }
            }
            break;
          }
          default:
            break;
        }
      };
      ws.onclose = () => {
        if (stopped || wsRef.current !== ws) return;
        wsRef.current = null;
        readyRef.current = false;
        if (fatal) return;
        const nextDelay = () => Math.min(5000, 500 * 2 ** retry++);
        if (!opened) {
          void getMe()
            .then((info) => {
              if (stopped) return;
              if (!info) {
                window.dispatchEvent(new Event("herdr-unauthorized"));
              } else {
                scheduleReconnect(nextDelay());
              }
            })
            .catch(() => scheduleReconnect(nextDelay()));
          return;
        }
        scheduleReconnect(nextDelay());
      };
      ws.onerror = () => {
        // onclose handles reconnect.
      };
    };

    connect();
    return () => {
      stopped = true;
      if (retryTimer != null) window.clearTimeout(retryTimer);
      closeSocket();
    };
  }, [isLive, terminal.address, retryNonce, sendFrame, sendResize]);

  // Keep xterm fitted to the viewport and tell the core when our grid changes.
  useEffect(() => {
    if (!isLive) return;
    const host = hostRef.current;
    if (!host) return;
    let timer: number | null = null;
    const schedule = () => {
      if (timer != null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        try {
          fitRef.current?.fit();
        } catch {
          return;
        }
        sendResize();
      }, 120);
    };
    const observer = new ResizeObserver(schedule);
    observer.observe(host);
    window.addEventListener("orientationchange", schedule);
    window.visualViewport?.addEventListener("resize", schedule);
    return () => {
      observer.disconnect();
      window.removeEventListener("orientationchange", schedule);
      window.visualViewport?.removeEventListener("resize", schedule);
      if (timer != null) window.clearTimeout(timer);
    };
  }, [isLive, terminal.address, sendResize]);

  // Focus reports let the core know which viewer is active.
  useEffect(() => {
    if (!isLive) return;
    const onFocus = () => {
      if (readyRef.current) sendFrame(FOCUS, new Uint8Array([1]));
    };
    const onBlur = () => {
      if (readyRef.current) sendFrame(FOCUS, new Uint8Array([0]));
    };
    const onVisibility = () => {
      if (!readyRef.current) return;
      sendFrame(FOCUS, new Uint8Array([document.visibilityState === "visible" && document.hasFocus() ? 1 : 0]));
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [isLive, terminal.address, sendFrame]);

  // Finished terminals show their saved screen as text.
  useEffect(() => {
    if (isLive) {
      setRead(null);
      return;
    }
    let alive = true;
    setRead({ text: "", loading: true });
    rpc<{ text: string }>("terminal.read", { terminal: terminal.address, lines: 300 })
      .then((result) => {
        if (alive) setRead({ text: result.text ?? "", loading: false });
      })
      .catch((err) => {
        if (alive) setRead({ text: "", loading: false, error: describeError(err) });
      });
    return () => {
      alive = false;
    };
  }, [isLive, terminal.address, terminal.finished_ms]);

  const interrupt = async () => {
    setFlash(null);
    try {
      const result = await rpc<{ outcome: string; key: string }>("terminal.interrupt", { terminal: terminal.address });
      setFlash({ tone: "info", text: `Interrupt: ${result.outcome} (${result.key})` });
    } catch (err) {
      setFlash({ tone: "error", text: describeError(err) });
    }
  };

  const kill = async () => {
    if (!window.confirm(`Kill ${terminal.address}?`)) return;
    setFlash(null);
    try {
      await rpc("terminal.kill", { terminal: terminal.address });
    } catch (err) {
      setFlash({ tone: "error", text: describeError(err) });
    }
  };

  const sendText = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = composer;
    if (!text.trim() || sending) return;
    setSending(true);
    setFlash(null);
    try {
      await rpc("terminal.send", { terminal: terminal.address, text });
      setComposer("");
    } catch (err) {
      setFlash({ tone: "error", text: describeError(err) });
    } finally {
      setSending(false);
    }
  };

  const specialKeys: { label: string; bytes: string }[] = [
    { label: "Esc", bytes: "\x1b" },
    { label: "Tab", bytes: "\t" },
    { label: "Space", bytes: " " },
    { label: "^C", bytes: "\x03" },
    { label: "^D", bytes: "\x04" },
    { label: "↑", bytes: "\x1b[A" },
    { label: "↓", bytes: "\x1b[B" },
    { label: "→", bytes: "\x1b[C" },
    { label: "←", bytes: "\x1b[D" },
    { label: "PgUp", bytes: "\x1b[5~" },
    { label: "PgDn", bytes: "\x1b[6~" },
    { label: "⏎", bytes: "\r" },
  ];

  return (
    <div className="terminal-screen" style={viewportHeight ? { height: `${viewportHeight}px` } : undefined}>
      <header className="term-header">
        <button className="back-button" onClick={onBack} aria-label="Back to terminals">
          ‹
        </button>
        <AgentIcon terminal={terminal} size="sm" />
        <div className="term-title">
          <div className="term-name">{title}</div>
          <div className="term-address">
            {terminal.address}
            {isLive && connState !== "connected" ? ` · ${connState}` : ""}
          </div>
        </div>
        <span className={`badge ${badge.tone}`}>{badge.word}</span>
        {isLive && (
          <>
            <button className="term-action" onClick={() => void interrupt()}>
              Stop
            </button>
            <button className="term-action danger" onClick={() => void kill()}>
              Kill
            </button>
          </>
        )}
      </header>

      {flash && (
        <div className={`flash ${flash.tone}`} role="status">
          <span>{flash.text}</span>
          <button onClick={() => setFlash(null)} aria-label="Dismiss">
            ×
          </button>
        </div>
      )}

      {isLive ? (
        <>
          <div className="terminal-stage">
            <div className="terminal-host" ref={hostRef} />
            {overlay && (
              <div className="term-overlay">
                <div className="overlay-card">
                  <div className="overlay-title">{overlay.title}</div>
                  {overlay.detail && <div className="overlay-detail">{overlay.detail}</div>}
                  {overlay.retry && (
                    <div className="overlay-actions">
                      <button
                        className="primary"
                        onClick={() => {
                          setOverlay(null);
                          setRetryNonce((n) => n + 1);
                        }}
                      >
                        Reconnect
                      </button>
                      <button className="ghost" onClick={onBack}>
                        Back
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <div className="keybar" aria-label="Terminal keys">
            {specialKeys.map((key) => (
              <button
                key={key.label}
                type="button"
                className="key-button"
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => sendBytes(key.bytes)}
              >
                {key.label}
              </button>
            ))}
          </div>

          <form className="composer" onSubmit={sendText}>
            <input
              value={composer}
              onChange={(e) => setComposer(e.target.value)}
              placeholder="Message or command…"
              aria-label="Send text to terminal"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck={false}
              disabled={sending}
            />
            <button className="send-button" type="submit" disabled={sending || !composer.trim()}>
              {sending ? "…" : "Send"}
            </button>
          </form>
        </>
      ) : (
        <div className="read-view">
          <div className="finished-banner">
            Finished: {badge.word}
            {terminal.reason && terminal.reason !== badge.word ? ` · ${terminal.reason}` : ""}
          </div>
          {read?.loading && <div className="muted read-loading">Reading saved screen…</div>}
          {read?.error && <div className="notice error">{read.error}</div>}
          {read && !read.loading && !read.error && <pre className="read-text">{read.text}</pre>}
        </div>
      )}
    </div>
  );
}
