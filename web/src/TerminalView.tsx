import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import AgentIcon from "./AgentIcon";
import { closePaneApi, describeError, getMe, putTerminalFile, rpc, wsUrl } from "./api";
import {
  clampTerminalFontSize,
  defaultTerminalFontSize,
  getSavedObserveOnlyPref,
  getSavedTerminalFontSize,
  getSavedWakeLockPref,
  haptic,
  isWakeLockSupported,
  MAX_TERM_FONT_SIZE,
  MIN_TERM_FONT_SIZE,
  prefersReducedMotion,
  requestScreenWakeLock,
  saveObserveOnlyPref,
  saveTerminalFontSize,
  saveWakeLockPref,
  type WakeLockSentinelLike,
} from "./native";
import { statusBadge, terminalTitle, type PaneInfo, type TerminalRecord } from "./types";

const DATA = 0;
const CREDIT = 1;
const CLOSE = 2;
const RESIZE = 3;
const FOCUS = 4;
const SIZE_CONTROL = 7;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const LIGHT_THEME = {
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
};

const DARK_THEME = {
  background: "#0b0f14",
  foreground: "#e6edf3",
  cursor: "#2dd4bf",
  cursorAccent: "#0b0f14",
  selectionBackground: "#2dd4bf40",
  black: "#484f58",
  red: "#ff7b72",
  green: "#3fb950",
  yellow: "#d29922",
  blue: "#58a6ff",
  magenta: "#bc8cff",
  cyan: "#39c5cf",
  white: "#b1bac4",
  brightBlack: "#6e7681",
  brightRed: "#ffa198",
  brightGreen: "#56d364",
  brightYellow: "#e3b341",
  brightBlue: "#79c0ff",
  brightMagenta: "#d2a8ff",
  brightCyan: "#56d4dd",
  brightWhite: "#f0f6fc",
};

function colorSchemeQuery(): MediaQueryList | null {
  return typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
}

type OverlayState = { title: string; detail?: string; retry?: boolean };

function u16le(view: Uint8Array, offset: number): number {
  return view[offset] | (view[offset + 1] << 8);
}

