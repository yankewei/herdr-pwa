import { useEffect } from "react";
import type { Terminal } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import { getMe, wsUrl } from "../api";
import type { PaneInfo } from "../types";
import {
  CLOSE,
  CREDIT,
  DATA,
  FOCUS,
  RESIZE,
  SIZE_CONTROL,
  closeMessage,
  decodeFrame,
  isProcessExit,
  isRecoverableCloseReason,
  u16le,
  u32le,
  type OverlayState,
} from "./protocol";

const decoder = new TextDecoder();

export type ConnState = "connecting" | "connected" | "reconnecting" | "closed";

interface UseTerminalAttachOptions {
  isLive: boolean;
  address: string;
  retryNonce: number;
  hostRef: React.RefObject<HTMLDivElement | null>;
  termRef: React.RefObject<Terminal | null>;
  fitRef: React.RefObject<FitAddon | null>;
  wsRef: React.RefObject<WebSocket | null>;
  readyRef: React.RefObject<boolean>;
  sizeControlRef: React.RefObject<boolean>;
  paneInfoRef: React.RefObject<PaneInfo | undefined>;
  sendFrame: (kind: number, payload: Uint8Array) => void;
  sendResize: () => void;
  autoCloseExitedPane: () => Promise<void>;
  setConnState: (state: ConnState) => void;
  setOverlay: (overlay: OverlayState | null) => void;
}

/**
 * Manages the `/api/attach` WebSocket stream, flow-control CREDIT batching,
 * ResizeObserver fitting, focus reports, and silent background-resume reconnect.
 */
