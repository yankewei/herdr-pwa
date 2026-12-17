import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AgentIcon from "./AgentIcon";
import { describeError, getMe, getPushStatus, pairDevice, rpc, wsUrl } from "./api";
import { groupTerminalsByProject, projectAvatar, projectToneIndex, visibleLabels } from "./grouping";
import { getBrowserSubscription } from "./push";
import PushPanel from "./PushPanel";
import TerminalView from "./TerminalView";
import {
  statusBadge,
  terminalSubtitle,
  terminalTitle,
  type EventParams,
  type MeResponse,
  type PushStatusResponse,
  type TerminalRecord,
} from "./types";

function deviceName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android";
  if (/Macintosh/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows";
  return "Phone";
}

function applyEvent(map: Record<string, TerminalRecord>, params: EventParams): Record<string, TerminalRecord> {
  const { type, data = {} } = params;
  if (type === "created" || type === "restarted") {
    const rec = data as unknown as TerminalRecord;
    if (!rec.address) return map;
    return { ...map, [rec.address]: rec };
  }
  if (type === "doc") return map;
  const address = (typeof data.address === "string" ? data.address : undefined) ?? params.terminal;
  if (!address) return map;
  const current = map[address];
  if (type === "removed") {
    if (!current) return map;
    const next = { ...map };
    delete next[address];
    return next;
  }
  if (type === "labels" && data.record) {
    const rec = data.record as unknown as TerminalRecord;
    if (rec.address) return { ...map, [rec.address]: rec };
  }
  if (!current) return map;
  const updated: TerminalRecord = { ...current };
  switch (type) {
    case "lost":
      updated.reason = data.reason as string | null;
      updated.exit_code = (data.exit_code as number | null) ?? null;
      updated.signal = (data.signal as number | null) ?? null;
      updated.foreground = null;
      break;
    case "keep":
      updated.keep = Boolean(data.keep);
      break;
    case "finished":
      updated.state = "finished";
      updated.reason = data.reason as string | null;
      updated.exit_code = (data.exit_code as number | null) ?? null;
      updated.signal = (data.signal as number | null) ?? null;
      updated.finished_ms = (data.finished_ms as number | null) ?? null;
      updated.foreground = null;
      break;
    case "status":
      if ("status" in data) updated.status = data.status as TerminalRecord["status"];
      if (data.records && typeof data.records === "object") {
        updated.records = data.records as TerminalRecord["records"];
      }
      if ("reported" in data) updated.reported = Boolean(data.reported);
      if ("status_ms" in data) updated.status_ms = data.status_ms as number | null;
      break;
    case "turn":
      updated.turn = data.turn as number;
      break;
    case "title":
      updated.title = data.title as string;
      break;
    case "labels":
      updated.labels = (data.labels as Record<string, string>) ?? {};
      break;
    case "size":
      updated.cols = data.cols as number;
      updated.rows = data.rows as number;
      break;
    case "foreground":
      if ("foreground" in data) updated.foreground = data.foreground as TerminalRecord["foreground"];
      else if (data && typeof data === "object" && ("pid" in data || "name" in data)) {
        updated.foreground = data as unknown as TerminalRecord["foreground"];
      } else updated.foreground = null;
      break;
    default:
      return map;
  }
  return { ...map, [address]: updated };
}

function bridgeHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

