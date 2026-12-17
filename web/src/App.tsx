import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { describeError, getMe, pairDevice, rpc, wsUrl } from "./api";
import TerminalView from "./TerminalView";
import { statusBadge, terminalSubtitle, terminalTitle, type EventParams, type MeResponse, type TerminalRecord } from "./types";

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

function sortedTerminals(map: Record<string, TerminalRecord>): TerminalRecord[] {
  return Object.values(map).sort((a, b) => {
    const live = Number(b.state === "live") - Number(a.state === "live");
    if (live !== 0) return live;
    return a.address.localeCompare(b.address, undefined, { numeric: true });
  });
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
  const pairAttempted = useRef(false);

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

    const connect = () => {
      if (disposed) return;
      let opened = false;
      const ws = new WebSocket(wsUrl("/api/events"));
      socket = ws;
      ws.onopen = () => {
        opened = true;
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

  const list = useMemo(() => sortedTerminals(terminals), [terminals]);
  const current = selected ? terminals[selected] : undefined;
  const liveCount = list.filter((t) => t.state === "live").length;
  const blockedCount = list.filter((t) => statusBadge(t).tone === "blocked").length;

  useEffect(() => {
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
          <span>
            {liveCount} live {blockedCount > 0 ? `· ${blockedCount} need${blockedCount === 1 ? "s" : ""} you` : ""}
          </span>
          <span className="muted small">on your machine and connected machines</span>
        </div>

        {list.length === 0 && !listError && (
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

        {list.map((t) => {
          const badge = statusBadge(t);
          const subtitle = terminalSubtitle(t);
          const labels = Object.entries(t.labels ?? {}).slice(0, 3);
          return (
            <button key={t.address} className={`terminal-card ${t.state === "finished" ? "finished" : ""}`} onClick={() => setSelected(t.address)}>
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
              <div className="card-meta">
                {t.status?.app && <span className="chip">{t.status.app}</span>}
                {t.template && <span className="chip">{t.template}</span>}
                {t.keep && <span className="chip">keep</span>}
                {labels.map(([k, v]) => (
                  <span className="chip" key={k}>
                    {k}
                    {v ? `=${v}` : ""}
                  </span>
                ))}
                {t.foreground?.cwd && <span className="card-cwd">{t.foreground.cwd}</span>}
              </div>
            </button>
          );
        })}
      </main>
    </div>
  );
}