export function useTerminalAttach({
  isLive,
  address,
  retryNonce,
  hostRef,
  termRef,
  fitRef,
  wsRef,
  readyRef,
  sizeControlRef,
  paneInfoRef,
  sendFrame,
  sendResize,
  autoCloseExitedPane,
  setConnState,
  setOverlay,
}: UseTerminalAttachOptions) {
  useEffect(() => {
    if (!isLive) return;
    const term = termRef.current;
    if (!term) return;
    let stopped = false;
    let fatal = false;
    let connectedOnce = false;
    let retry = 0;
    let retryTimer: number | null = null;
    let overlayTimer: number | null = null;
    let hiddenSince: number | null = document.visibilityState === "hidden" ? Date.now() : null;
    let pendingCredit = 0;
    let creditRaf: number | null = null;

    const resetCredit = () => {
      pendingCredit = 0;
      if (creditRaf != null) {
        window.cancelAnimationFrame(creditRaf);
        creditRaf = null;
      }
    };

    const flushCredit = (ws: WebSocket) => {
      if (creditRaf != null) {
        window.cancelAnimationFrame(creditRaf);
        creditRaf = null;
      }
      if (pendingCredit <= 0) return;
      const amount = pendingCredit;
      pendingCredit = 0;
      if (wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
        sendFrame(CREDIT, u32le(amount));
      }
    };

    const queueCredit = (ws: WebSocket, bytes: number) => {
      if (bytes <= 0) return;
      pendingCredit += bytes;
      if (pendingCredit >= 32768) {
        flushCredit(ws);
        return;
      }
      if (creditRaf == null) {
        creditRaf = window.requestAnimationFrame(() => {
          creditRaf = null;
          flushCredit(ws);
        });
      }
    };

    const clearRetryTimer = () => {
      if (retryTimer != null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const clearOverlayTimer = () => {
      if (overlayTimer != null) {
        window.clearTimeout(overlayTimer);
        overlayTimer = null;
      }
    };

    const armOverlayGrace = () => {
      if (stopped || fatal || document.visibilityState !== "visible") return;
      if (overlayTimer != null) return;
      overlayTimer = window.setTimeout(() => {
        overlayTimer = null;
        if (!stopped && !fatal && !readyRef.current && document.visibilityState === "visible") {
          setOverlay({ title: "Reconnecting…", detail: "Waiting for the terminal", retry: true });
        }
      }, 3000);
    };

    const closeSocket = () => {
      resetCredit();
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
      if (stopped || fatal) return;
      clearRetryTimer();
      setConnState("reconnecting");
      if (document.visibilityState !== "visible") {
        clearOverlayTimer();
        setOverlay(null);
        return;
      }
      armOverlayGrace();
      retryTimer = window.setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    const connect = (options?: { clearOverlay?: boolean }) => {
      if (stopped) return;
      clearRetryTimer();
      closeSocket();
      setConnState(connectedOnce ? "reconnecting" : "connecting");
      if (options?.clearOverlay) {
        clearOverlayTimer();
        setOverlay(null);
      }
      if (connectedOnce && document.visibilityState === "visible") {
        armOverlayGrace();
      }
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
        terminal: address,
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
            clearOverlayTimer();
            setConnState("connected");
            setOverlay(null);
            retry = 0;
            sendFrame(FOCUS, new Uint8Array([document.visibilityState === "visible" && document.hasFocus() ? 1 : 0]));
            sendResize();
          } else if (msg.type === "error") {
            fatal = true;
            clearOverlayTimer();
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
        const decoded = decodeFrame(new Uint8Array(ev.data as ArrayBuffer));
        if (!decoded) return;
        const { kind, payload } = decoded;
        switch (kind) {
          case DATA: {
            const length = payload.length;
            term.write(payload, () => {
              if (length > 0 && wsRef.current === ws && ws.readyState === WebSocket.OPEN) {
                queueCredit(ws, length);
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
            if (isRecoverableCloseReason(reason)) {
              closeSocket();
              scheduleReconnect(reason === "size_control_lost" ? 200 : 800);
              return;
            }
            fatal = true;
            clearOverlayTimer();
            setConnState("closed");
            if (isProcessExit(info.reason, info.exit_code, info.signal) && paneInfoRef.current) {
              void autoCloseExitedPane();
              break;
            }
            setOverlay({ title: closeMessage(info), detail: `Terminal ${address}`, retry: false });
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
        if (document.visibilityState !== "visible") {
          scheduleReconnect(0);
          return;
        }
        const attempt = retry++;
        const delay = attempt === 0 ? 150 : Math.min(4000, 400 * 2 ** (attempt - 1));
        if (!opened) {
          void getMe()
            .then((info) => {
              if (stopped) return;
              if (!info) {
                window.dispatchEvent(new Event("herdr-unauthorized"));
              } else {
                scheduleReconnect(delay);
              }
            })
            .catch(() => scheduleReconnect(delay));
          return;
        }
        scheduleReconnect(delay);
      };

      ws.onerror = () => {
        // onclose handles reconnect.
      };
    };

    const reconnectNow = (force = false) => {
      if (stopped || fatal) return;
      const current = wsRef.current;
      if (!force && current && (current.readyState === WebSocket.OPEN || current.readyState === WebSocket.CONNECTING)) {
        return;
      }
      clearRetryTimer();
      retry = 0;
      connect({ clearOverlay: true });
    };

    const onResume = () => {
      const hiddenDuration = hiddenSince != null ? Date.now() - hiddenSince : 0;
      hiddenSince = null;
      reconnectNow(hiddenDuration >= 25_000);
    };

    const onOnline = () => reconnectNow(false);
    const onPageHide = () => {
      hiddenSince = Date.now();
      clearRetryTimer();
      clearOverlayTimer();
    };
    const onPageShow = () => {
      if (document.visibilityState === "visible") onResume();
    };
    const onVisibilityReconnect = () => {
      if (document.visibilityState === "visible") {
        onResume();
      } else {
        hiddenSince = Date.now();
        clearRetryTimer();
        clearOverlayTimer();
      }
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibilityReconnect);
    connect({ clearOverlay: true });
    return () => {
      stopped = true;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibilityReconnect);
      clearRetryTimer();
      clearOverlayTimer();
      closeSocket();
    };
  }, [
    isLive,
    address,
    retryNonce,
    termRef,
    fitRef,
    wsRef,
    readyRef,
    sizeControlRef,
    paneInfoRef,
    sendFrame,
    sendResize,
    autoCloseExitedPane,
    setConnState,
    setOverlay,
  ]);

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
  }, [isLive, address, hostRef, fitRef, sendResize]);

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
  }, [isLive, address, readyRef, sendFrame]);
}
