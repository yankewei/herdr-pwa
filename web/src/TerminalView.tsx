import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { closePaneApi, describeError, putTerminalFile, rpc } from "./api";
import {
  clampTerminalFontSize,
  getSavedObserveOnlyPref,
  getSavedTerminalFontSize,
  getSavedWakeLockPref,
  haptic,
  isWakeLockSupported,
  saveObserveOnlyPref,
  saveTerminalFontSize,
} from "./native";
import { statusBadge, terminalTitle, type PaneInfo, type TerminalRecord } from "./types";
import KillConfirmDialog from "./terminal/KillConfirmDialog";
import {
  DARK_THEME,
  DATA,
  LIGHT_THEME,
  RESIZE,
  SEARCH_DECORATIONS,
  colorSchemeQuery,
  encodeFrame,
  encodeResizePayload,
  findTextMatches,
  isProcessExit,
  type OverlayState,
} from "./terminal/protocol";
import TerminalHeader from "./terminal/TerminalHeader";
import TerminalInputBar from "./terminal/TerminalInputBar";
import { composeTerminalMessage, type ComposerAttachment } from "./terminal/composer";
import TerminalReadView from "./terminal/TerminalReadView";
import TerminalSearchBar from "./terminal/TerminalSearchBar";
import { attachTerminalTouchHandlers } from "./terminal/touchHandlers";
import { useTerminalAttach, type ConnState } from "./terminal/useTerminalAttach";
import { useEdgeSwipeBack, useScreenWakeLock, useVisualViewportKeyboard } from "./terminal/useTerminalViewport";