export default function App() {
  const [phase, setPhase] = useState<"boot" | "pair" | "app">("boot");
  const [me, setMe] = useState<MeResponse | null>(null);
  const [terminals, setTerminals] = useState<Record<string, TerminalRecord>>({});
  const [connected, setConnected] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [pairing, setPairing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<"all" | "live">("all");
  const [collapsedOverrides, setCollapsedOverrides] = useState<Record<string, boolean>>({});
  const [pushOpen, setPushOpen] = useState(false);
  const [pushStatus, setPushStatus] = useState<PushStatusResponse | null>(null);
  const [browserSubscribed, setBrowserSubscribed] = useState(false);
  const pairAttempted = useRef(false);
  const pendingTerminal = useRef<string | null>(null);

  const loadMe = useCallback(async () => {
    try {
      const info = await getMe();
      if (info) {
        setMe(info);
        setPhase("app");
      } else {
        setMe(null);
        setPhase("pair");
      }
    } catch (err) {
      setPairError(describeError(err));
      setPhase("pair");
    }
  }, []);

  useEffect(() => {
    const onUnauthorized = () => {
      setPhase("pair");
      setMe(null);
      setSelected(null);
    };
    window.addEventListener("herdr-unauthorized", onUnauthorized);
    return () => window.removeEventListener("herdr-unauthorized", onUnauthorized);
  }, []);

  useEffect(() => {
    if (pairAttempted.current) return;
    pairAttempted.current = true;
    const run = async () => {
      const hash = location.hash;
      const match = /[#&]pair=([^&]+)/.exec(hash);
      if (match) {
        let pairCode = match[1];
        try {
          pairCode = decodeURIComponent(match[1]);
        } catch {
          // Malformed percent-encoding in hash; fall back to raw string.
        }
        history.replaceState(null, "", location.pathname + location.search);
        setCode(pairCode);
        setPairing(true);
        try {
          await pairDevice(pairCode, deviceName());
          setPairError(null);
          await loadMe();
          return;
        } catch (err) {
          setPairError(describeError(err));
        } finally {
          setPairing(false);
        }
      }
      await loadMe();
    };
    void run();
  }, [loadMe]);

  useEffect(() => {
    const readHashTerminal = () => {
      const match = /[#&]terminal=([^&]+)/.exec(location.hash);
      if (!match) return;
      let addr = match[1];
      try {
        addr = decodeURIComponent(match[1]);
      } catch {
        // Ignore malformed percent-encoding.
      }
      history.replaceState(null, "", location.pathname + location.search);
      if (addr) {
        pendingTerminal.current = addr;
        setSelected((prev) => (terminals[addr] ? addr : prev));
      }
    };
    readHashTerminal();
    window.addEventListener("hashchange", readHashTerminal);
    return () => window.removeEventListener("hashchange", readHashTerminal);
  }, [terminals]);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onSwMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; terminal?: string } | null;
      if (data?.type === "herdr-open-terminal" && typeof data.terminal === "string" && data.terminal) {
        const addr = data.terminal;
        pendingTerminal.current = addr;
        setPushOpen(false);
        setSelected((prev) => (terminals[addr] ? addr : prev));
      }
    };
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onSwMessage);
  }, [terminals]);

  const loadPushState = useCallback(async () => {
    try {
      const [status, sub] = await Promise.all([getPushStatus(), getBrowserSubscription().catch(() => null)]);
      setPushStatus(status);
      setBrowserSubscribed(Boolean(sub && status.endpoints.includes(sub.endpoint)));
    } catch {
      // Non-fatal: push panel will retry when opened.
    }
  }, []);

  useEffect(() => {
    if (phase === "app") {
      void loadPushState();
    } else {
      setPushStatus(null);
      setBrowserSubscribed(false);
      setPushOpen(false);
    }
  }, [phase, loadPushState]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const result = await rpc<{ terminals: TerminalRecord[] }>("terminal.list", { all: true });
      const next: Record<string, TerminalRecord> = {};
      for (const t of result.terminals ?? []) next[t.address] = t;
      setTerminals(next);
      setListError(null);
    } catch (err) {
      setListError(describeError(err));
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (phase !== "app") return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let timer: number | null = null;
    let attempt = 0;

    const sendVisibility = (ws: WebSocket | null, visible: boolean) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "visibility", visible }));
        } catch {
          // Ignore transient send errors while closing.
        }
      }
    };

    const onVisibility = () => sendVisibility(socket, document.visibilityState === "visible");
    const onPageHide = () => sendVisibility(socket, false);
    const onPageShow = () => sendVisibility(socket, document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);

    const connect = () => {
      if (disposed) return;
      let opened = false;
      const ws = new WebSocket(wsUrl("/api/events"));
      socket = ws;
      ws.onopen = () => {
        opened = true;
        sendVisibility(ws, document.visibilityState === "visible");
      };
      ws.onmessage = (ev) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.type === "snapshot") {
          const list = (msg.terminals as TerminalRecord[]) ?? [];
          const next: Record<string, TerminalRecord> = {};
          for (const t of list) next[t.address] = t;
          setTerminals(next);
          setConnected(true);
          setListError(null);
          attempt = 0;
          return;
        }
        if (msg.type === "error") {
          const err = msg.error as { kind?: string; message?: string; hint?: string } | undefined;
          if (err?.kind === "unauthorized") {
            ws.close();
            window.dispatchEvent(new Event("herdr-unauthorized"));
            return;
          }
          setListError([err?.message, err?.hint].filter(Boolean).join(" · ") || "event stream error");
          setConnected(false);
          ws.close();
          return;
        }
        if (msg.method === "event") {
          const params = msg.params as EventParams;
          setTerminals((prev) => applyEvent(prev, params));
        } else if (msg.method === "missed") {
          const params = msg.params as { terminals?: TerminalRecord[] };
          const list = params.terminals ?? [];
          const next: Record<string, TerminalRecord> = {};
          for (const t of list) next[t.address] = t;
          setTerminals(next);
        }
      };
      ws.onclose = () => {
        setConnected(false);
        if (disposed) return;
        const schedule = () => {
          if (disposed) return;
          const delay = Math.min(5000, 500 * 2 ** attempt++);
          timer = window.setTimeout(connect, delay);
        };
        if (!opened) {
          void getMe()
            .then((info) => {
              if (disposed) return;
              if (!info) {
                window.dispatchEvent(new Event("herdr-unauthorized"));
              } else {
                schedule();
              }
            })
            .catch(() => schedule());
          return;
        }
        schedule();
      };
      ws.onerror = () => ws.close();
    };
    connect();
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      if (timer != null) window.clearTimeout(timer);
      socket?.close();
    };
  }, [phase]);

  const submitPair = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!code.trim() || pairing) return;
    setPairing(true);
    setPairError(null);
    try {
      await pairDevice(code, deviceName());
      await loadMe();
    } catch (err) {
      setPairError(describeError(err));
    } finally {
      setPairing(false);
    }
  };

  const allList = useMemo(() => Object.values(terminals), [terminals]);
  const groups = useMemo(
    () => groupTerminalsByProject(terminals, { liveOnly: filter === "live" }),
    [terminals, filter],
  );
  const current = selected ? terminals[selected] : undefined;
  const liveCount = useMemo(() => allList.filter((t) => t.state === "live").length, [allList]);
  const finishedCount = allList.length - liveCount;
  const blockedCount = useMemo(() => allList.filter((t) => statusBadge(t).tone === "blocked").length, [allList]);

  const toggleGroup = useCallback((key: string, currentlyCollapsed: boolean) => {
    setCollapsedOverrides((prev) => ({ ...prev, [key]: !currentlyCollapsed }));
  }, []);

  useEffect(() => {
    const target = pendingTerminal.current;
    if (target && terminals[target]) {
      pendingTerminal.current = null;
      setSelected(target);
      return;
    }
    if (selected && !terminals[selected]) setSelected(null);
  }, [selected, terminals]);

  if (phase === "boot") {
    return (
      <div className="center-screen">
        <div className="boot-mark">
          <span className="chevron">›</span>
          <span className="cursor" />
        </div>
        <div className="muted">Connecting to bridge…</div>
      </div>
    );
  }

  if (phase === "pair") {
    return (
      <div className="pair-screen">
        <div className="pair-card">
          <div className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 64 64" width="56" height="56">
              <rect width="64" height="64" rx="15" fill="#f1f5f9" stroke="#0d9488" strokeOpacity=".35" strokeWidth="1.5" />
              <path d="M17 23l10 9-10 9" fill="none" stroke="#0f766e" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" />
              <path d="M31 41h16" fill="none" stroke="#d97706" strokeWidth="5" strokeLinecap="round" />
            </svg>
          </div>
          <h1>Herdr PWA</h1>
          <p className="muted">
            Pair this device with your computer. In Herdr, open <strong>Herdr PWA</strong> and create a pairing code,
            then scan the QR code or type the code here.
          </p>
          <form onSubmit={submitPair} className="pair-form">
            <input
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="XXXX-XXXX"
              aria-label="Pairing code"
              autoCapitalize="characters"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              inputMode="text"
              maxLength={16}
            />
            <button className="primary" type="submit" disabled={pairing || !code.trim()}>
              {pairing ? "Pairing…" : "Pair this device"}
            </button>
          </form>
          {pairError && (
            <div className="notice error" role="alert">
              {pairError}
            </div>
          )}
          <p className="hint">
            Need a code? Open the Herdr app, run the <code>Herdr PWA</code> command, and start the bridge.
          </p>
        </div>
      </div>
    );
  }

  if (current) {
    return <TerminalView key={current.address} terminal={current} onBack={() => setSelected(null)} />;
  }

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="brand">
          <span className="brand-glyph" aria-hidden="true">
            ›_
          </span>
          <div>
            <div className="brand-title">Herdr</div>
            <div className="brand-sub">
              {me?.device.name ?? "Mobile"}
              {location.host ? ` · ${location.host}` : me?.bridge.base_url ? ` · ${bridgeHost(me.bridge.base_url)}` : ""}
            </div>
          </div>
        </div>
        <div className="header-actions">
          <span className={`conn ${connected ? "on" : "off"}`} title={connected ? "Live updates connected" : "Reconnecting"}>
            <span className="dot" />
            {connected ? "Live" : "Offline"}
          </span>
          <button
            type="button"
            className={`icon-button ${pushStatus?.subscribed && browserSubscribed ? "bell-active" : ""}`}
            onClick={() => {
              setPushOpen(true);
              void loadPushState();
            }}
            aria-label="Push notifications"
            title={pushStatus?.subscribed && browserSubscribed ? "Notifications enabled" : "Configure push notifications"}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
            </svg>
            {pushStatus?.subscribed && browserSubscribed && <span className="bell-dot" />}
          </button>
          <button className="icon-button" onClick={() => void refresh()} disabled={refreshing} aria-label="Refresh terminals">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={refreshing ? "spin" : ""}>
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <path d="M21 3v6h-6" />
            </svg>
          </button>
        </div>
      </header>

      <main className="terminal-list">
        {listError && (
          <div className="notice error" role="alert">
            {listError}
          </div>
        )}
        <div className="summary-row">
          <div className="summary-stats">
            <span>
              {groups.length} {groups.length === 1 ? "project" : "projects"} · {liveCount} live
            </span>
            {blockedCount > 0 && (
              <span className="summary-blocked">
                · {blockedCount} need{blockedCount === 1 ? "s" : ""} you
              </span>
            )}
          </div>
          {finishedCount > 0 ? (
            <div className="filter-pills" role="group" aria-label="Filter terminals">
              <button
                type="button"
                className={`filter-pill ${filter === "live" ? "active" : ""}`}
                onClick={() => setFilter("live")}
              >
                Live ({liveCount})
              </button>
              <button
                type="button"
                className={`filter-pill ${filter === "all" ? "active" : ""}`}
                onClick={() => setFilter("all")}
              >
                All ({allList.length})
              </button>
            </div>
          ) : (
            <span className="muted small">grouped by project</span>
          )}
        </div>

        {allList.length === 0 && !listError && (
          <div className="empty-state">
            <div className="empty-icon">›_</div>
            <h2>No terminals yet</h2>
            <p className="muted">
              Start a program or agent on your computer:
              <br />
              <code>hc run --bg --name dev</code>
            </p>
          </div>
        )}

        {allList.length > 0 && groups.length === 0 && filter === "live" && (
          <div className="empty-state">
            <div className="empty-icon">›_</div>
            <h2>No live terminals</h2>
            <p className="muted">
              {finishedCount} finished {finishedCount === 1 ? "terminal is" : "terminals are"} hidden.
            </p>
            <button type="button" className="ghost empty-action" onClick={() => setFilter("all")}>
              Show all ({allList.length})
            </button>
          </div>
        )}

        {groups.map((group) => {
          const isFinishedOnly = group.liveCount === 0;
          const defaultCollapsed = isFinishedOnly && liveCount > 0;
          const collapsed = collapsedOverrides[group.key] ?? defaultCollapsed;
          const toneIndex = projectToneIndex(group.name);
          const countLabel =
            group.liveCount > 0
              ? group.finishedCount > 0 && filter === "all"
                ? `${group.liveCount} live · ${group.finishedCount} done`
                : `${group.liveCount} live`
              : `${group.finishedCount} finished`;

          return (
            <section
              key={group.key}
              className={`project-group ${isFinishedOnly ? "finished-only" : ""} ${collapsed ? "collapsed" : ""}`}
            >
              <button
                type="button"
                className="project-header"
                aria-expanded={!collapsed}
                onClick={() => toggleGroup(group.key, collapsed)}
              >
                <span className={`project-avatar tone-${toneIndex}`} aria-hidden="true">
                  {projectAvatar(group.name)}
                </span>
                <div className="project-info">
                  <div className="project-title-line">
                    <span className="project-name">{group.name}</span>
                    {group.machine && <span className="machine-pill">{group.machine}</span>}
                  </div>
                  {group.path && <div className="project-path">{group.path}</div>}
                </div>
                <div className="project-right">
                  {group.blockedCount > 0 && (
                    <span className="project-blocked-pill">
                      {group.blockedCount} need{group.blockedCount === 1 ? "s" : ""} you
                    </span>
                  )}
                  {group.blockedCount === 0 && group.workingCount > 0 && (
                    <span className="project-working-dot" title={`${group.workingCount} working`} />
                  )}
                  <span className="project-count">{countLabel}</span>
                  <svg
                    className={`project-chevron ${collapsed ? "collapsed" : ""}`}
                    viewBox="0 0 20 20"
                    width="16"
                    height="16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M5 7.5L10 12.5L15 7.5" />
                  </svg>
                </div>
              </button>

              {!collapsed && (
                <div className="project-terminals">
                  {group.terminals.map(({ terminal: t, tab, cwdHint }) => {
                    const badge = statusBadge(t);
                    const subtitle = terminalSubtitle(t);
                    const labels = visibleLabels(t, group.name).slice(0, 3);
                    const showTabChip = Boolean(tab && (group.hasMultipleTabs || !/^\d+$/.test(tab)));
                    const tabLabel = tab && /^\d+$/.test(tab) ? `tab ${tab}` : tab;
                    const hasMeta = Boolean(
                      t.status?.app || t.template || showTabChip || t.keep || labels.length > 0 || cwdHint,
                    );

                    return (
                      <button
                        type="button"
                        key={t.address}
                        className={`terminal-row ${t.state === "finished" ? "finished" : ""}`}
                        onClick={() => setSelected(t.address)}
                      >
                        <AgentIcon terminal={t} size="md" />
                        <div className="terminal-row-body">
                          <div className="card-top">
                            <div className="card-title-row">
                              <span className="card-title">{terminalTitle(t)}</span>
                              <span className="card-address">{t.address}</span>
                            </div>
                            <span className={`badge ${badge.tone}`}>
                              {badge.tone === "working" && <span className="pulse" />}
                              {badge.word}
                            </span>
                          </div>
                          {subtitle && <div className="card-subtitle">{subtitle}</div>}
                          {hasMeta && (
                            <div className="card-meta">
                              {t.status?.app && <span className="chip">{t.status.app}</span>}
                              {t.template && <span className="chip">{t.template}</span>}
                              {showTabChip && tabLabel && <span className="chip chip-muted">{tabLabel}</span>}
                              {t.keep && <span className="chip chip-muted">keep</span>}
                              {labels.map(([k, v]) => (
                                <span className="chip" key={k}>
                                  {k}
                                  {v ? `=${v}` : ""}
                                </span>
                              ))}
                              {cwdHint && <span className="card-cwd">{cwdHint}</span>}
                            </div>
                          )}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </main>
      <PushPanel
        open={pushOpen}
        status={pushStatus}
        browserSubscribed={browserSubscribed}
        publicUrl={me?.bridge.base_url}
        onClose={() => setPushOpen(false)}
        onUpdated={(next, subscribed) => {
          setPushStatus(next);
          setBrowserSubscribed(subscribed);
        }}
      />
    </div>
  );
}