function u32le(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function isProcessExit(reason?: string | null, exitCode?: number | null, signal?: number | null): boolean {
  return reason === "exited" || (reason == null && exitCode != null && signal == null);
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

export default function TerminalView({
  terminal,
  paneInfo,
  nextBlocked,
  otherBlockedCount = 0,
  onSwitchTerminal,
  onBack,
  onPaneClosed,
}: {
  terminal: TerminalRecord;
  paneInfo?: PaneInfo;
  nextBlocked?: TerminalRecord;
  otherBlockedCount?: number;
  onSwitchTerminal?: (address: string) => void;
  onBack: () => void;
  onPaneClosed?: () => void;
}) {
  const isLive = terminal.state === "live";
  const badge = statusBadge(terminal);
  const title = terminalTitle(terminal);

  const screenRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const composerInputRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const readViewRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const readyRef = useRef(false);
  const sizeControlRef = useRef(true);
  const keyboardOpenRef = useRef(false);
  const lastBlurAtRef = useRef(0);
  const bottomSwipeRef = useRef<{ x: number; y: number } | null>(null);
  const mountedRef = useRef(true);
  const wasLiveRef = useRef(isLive);
  if (isLive) wasLiveRef.current = true;
  const paneInfoRef = useRef<PaneInfo | undefined>(paneInfo);
  if (paneInfo) paneInfoRef.current = paneInfo;
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onPaneClosedRef = useRef(onPaneClosed);
  onPaneClosedRef.current = onPaneClosed;
  const autoClosingRef = useRef(false);

  const [connState, setConnState] = useState<"connecting" | "connected" | "reconnecting" | "closed">("connecting");
  const [overlay, setOverlay] = useState<OverlayState | null>(null);
  const [composer, setComposer] = useState("");
  const [sending, setSending] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [observeOnly, setObserveOnly] = useState<boolean>(getSavedObserveOnlyPref);
  const observeOnlyRef = useRef(observeOnly);
  observeOnlyRef.current = observeOnly;
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResult, setSearchResult] = useState<{ index: number; count: number }>({ index: -1, count: 0 });
  const [readMatchIdx, setReadMatchIdx] = useState(0);
  const [flash, setFlash] = useState<{ tone: "info" | "error"; text: string } | null>(null);
  const [read, setRead] = useState<{ text: string; loading: boolean; error?: string } | null>(null);
  const [retryNonce, setRetryNonce] = useState(0);
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  const [viewportOffsetTop, setViewportOffsetTop] = useState(0);
  const [viewportKeyboardOpen, setViewportKeyboardOpen] = useState(false);
  const [focusedInput, setFocusedInput] = useState<"composer" | "terminal" | null>(null);
  const [confirmKill, setConfirmKill] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [closingPane, setClosingPane] = useState(false);
  const [autoClosing, setAutoClosing] = useState(false);
  const [fontSize, setFontSize] = useState<number>(getSavedTerminalFontSize);
  const [scrolledUp, setScrolledUp] = useState(false);
  const fontSizeRef = useRef(fontSize);
  fontSizeRef.current = fontSize;
  const wakeLockSupported = isWakeLockSupported();
  const [keepAwake, setKeepAwake] = useState<boolean>(getSavedWakeLockPref);
  const [wakeLockActive, setWakeLockActive] = useState(false);

  const updateFontSize = useCallback((next: number) => {
    const clamped = clampTerminalFontSize(next);
    setFontSize((prev) => {
      if (prev === clamped) return prev;
      saveTerminalFontSize(clamped);
      return clamped;
    });
  }, []);

  const keyboardOpen = focusedInput !== null || viewportKeyboardOpen;
  keyboardOpenRef.current = keyboardOpen;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const el = composerInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    const maxHeight = 132;
    const nextHeight = Math.min(el.scrollHeight, maxHeight);
    el.style.height = `${nextHeight}px`;
    el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
  }, [composer]);

  const dismissKeyboard = useCallback(() => {
    lastBlurAtRef.current = performance.now();
    termRef.current?.blur();
    composerInputRef.current?.blur();
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body) {
      active.blur();
    }
    setFocusedInput(null);
  }, []);

  const autoCloseExitedPane = useCallback(async () => {
    const info = paneInfoRef.current;
    if (!info || autoClosingRef.current) return;
    autoClosingRef.current = true;
    setAutoClosing(true);
    setConfirmKill(false);
    setMenuOpen(false);
    dismissKeyboard();
    try {
      await closePaneApi({
        pane: info.paneId,
        space: info.spaceId,
        allow_close_space: true,
      }).catch(() => {});
      await rpc("terminal.rm", { terminal: terminal.address }).catch(() => {});
    } finally {
      onPaneClosedRef.current?.();
      if (mountedRef.current) {
        onBackRef.current();
      }
    }
  }, [terminal.address, dismissKeyboard]);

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
      allowProposedApi: true,
      allowTransparency: false,
      customGlyphs: true,
      rescaleOverlappingGlyphs: true,
      cursorBlink: false,
      convertEol: false,
      scrollback: 2000,
      minimumContrastRatio: 4.5,
      fontSize: fontSizeRef.current,
      lineHeight: 1.12,
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Monaco, Consolas, "Liberation Mono", monospace',
      theme: colorSchemeQuery()?.matches ? DARK_THEME : LIGHT_THEME,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    const unicode11 = new Unicode11Addon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.loadAddon(unicode11);
    term.unicode.activeVersion = "11";
    term.loadAddon(new WebLinksAddon());
    term.open(host);
    const onSearchResults = search.onDidChangeResults((e) => {
      setSearchResult({ index: e.resultIndex, count: e.resultCount });
    });

    // Enable hardware-accelerated WebGL rendering when available, with automatic
    // fallback to DOM on context loss (e.g. iOS background eviction) and clean
    // re-attachment once the page is visible again.
    let disposed = false;
    let webglRecoveries = 0;
    let webglNeedsRestore = false;

    const detachWebgl = () => {
      const current = webglRef.current;
      webglRef.current = null;
      if (current) {
        try {
          current.dispose();
        } catch {
          // ignore
        }
      }
    };

    const attachWebgl = () => {
      if (disposed || webglRef.current) return;
      try {
        const addon = new WebglAddon();
        addon.onContextLoss(() => {
          detachWebgl();
          if (disposed) return;
          webglNeedsRestore = true;
          if (document.visibilityState === "visible" && webglRecoveries < 3) {
            webglRecoveries += 1;
            window.requestAnimationFrame(() => {
              if (!disposed && webglNeedsRestore && document.visibilityState === "visible") {
                webglNeedsRestore = false;
                attachWebgl();
              }
            });
          }
        });
        term.loadAddon(addon);
        webglRef.current = addon;
      } catch {
        // WebGL2 unavailable or blocked; xterm remains on its DOM renderer.
        webglRef.current = null;
      }
    };

    attachWebgl();

    const onWebglVisibility = () => {
      if (document.visibilityState === "visible" && webglNeedsRestore && webglRecoveries < 3) {
        webglNeedsRestore = false;
        webglRecoveries += 1;
        attachWebgl();
      }
    };
    document.addEventListener("visibilitychange", onWebglVisibility);

    try {
      fit.fit();
    } catch {
      // The layout may not have settled yet; ResizeObserver fits again.
    }

    const syncScrollState = () => {
      const buf = term.buffer.active;
      const up = buf.type === "normal" && buf.baseY - buf.viewportY >= 2;
      setScrolledUp((prev) => (prev === up ? prev : up));
    };

    const onData = term.onData((data) => {
      if (readyRef.current && !observeOnlyRef.current) sendBytes(data);
    });
    const onResize = term.onResize(() => {
      // Resize is sent explicitly by our ResizeObserver, not by SIZE_CONTROL updates.
      syncScrollState();
    });
    const onScroll = term.onScroll(syncScrollState);
    const onWriteParsed = term.onWriteParsed(syncScrollState);
    const onBufferChange = term.buffer.onBufferChange(syncScrollState);
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    // Touch scrolling & pinch-to-zoom for mobile: xterm v6's custom viewport
    // does not reliably handle vertical touch drag on iOS/Android, and
    // full-screen TUIs (opencode, claude, vim, less) need mouse wheel or arrow
    // events instead of scrollback scrolling.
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
    let lastTouchTime = -Infinity;
    let touchMoved = false;
    let touchStartedWithKeyboard = false;
    let pinchStartDist: number | null = null;
    let pinchStartSize = fontSizeRef.current;
    let pinchLastSize = fontSizeRef.current;

    const stopMomentum = () => {
      if (momentumRaf != null) {
        window.cancelAnimationFrame(momentumRaf);
        momentumRaf = null;
      }
    };

    const lineHeightPx = () => {
      const screen = host.querySelector(".xterm-screen");
      if (screen && term.rows > 0) {
        const h = screen.getBoundingClientRect().height;
        if (h > 0) return Math.max(10, h / term.rows);
      }
      const fs = term.options.fontSize ?? 13;
      const lh = term.options.lineHeight ?? 1.12;
      return Math.max(12, fs * lh);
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

    const touchDistance = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

    const onTouchStart = (e: TouchEvent) => {
      stopMomentum();
      lastTouchTime = performance.now();
      touchMoved = false;
      touchStartedWithKeyboard = keyboardOpenRef.current;
      if (e.touches.length === 2) {
        touchId = null;
        axis = "none";
        touchMoved = true;
        pinchStartDist = Math.max(10, touchDistance(e.touches[0], e.touches[1]));
        pinchStartSize = fontSizeRef.current;
        pinchLastSize = fontSizeRef.current;
        return;
      }
      pinchStartDist = null;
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
      if (pinchStartDist != null && e.touches.length === 2) {
        e.preventDefault();
        const dist = touchDistance(e.touches[0], e.touches[1]);
        const nextSize = clampTerminalFontSize(pinchStartSize * (dist / pinchStartDist));
        if (nextSize !== pinchLastSize) {
          pinchLastSize = nextSize;
          haptic(4);
          updateFontSize(nextSize);
        }
        return;
      }
      if (touchId == null || e.touches.length !== 1) return;
      const t = Array.from(e.touches).find((item) => item.identifier === touchId);
      if (!t) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (axis === "none") {
        if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
        touchMoved = true;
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

    const finishTouch = (cancelled: boolean) => {
      lastTouchTime = performance.now();
      pinchStartDist = null;
      const wasTap = !cancelled && !touchMoved && touchId != null;
      const wasVertical = axis === "y";
      touchId = null;
      axis = "none";
      if (wasTap && (touchStartedWithKeyboard || keyboardOpenRef.current)) {
        dismissKeyboard();
        return;
      }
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

    const onTouchEnd = () => finishTouch(false);
    const onTouchCancel = () => finishTouch(true);

    // On mobile, a touch tap synthesizes a mousedown that xterm uses to focus
    // its hidden textarea. Suppressing focus on touch-synthesized mousedown
    // keeps the virtual keyboard from popping up or staying trapped open when
    // tapping the terminal, while desktop mouse clicks and link taps still work.
    const onMouseDownCapture = () => {
      if ((observeOnlyRef.current || performance.now() - lastTouchTime < 800) && term.textarea && !term.textarea.disabled) {
        const ta = term.textarea;
        ta.disabled = true;
        queueMicrotask(() => {
          ta.disabled = false;
        });
      }
    };

    host.addEventListener("touchstart", onTouchStart, { passive: true });
    host.addEventListener("touchmove", onTouchMove, { passive: false });
    host.addEventListener("touchend", onTouchEnd, { passive: true });
    host.addEventListener("touchcancel", onTouchCancel, { passive: true });
    host.addEventListener("mousedown", onMouseDownCapture, { capture: true });

    return () => {
      disposed = true;
      stopMomentum();
      document.removeEventListener("visibilitychange", onWebglVisibility);
      host.removeEventListener("touchstart", onTouchStart);
      host.removeEventListener("touchmove", onTouchMove);
      host.removeEventListener("touchend", onTouchEnd);
      host.removeEventListener("touchcancel", onTouchCancel);
      host.removeEventListener("mousedown", onMouseDownCapture, { capture: true });
      onData.dispose();
      onResize.dispose();
      onScroll.dispose();
      onWriteParsed.dispose();
      onBufferChange.dispose();
      onSearchResults.dispose();
      detachWebgl();
      readyRef.current = false;
      termRef.current = null;
      fitRef.current = null;
      searchRef.current = null;
      setScrolledUp(false);
      term.dispose();
    };
  }, [isLive, terminal.address, sendBytes, dismissKeyboard, updateFontSize]);

  // Apply live font-size changes cleanly without recreating the terminal or stream.
  useEffect(() => {
    const term = termRef.current;
    if (!term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    webglRef.current?.clearTextureAtlas();
    try {
      fitRef.current?.fit();
    } catch {
      return;
    }
    sendResize();
  }, [fontSize, sendResize]);

  // Follow system light/dark appearance while a terminal is open.
  useEffect(() => {
    const mq = colorSchemeQuery();
    const apply = () => {
      const term = termRef.current;
      if (term) {
        term.options.theme = mq?.matches ? DARK_THEME : LIGHT_THEME;
        webglRef.current?.clearTextureAtlas();
      }
    };
    apply();
    mq?.addEventListener("change", apply);
    return () => mq?.removeEventListener("change", apply);
  }, []);

  // Edge-swipe from the left to go back, matching iOS navigation.
  useEffect(() => {
    const screen = screenRef.current;
    if (!screen) return;
    let tracking = false;
    let active = false;
    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastT = 0;
    let vx = 0;

    const resetSnapBack = () => {
      screen.style.transition = prefersReducedMotion()
        ? "none"
        : "transform 260ms cubic-bezier(0.32, 0.72, 0, 1)";
      screen.style.transform = "";
      window.setTimeout(() => {
        screen.style.transition = "";
      }, 280);
    };

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || overlay || confirmKill || menuOpen) return;
      const t = e.touches[0];
      const rect = screen.getBoundingClientRect();
      if (t.clientX - rect.left > 26) return;
      if ((e.target as HTMLElement).closest("input, textarea, button")) return;
      tracking = true;
      active = false;
      touchId = t.identifier;
      startX = t.clientX;
      startY = t.clientY;
      lastX = t.clientX;
      lastT = performance.now();
      vx = 0;
    };

    const onMove = (e: TouchEvent) => {
      if (!tracking || touchId == null) return;
      const t = Array.from(e.touches).find((item) => item.identifier === touchId);
      if (!t) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!active) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (dx > Math.abs(dy) * 1.2 && dx > 0) {
          active = true;
          screen.style.transition = "none";
        } else {
          tracking = false;
          return;
        }
      }
      if (e.cancelable) e.preventDefault();
      const now = performance.now();
      const dt = Math.max(1, now - lastT);
      vx = vx * 0.4 + ((t.clientX - lastX) / dt) * 0.6;
      lastX = t.clientX;
      lastT = now;
      const width = screen.getBoundingClientRect().width || window.innerWidth;
      const x = Math.max(0, Math.min(dx, width * 0.65));
      screen.style.transform = `translate3d(${x}px, 0, 0)`;
    };

    const finish = (e: TouchEvent) => {
      if (!tracking) return;
      const wasActive = active;
      tracking = false;
      active = false;
      touchId = null;
      if (!wasActive) return;
      const t = e.changedTouches[0];
      const dx = t ? t.clientX - startX : 0;
      const width = screen.getBoundingClientRect().width || window.innerWidth;
      const shouldClose = dx > Math.min(96, width * 0.28) || (vx > 0.45 && dx > 24);
      if (shouldClose) {
        haptic(6);
        onBack();
      } else {
        resetSnapBack();
      }
    };

    screen.addEventListener("touchstart", onStart, { passive: true });
    screen.addEventListener("touchmove", onMove, { passive: false });
    screen.addEventListener("touchend", finish, { passive: true });
    screen.addEventListener("touchcancel", finish, { passive: true });
    return () => {
      screen.removeEventListener("touchstart", onStart);
      screen.removeEventListener("touchmove", onMove);
      screen.removeEventListener("touchend", finish);
      screen.removeEventListener("touchcancel", finish);
    };
  }, [onBack, overlay, confirmKill, menuOpen]);

  useEffect(() => {
    if (!confirmKill && !menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setConfirmKill(false);
        setMenuOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmKill, menuOpen]);

  // Keep the terminal screen fitted to the visual viewport so the iOS soft
  // keyboard never covers the keybar or composer, and restore cleanly on hide.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      setViewportHeight(Math.round(vv.height));
      setViewportOffsetTop(Math.max(0, Math.round(vv.offsetTop)));
      setViewportKeyboardOpen(window.innerHeight - vv.height > 120);
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  // Track which input (composer or xterm) is focused so the keyboard toggle
  // and compact keyboard layout stay in sync across iOS and Android.
  useEffect(() => {
    const screen = screenRef.current;
    if (!screen) return;
    const syncFocus = () => {
      const active = document.activeElement;
      if (active && composerInputRef.current && active === composerInputRef.current) {
        setFocusedInput("composer");
      } else if (active && termRef.current?.textarea && active === termRef.current.textarea) {
        setFocusedInput("terminal");
      } else if (
        active instanceof HTMLElement &&
        screen.contains(active) &&
        (active.tagName === "INPUT" || active.tagName === "TEXTAREA")
      ) {
        setFocusedInput("composer");
      } else {
        setFocusedInput(null);
      }
    };
    let blurSyncTimer: number | null = null;
    const onFocusIn = () => {
      if (blurSyncTimer != null) {
        window.clearTimeout(blurSyncTimer);
        blurSyncTimer = null;
      }
      syncFocus();
    };
    const onFocusOut = () => {
      lastBlurAtRef.current = performance.now();
      window.setTimeout(syncFocus, 0);
      if (blurSyncTimer != null) window.clearTimeout(blurSyncTimer);
      blurSyncTimer = window.setTimeout(() => {
        blurSyncTimer = null;
        const vv = window.visualViewport;
        if (vv) {
          setViewportHeight(Math.round(vv.height));
          setViewportOffsetTop(Math.max(0, Math.round(vv.offsetTop)));
          setViewportKeyboardOpen(window.innerHeight - vv.height > 120);
        }
        if (window.scrollY !== 0) window.scrollTo(0, 0);
      }, 260);
    };
    syncFocus();
    screen.addEventListener("focusin", onFocusIn);
    screen.addEventListener("focusout", onFocusOut);
    return () => {
      screen.removeEventListener("focusin", onFocusIn);
      screen.removeEventListener("focusout", onFocusOut);
      if (blurSyncTimer != null) window.clearTimeout(blurSyncTimer);
    };
  }, []);

  // Keep the screen awake while viewing a live terminal, re-acquiring after backgrounding.
  useEffect(() => {
    if (!isLive || !wakeLockSupported || !keepAwake) {
      setWakeLockActive(false);
      return;
    }
    let disposed = false;
    let sentinel: WakeLockSentinelLike | null = null;

    const onRelease = () => {
      sentinel = null;
      if (!disposed) setWakeLockActive(false);
    };

    const acquire = async () => {
      if (disposed || document.visibilityState !== "visible") return;
      if (sentinel && !sentinel.released) return;
      const next = await requestScreenWakeLock();
      if (!next) {
        if (!disposed) setWakeLockActive(false);
        return;
      }
      if (disposed) {
        void next.release().catch(() => {});
        return;
      }
      sentinel = next;
      sentinel.addEventListener("release", onRelease, { once: true });
      setWakeLockActive(true);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void acquire();
      }
    };

    void acquire();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      const current = sentinel;
      sentinel = null;
      setWakeLockActive(false);
      if (current && !current.released) {
        current.removeEventListener("release", onRelease);
        void current.release().catch(() => {});
      }
    };
  }, [isLive, wakeLockSupported, keepAwake]);

  // Attach stream with silent background-resume reconnect for live terminals.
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

    // Only surface the blocking overlay if silent reconnection keeps failing
    // for several seconds while the screen is actually visible.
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
      // While the PWA is backgrounded, don't burn retries or pop an overlay;
      // visibilitychange/pageshow will reconnect immediately on resume.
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
        const view = new Uint8Array(ev.data as ArrayBuffer);
        if (view.length === 0) return;
        const kind = view[0];
        const payload = view.subarray(1);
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
            const recoverable =
              reason === "lost" ||
              reason === "signaled" ||
              reason === "holder_lost" ||
              reason === "size_control_lost";
            if (recoverable) {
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
      // After a long background suspend (>= 25s), iOS can leave a dead TCP
      // WebSocket reporting OPEN until a later timeout; refresh silently now.
      const staleAfterSuspend = hiddenDuration >= 25_000;
      reconnectNow(staleAfterSuspend);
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
  }, [isLive, terminal.address, retryNonce, sendFrame, sendResize, autoCloseExitedPane]);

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

  // When a live pane exits (e.g. user ran `exit` or Ctrl+D), close the pane
  // in Herdr and return to the home screen instead of lingering on read-view.
  useEffect(() => {
    if (!wasLiveRef.current || isLive || autoClosingRef.current) return;
    if (!paneInfoRef.current) return;
    if (isProcessExit(terminal.reason, terminal.exit_code, terminal.signal)) {
      void autoCloseExitedPane();
    }
  }, [isLive, terminal.reason, terminal.exit_code, terminal.signal, autoCloseExitedPane]);

  // Finished terminals show their saved screen as text.
  useEffect(() => {
    if (isLive || autoClosing || autoClosingRef.current) {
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
  }, [isLive, autoClosing, terminal.address, terminal.finished_ms]);

  const interrupt = async () => {
    haptic(8);
    setFlash(null);
    try {
      const result = await rpc<{ outcome: string; key: string }>("terminal.interrupt", { terminal: terminal.address });
      setFlash({ tone: "info", text: `Interrupt: ${result.outcome} (${result.key})` });
    } catch (err) {
      setFlash({ tone: "error", text: describeError(err) });
    }
  };

  const kill = async () => {
    haptic([12, 40, 18]);
    setFlash(null);
    try {
      await rpc("terminal.kill", { terminal: terminal.address });
    } catch (err) {
      setFlash({ tone: "error", text: describeError(err) });
    }
  };

  const closePane = async () => {
    if (!paneInfo || closingPane) return;
    haptic([12, 40, 18]);
    dismissKeyboard();
    setClosingPane(true);
    setFlash(null);
    try {
      await closePaneApi({
        pane: paneInfo.paneId,
        space: paneInfo.spaceId,
        allow_close_space: true,
      });
      onPaneClosed?.();
      if (mountedRef.current) onBack();
    } catch (err) {
      setFlash({ tone: "error", text: describeError(err) });
    } finally {
      setClosingPane(false);
    }
  };

  const toggleObserveOnly = useCallback(
    (next: boolean) => {
      haptic(6);
      setObserveOnly(next);
      saveObserveOnlyPref(next);
      if (next) dismissKeyboard();
      window.requestAnimationFrame(() => {
        try {
          fitRef.current?.fit();
        } catch {
          // ignore
        }
        sendResize();
      });
    },
    [dismissKeyboard, sendResize],
  );

  const searchDecorations = useMemo(
    () => ({
      matchBackground: "#f59e0b55",
      matchOverviewRuler: "#f59e0b",
      activeMatchBackground: "#d97706cc",
      activeMatchBorder: "#b45309",
      activeMatchColorOverviewRuler: "#d97706",
    }),
    [],
  );

  const readMatches = useMemo(() => {
    if (isLive || !searchOpen || !searchQuery || !read?.text) return [] as { start: number; end: number }[];
    const q = searchQuery.toLowerCase();
    const hay = read.text.toLowerCase();
    const out: { start: number; end: number }[] = [];
    let pos = 0;
    while (out.length < 500) {
      const idx = hay.indexOf(q, pos);
      if (idx === -1) break;
      out.push({ start: idx, end: idx + q.length });
      pos = idx + Math.max(1, q.length);
    }
    return out;
  }, [isLive, searchOpen, searchQuery, read?.text]);

  const openSearch = useCallback(() => {
    haptic(5);
    setMenuOpen(false);
    setSearchOpen(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 40);
  }, []);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setSearchResult({ index: -1, count: 0 });
    setReadMatchIdx(0);
    searchRef.current?.clearDecorations();
    searchInputRef.current?.blur();
  }, []);

  const stepSearch = useCallback(
    (direction: "next" | "prev") => {
      if (!searchQuery) return;
      haptic(4);
      if (isLive) {
        const opts = { caseSensitive: false, incremental: false, decorations: searchDecorations };
        if (direction === "next") searchRef.current?.findNext(searchQuery, opts);
        else searchRef.current?.findPrevious(searchQuery, opts);
      } else if (readMatches.length > 0) {
        setReadMatchIdx((prev) =>
          direction === "next"
            ? (prev + 1) % readMatches.length
            : (prev - 1 + readMatches.length) % readMatches.length,
        );
      }
    },
    [isLive, searchQuery, searchDecorations, readMatches.length],
  );

  useEffect(() => {
    if (!searchOpen) return;
    if (isLive) {
      if (!searchQuery) {
        searchRef.current?.clearDecorations();
        setSearchResult({ index: -1, count: 0 });
        return;
      }
      searchRef.current?.findPrevious(searchQuery, {
        caseSensitive: false,
        incremental: true,
        decorations: searchDecorations,
      });
    } else {
      setReadMatchIdx(0);
    }
  }, [isLive, searchOpen, searchQuery, searchDecorations]);

  useEffect(() => {
    if (isLive || !searchOpen || readMatches.length === 0) return;
    const activeEl = readViewRef.current?.querySelector<HTMLElement>("mark.read-match.active");
    activeEl?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [isLive, searchOpen, readMatchIdx, readMatches.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openSearch();
      } else if (e.key === "Escape" && searchOpen) {
        e.preventDefault();
        closeSearch();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openSearch, closeSearch, searchOpen]);

  const uploadFile = useCallback(
    async (file: File) => {
      if (!isLive || uploading) return;
      haptic(6);
      setUploading(true);
      setFlash(null);
      try {
        const res = await putTerminalFile(terminal.address, file);
        setComposer((prev) => {
          const prefix = prev && !/\s$/.test(prev) ? `${prev} ` : prev;
          return `${prefix}${res.path} `;
        });
        setFlash({ tone: "info", text: `Attached ${file.name || "file"} · tap Send to share with agent` });
        window.setTimeout(() => composerInputRef.current?.focus(), 40);
      } catch (err) {
        setFlash({ tone: "error", text: describeError(err) });
      } finally {
        setUploading(false);
      }
    },
    [isLive, uploading, terminal.address],
  );

  const handleFileChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void uploadFile(file);
  };

  const handleComposerPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const file = event.clipboardData?.files?.[0];
    if (file && file.type.startsWith("image/")) {
      event.preventDefault();
      void uploadFile(file);
    }
  };

  const sendText = async (event: React.FormEvent) => {
    event.preventDefault();
    const text = composer;
    if (!text.trim() || sending || observeOnly) return;
    haptic(6);
    dismissKeyboard();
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

  const toggleKeyboard = () => {
    if (observeOnly) return;
    haptic(5);
    if (keyboardOpen) {
      dismissKeyboard();
      return;
    }
    if (performance.now() - lastBlurAtRef.current < 250) return;
    const term = termRef.current;
    if (term) {
      if (term.textarea) term.textarea.disabled = false;
      term.focus();
    }
  };

  const onBottomTouchStart = (e: React.TouchEvent) => {
    if (!keyboardOpen || e.touches.length !== 1) {
      bottomSwipeRef.current = null;
      return;
    }
    bottomSwipeRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };

  const onBottomTouchMove = (e: React.TouchEvent) => {
    const start = bottomSwipeRef.current;
    if (!start || e.touches.length !== 1) return;
    const dx = e.touches[0].clientX - start.x;
    const dy = e.touches[0].clientY - start.y;
    if (dy > 26 && dy > Math.abs(dx) * 1.4) {
      bottomSwipeRef.current = null;
      haptic(5);
      dismissKeyboard();
    }
  };

  const onBottomTouchEnd = () => {
    bottomSwipeRef.current = null;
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

  const isReconnecting = isLive && (connState === "connecting" || connState === "reconnecting");
  const subtitleTone = isReconnecting ? "tone-sync" : `tone-${badge.tone}`;

  return (
    <div
      className={`terminal-screen ${keyboardOpen ? "keyboard-open" : ""}`}
      ref={screenRef}
      style={
        viewportHeight
          ? {
              height: `${viewportHeight}px`,
              top: viewportOffsetTop > 0 ? `${viewportOffsetTop}px` : undefined,
            }
          : undefined
      }
    >
      <header
        className="term-header"
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          if (menuOpen) setMenuOpen(false);
          if (keyboardOpen) dismissKeyboard();
        }}
      >
        <button type="button" className="back-button" onClick={onBack} aria-label="Back to terminals">
          <svg
            viewBox="0 0 24 24"
            width="23"
            height="23"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>

        <div className="term-identity">
          <AgentIcon terminal={terminal} size="sm" />
          <div className="term-title">
            <div className="term-name">{title}</div>
            <div className={`term-subtitle ${subtitleTone}`}>
              {isReconnecting ? (
                <span className="term-spinner" aria-hidden="true" />
              ) : (
                <span className={`term-status-dot ${badge.tone}`} aria-hidden="true" />
              )}
              <span className="term-status-text">
                {isReconnecting
                  ? connState === "connecting"
                    ? "Connecting…"
                    : "Reconnecting…"
                  : badge.word}
              </span>
              <span className="term-sep" aria-hidden="true">
                ·
              </span>
              <span className="term-addr">{terminal.address}</span>
            </div>
          </div>
        </div>

        <div className="term-header-actions">
          {nextBlocked && otherBlockedCount > 0 && onSwitchTerminal && (
            <button
              type="button"
              className="term-next-blocked"
              title={`Next waiting agent: ${terminalTitle(nextBlocked)} (${nextBlocked.address})`}
              aria-label={`Switch to next waiting agent (${otherBlockedCount} waiting)`}
              onClick={() => {
                dismissKeyboard();
                onSwitchTerminal(nextBlocked.address);
              }}
            >
              <span className="term-status-dot blocked" aria-hidden="true" />
              <span>Next{otherBlockedCount > 1 ? ` · ${otherBlockedCount}` : ""}</span>
            </button>
          )}
          {isLive ? (
            <div className="term-menu-anchor">
              <button
                type="button"
                className={`term-more-btn ${menuOpen ? "open" : ""}`}
                aria-label="Terminal actions"
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                onClick={() => {
                  haptic(5);
                  dismissKeyboard();
                  setMenuOpen((v) => !v);
                }}
              >
                <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
                  <circle cx="5.5" cy="12" r="1.75" />
                  <circle cx="12" cy="12" r="1.75" />
                  <circle cx="18.5" cy="12" r="1.75" />
                </svg>
              </button>

              {menuOpen && (
                <div className="term-menu" role="menu" aria-label="Terminal actions">
                  <div className="term-menu-stepper" role="group" aria-label="Text size">
                    <button
                      type="button"
                      className="term-step-btn"
                      disabled={fontSize <= MIN_TERM_FONT_SIZE}
                      aria-label="Decrease text size"
                      onClick={() => {
                        haptic(4);
                        updateFontSize(fontSize - 1);
                      }}
                    >
                      A−
                    </button>
                    <button
                      type="button"
                      className="term-step-value"
                      title="Reset text size"
                      aria-label={`Text size ${fontSize}px, tap to reset`}
                      onClick={() => {
                        haptic(4);
                        updateFontSize(defaultTerminalFontSize());
                      }}
                    >
                      {fontSize}px
                    </button>
                    <button
                      type="button"
                      className="term-step-btn"
                      disabled={fontSize >= MAX_TERM_FONT_SIZE}
                      aria-label="Increase text size"
                      onClick={() => {
                        haptic(4);
                        updateFontSize(fontSize + 1);
                      }}
                    >
                      A+
                    </button>
                  </div>
                  <div className="term-menu-divider" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="term-menu-item"
                    onClick={openSearch}
                  >
                    <span>Find in terminal</span>
                    <svg
                      viewBox="0 0 24 24"
                      width="17"
                      height="17"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <circle cx="11" cy="11" r="7" />
                      <path d="M20 20l-3.6-3.6" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={observeOnly}
                    className={`term-menu-item ${observeOnly ? "active" : ""}`}
                    onClick={() => {
                      setMenuOpen(false);
                      toggleObserveOnly(!observeOnly);
                    }}
                  >
                    <span>{observeOnly ? "Observe only (on)" : "Observe only"}</span>
                    <svg
                      viewBox="0 0 24 24"
                      width="17"
                      height="17"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z" />
                      <circle cx="12" cy="12" r="2.8" />
                    </svg>
                  </button>
                  <div className="term-menu-divider" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="term-menu-item"
                    onClick={() => {
                      setMenuOpen(false);
                      void interrupt();
                    }}
                  >
                    <span>Stop</span>
                    <svg
                      viewBox="0 0 24 24"
                      width="17"
                      height="17"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <circle cx="12" cy="12" r="9" />
                      <rect x="9" y="9" width="6" height="6" rx="1.2" fill="currentColor" stroke="none" />
                    </svg>
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    className="term-menu-item"
                    onClick={() => {
                      haptic(5);
                      setMenuOpen(false);
                      setOverlay(null);
                      setRetryNonce((n) => n + 1);
                    }}
                  >
                    <span>Reconnect</span>
                    <svg
                      viewBox="0 0 24 24"
                      width="17"
                      height="17"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                      <path d="M21 3v6h-6" />
                    </svg>
                  </button>
                  <div className="term-menu-divider" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    className="term-menu-item destructive"
                    disabled={closingPane}
                    onClick={() => {
                      haptic(6);
                      setMenuOpen(false);
                      dismissKeyboard();
                      setConfirmKill(true);
                    }}
                  >
                    <span>{paneInfo ? "Close Pane" : "Kill Terminal"}</span>
                    <svg
                      viewBox="0 0 24 24"
                      width="17"
                      height="17"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      aria-hidden="true"
                    >
                      <circle cx="12" cy="12" r="9" />
                      <path d="M9.5 9.5l5 5M14.5 9.5l-5 5" />
                    </svg>
                  </button>
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              className={`term-more-btn ${searchOpen ? "open" : ""}`}
              aria-label="Find in output"
              title="Find in output"
              onClick={() => (searchOpen ? closeSearch() : openSearch())}
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="M20 20l-3.6-3.6" />
              </svg>
            </button>
          )}
        </div>
      </header>

      {searchOpen && (
        <div className="term-search-bar" role="search">
          <div className="term-search-input-wrap">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-3.6-3.6" />
            </svg>
            <input
              ref={searchInputRef}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepSearch(e.shiftKey ? "prev" : "next");
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  closeSearch();
                }
              }}
              placeholder="Find in terminal…"
              aria-label="Find in terminal"
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              enterKeyHint="search"
            />
            {searchQuery && (
              <span className="term-search-count">
                {isLive
                  ? searchResult.count > 0
                    ? `${searchResult.index + 1}/${searchResult.count}`
                    : "0"
                  : readMatches.length > 0
                    ? `${readMatchIdx + 1}/${readMatches.length}`
                    : "0"}
              </span>
            )}
          </div>
          <button
            type="button"
            className="term-search-nav"
            disabled={!searchQuery || (isLive ? searchResult.count === 0 : readMatches.length === 0)}
            aria-label="Previous match"
            onClick={() => stepSearch("prev")}
          >
            ↑
          </button>
          <button
            type="button"
            className="term-search-nav"
            disabled={!searchQuery || (isLive ? searchResult.count === 0 : readMatches.length === 0)}
            aria-label="Next match"
            onClick={() => stepSearch("next")}
          >
            ↓
          </button>
          <button type="button" className="term-search-done" onClick={closeSearch}>
            Done
          </button>
        </div>
      )}

      {menuOpen && <div className="term-menu-backdrop" aria-hidden="true" onClick={() => setMenuOpen(false)} />}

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
            {scrolledUp && !overlay && (
              <button
                type="button"
                className="scroll-bottom-btn"
                aria-label="Scroll to bottom"
                title="Scroll to bottom"
                onPointerDown={(e) => e.preventDefault()}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => {
                  haptic(5);
                  termRef.current?.scrollToBottom();
                  setScrolledUp(false);
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.3"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M12 5v14M6 13l6 6 6-6" />
                </svg>
              </button>
            )}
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

          {observeOnly ? (
            <div className="observe-bar" role="status">
              <span className="observe-label">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z" />
                  <circle cx="12" cy="12" r="2.8" />
                </svg>
                <span>Observe only · input locked</span>
              </span>
              <button type="button" className="observe-unlock" onClick={() => toggleObserveOnly(false)}>
                Unlock
              </button>
            </div>
          ) : (
            <>
              <div
                className="keybar-bar"
                onTouchStart={onBottomTouchStart}
                onTouchMove={onBottomTouchMove}
                onTouchEnd={onBottomTouchEnd}
                onTouchCancel={onBottomTouchEnd}
              >
                <div className="keybar" aria-label="Terminal keys">
                  {specialKeys.map((key) => (
                    <button
                      key={key.label}
                      type="button"
                      className="key-button"
                      onPointerDown={(e) => e.preventDefault()}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        haptic(5);
                        sendBytes(key.bytes);
                      }}
                    >
                      {key.label}
                    </button>
                  ))}
                  {wakeLockSupported && (
                    <button
                      type="button"
                      className={`key-button key-toggle ${keepAwake && wakeLockActive ? "active" : ""}`}
                      aria-pressed={keepAwake}
                      aria-label={keepAwake ? "Keep screen awake: on" : "Keep screen awake: off"}
                      title={keepAwake ? "Keeping screen awake (tap to allow sleep)" : "Keep screen awake while viewing terminal"}
                      onPointerDown={(e) => e.preventDefault()}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        haptic(6);
                        const next = !keepAwake;
                        setKeepAwake(next);
                        saveWakeLockPref(next);
                      }}
                    >
                      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <circle cx="12" cy="12" r="4" />
                        <path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
                      </svg>
                      <span>Awake</span>
                    </button>
                  )}
                </div>
                <div className="keybar-pinned">
                  <button
                    type="button"
                    className={`key-button key-kbd ${keyboardOpen ? "active" : ""}`}
                    aria-label={keyboardOpen ? "Hide keyboard" : "Open terminal keyboard"}
                    title={keyboardOpen ? "Hide keyboard" : "Type directly into terminal"}
                    onPointerDown={keyboardOpen ? (e) => e.preventDefault() : undefined}
                    onMouseDown={keyboardOpen ? (e) => e.preventDefault() : undefined}
                    onClick={toggleKeyboard}
                  >
                    {keyboardOpen ? (
                      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="2.5" y="4" width="19" height="11" rx="2" />
                        <path d="M6 8h.01M9.5 8h.01M13 8h.01M16.5 8h.01M7.5 11.5h9" />
                        <path d="M9 18.5l3 3 3-3" />
                      </svg>
                    ) : (
                      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <rect x="2.5" y="5.5" width="19" height="13" rx="2.2" />
                        <path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01M6.5 13h.01M17 13h.01M9.5 15h5" />
                      </svg>
                    )}
                  </button>
                </div>
              </div>

              <form
                className="composer"
                onSubmit={sendText}
                onTouchStart={onBottomTouchStart}
                onTouchMove={onBottomTouchMove}
                onTouchEnd={onBottomTouchEnd}
                onTouchCancel={onBottomTouchEnd}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*,*/*"
                  className="sr-only"
                  onChange={handleFileChange}
                />
                <button
                  type="button"
                  className={`attach-button ${uploading ? "uploading" : ""}`}
                  aria-label="Send photo or file to terminal"
                  title="Send photo or file to terminal"
                  disabled={uploading || sending}
                  onClick={() => {
                    haptic(5);
                    fileInputRef.current?.click();
                  }}
                >
                  {uploading ? (
                    <span className="term-spinner" aria-hidden="true" />
                  ) : (
                    <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 1 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78" />
                    </svg>
                  )}
                </button>
                <textarea
                  ref={composerInputRef}
                  value={composer}
                  onChange={(e) => setComposer(e.target.value)}
                  onPaste={handleComposerPaste}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                      e.preventDefault();
                      e.currentTarget.form?.requestSubmit();
                    }
                  }}
                  placeholder={uploading ? "Uploading file…" : "Message or command…"}
                  aria-label="Send text to terminal"
                  rows={1}
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoComplete="off"
                  enterKeyHint="enter"
                  spellCheck={false}
                  disabled={sending}
                />
                <button
                  className="send-button"
                  type="submit"
                  aria-label="Send"
                  title="Send (⌘/Ctrl+Enter)"
                  disabled={sending || uploading || !composer.trim()}
                >
                  {sending ? (
                    <span className="send-spinner" aria-hidden="true" />
                  ) : (
                    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 19V5" />
                      <path d="M5 12l7-7 7 7" />
                    </svg>
                  )}
                </button>
              </form>
            </>
          )}
        </>
      ) : autoClosing ? (
        <div className="read-view">
          <div className="muted read-loading">Closing pane…</div>
        </div>
      ) : (
        <div className="read-view" ref={readViewRef}>
          <div className="finished-banner">
            Finished: {badge.word}
            {terminal.reason && terminal.reason !== badge.word ? ` · ${terminal.reason}` : ""}
          </div>
          {read?.loading && <div className="muted read-loading">Reading saved screen…</div>}
          {read?.error && <div className="notice error">{read.error}</div>}
          {read && !read.loading && !read.error && (
            <pre className="read-text">
              {readMatches.length > 0
                ? (() => {
                    const parts: React.ReactNode[] = [];
                    let cursor = 0;
                    readMatches.forEach((m, i) => {
                      if (m.start > cursor) parts.push(read.text.slice(cursor, m.start));
                      parts.push(
                        <mark key={m.start} className={`read-match ${i === readMatchIdx ? "active" : ""}`}>
                          {read.text.slice(m.start, m.end)}
                        </mark>,
                      );
                      cursor = m.end;
                    });
                    if (cursor < read.text.length) parts.push(read.text.slice(cursor));
                    return parts;
                  })()
                : read.text}
            </pre>
          )}
        </div>
      )}
      {confirmKill && (
        <div className="alert-backdrop" role="presentation" onClick={() => setConfirmKill(false)}>
          <div
            className="alert-dialog"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="kill-alert-title"
            aria-describedby="kill-alert-detail"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="alert-body">
              <div className="alert-title" id="kill-alert-title">
                {paneInfo
                  ? paneInfo.isOnlyPaneInSpace
                    ? "Close pane & space?"
                    : "Close pane?"
                  : "Kill terminal?"}
              </div>
              <div className="alert-detail" id="kill-alert-detail">
                {paneInfo
                  ? paneInfo.isOnlyPaneInSpace
                    ? `${title} (${terminal.address}) is the last pane in ${paneInfo.spaceName}. Closing it will end the process and close the space.`
                    : `Closes ${title} (${terminal.address}) and ends its running process.`
                  : `This ends ${terminal.address} and any running process inside it.`}
              </div>
            </div>
            {paneInfo ? (
              <div className="alert-actions stacked">
                <button
                  type="button"
                  className="alert-action destructive"
                  onClick={() => {
                    setConfirmKill(false);
                    void closePane();
                  }}
                >
                  {paneInfo.isOnlyPaneInSpace ? "Close pane & space" : "Close pane"}
                </button>
                <button
                  type="button"
                  className="alert-action"
                  onClick={() => {
                    setConfirmKill(false);
                    void kill();
                  }}
                >
                  Kill process only
                </button>
                <button type="button" className="alert-action cancel" autoFocus onClick={() => setConfirmKill(false)}>
                  Cancel
                </button>
              </div>
            ) : (
              <div className="alert-actions">
                <button type="button" className="alert-action cancel" autoFocus onClick={() => setConfirmKill(false)}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="alert-action destructive"
                  onClick={() => {
                    setConfirmKill(false);
                    void kill();
                  }}
                >
                  Kill
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