const encoder = new TextEncoder();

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

  const [connState, setConnState] = useState<ConnState>("connecting");
  const [overlay, setOverlay] = useState<OverlayState | null>(null);
  const [composer, setComposer] = useState("");
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([]);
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

  const { viewportHeight, viewportOffsetTop, keyboardOpen, setFocusedInput } = useVisualViewportKeyboard({
    screenRef,
    composerInputRef,
    termRef,
    lastBlurAtRef,
  });
  keyboardOpenRef.current = keyboardOpen;

  const wakeLockActive = useScreenWakeLock(isLive && wakeLockSupported && keepAwake);

  useEdgeSwipeBack(screenRef, Boolean(overlay || confirmKill || menuOpen), onBack);

  const updateFontSize = useCallback((next: number) => {
    const clamped = clampTerminalFontSize(next);
    setFontSize((prev) => {
      if (prev === clamped) return prev;
      saveTerminalFontSize(clamped);
      return clamped;
    });
  }, []);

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
  }, [setFocusedInput]);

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
    ws.send(encodeFrame(kind, payload));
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
    sendFrame(RESIZE, encodeResizePayload(term.cols, term.rows));
  }, [sendFrame]);

  // Create the xterm renderer once per live terminal address.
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
      // ResizeObserver fits again once layout settles.
    }

    const syncScrollState = () => {
      const buf = term.buffer.active;
      const up = buf.type === "normal" && buf.baseY - buf.viewportY >= 2;
      setScrolledUp((prev) => (prev === up ? prev : up));
    };

    const onData = term.onData((data) => {
      if (readyRef.current && !observeOnlyRef.current) sendBytes(data);
    });
    const onResize = term.onResize(syncScrollState);
    const onScroll = term.onScroll(syncScrollState);
    const onWriteParsed = term.onWriteParsed(syncScrollState);
    const onBufferChange = term.buffer.onBufferChange(syncScrollState);
    termRef.current = term;
    fitRef.current = fit;
    searchRef.current = search;

    const detachTouch = attachTerminalTouchHandlers({
      host,
      term,
      readyRef,
      observeOnlyRef,
      keyboardOpenRef,
      fontSizeRef,
      sendBytes,
      dismissKeyboard,
      updateFontSize,
    });

    return () => {
      disposed = true;
      detachTouch();
      document.removeEventListener("visibilitychange", onWebglVisibility);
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

  useTerminalAttach({
    isLive,
    address: terminal.address,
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
  });

  // When a live pane exits (e.g. `exit` or Ctrl+D), close the pane in Herdr.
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

  const readMatches = useMemo(
    () => (isLive || !searchOpen || !searchQuery || !read?.text ? [] : findTextMatches(read.text, searchQuery)),
    [isLive, searchOpen, searchQuery, read?.text],
  );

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
        const opts = { caseSensitive: false, incremental: false, decorations: SEARCH_DECORATIONS };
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
    [isLive, searchQuery, readMatches.length],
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
        decorations: SEARCH_DECORATIONS,
      });
    } else {
      setReadMatchIdx(0);
    }
  }, [isLive, searchOpen, searchQuery]);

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
        const name = file.name?.trim() || res.path.split(/[\\/]/).pop() || "file";
        setAttachments((prev) => [...prev, { path: res.path, name }]);
        setFlash({ tone: "info", text: `Attached ${name} · tap Send to share with agent` });
        window.setTimeout(() => composerInputRef.current?.focus(), 40);
      } catch (err) {
        setFlash({ tone: "error", text: describeError(err) });
      } finally {
        setUploading(false);
      }
    },
    [isLive, uploading, terminal.address],
  );

  const removeAttachment = useCallback((path: string) => {
    setAttachments((prev) => prev.filter((attachment) => attachment.path !== path));
  }, []);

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
    const body = composer.trim();
    if ((!body && attachments.length === 0) || sending || observeOnly) return;
    const text = composeTerminalMessage(composer, attachments);
    haptic(6);
    dismissKeyboard();
    setSending(true);
    setFlash(null);
    try {
      await rpc("terminal.send", { terminal: terminal.address, text });
      setComposer("");
      setAttachments([]);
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
      <TerminalHeader
        terminal={terminal}
        title={title}
        badge={badge}
        isLive={isLive}
        connState={connState}
        paneInfo={paneInfo}
        nextBlocked={nextBlocked}
        otherBlockedCount={otherBlockedCount}
        menuOpen={menuOpen}
        searchOpen={searchOpen}
        observeOnly={observeOnly}
        fontSize={fontSize}
        closingPane={closingPane}
        keyboardOpen={keyboardOpen}
        onBack={onBack}
        onSwitchTerminal={onSwitchTerminal}
        onDismissKeyboard={dismissKeyboard}
        onToggleMenu={() => setMenuOpen((v) => !v)}
        onCloseMenu={() => setMenuOpen(false)}
        onUpdateFontSize={updateFontSize}
        onOpenSearch={openSearch}
        onCloseSearch={closeSearch}
        onToggleObserveOnly={toggleObserveOnly}
        onInterrupt={() => void interrupt()}
        onReconnect={() => {
          setOverlay(null);
          setRetryNonce((n) => n + 1);
        }}
        onRequestKill={() => setConfirmKill(true)}
      />

      {searchOpen && (
        <TerminalSearchBar
          inputRef={searchInputRef}
          query={searchQuery}
          matchCount={isLive ? searchResult.count : readMatches.length}
          activeIndex={isLive ? searchResult.index : readMatchIdx}
          onChangeQuery={setSearchQuery}
          onStep={stepSearch}
          onClose={closeSearch}
        />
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

          <TerminalInputBar
            observeOnly={observeOnly}
            wakeLockSupported={wakeLockSupported}
            keepAwake={keepAwake}
            wakeLockActive={wakeLockActive}
            keyboardOpen={keyboardOpen}
            composer={composer}
            attachments={attachments}
            sending={sending}
            uploading={uploading}
            composerInputRef={composerInputRef}
            fileInputRef={fileInputRef}
            onUnlockObserve={() => toggleObserveOnly(false)}
            onSendBytes={sendBytes}
            onToggleKeepAwake={setKeepAwake}
            onToggleKeyboard={toggleKeyboard}
            onComposerChange={setComposer}
            onComposerPaste={handleComposerPaste}
            onFileChange={handleFileChange}
            onRemoveAttachment={removeAttachment}
            onSubmitText={(e) => void sendText(e)}
            onTouchStart={onBottomTouchStart}
            onTouchMove={onBottomTouchMove}
            onTouchEnd={onBottomTouchEnd}
          />
        </>
      ) : (
        <TerminalReadView
          readViewRef={readViewRef}
          autoClosing={autoClosing}
          badgeWord={badge.word}
          reason={terminal.reason}
          read={read}
          readMatches={readMatches}
          readMatchIdx={readMatchIdx}
        />
      )}

      {confirmKill && (
        <KillConfirmDialog
          title={title}
          address={terminal.address}
          paneInfo={paneInfo}
          onCancel={() => setConfirmKill(false)}
          onClosePane={() => void closePane()}
          onKill={() => void kill()}
        />
      )}
    </div>
  );
}
