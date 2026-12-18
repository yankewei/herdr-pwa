import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import AgentIcon from "./AgentIcon";
import {
  closePaneApi,
  closeSpaceApi,
  describeError,
  getAppSpaces,
  getMe,
  getPushStatus,
  listMachines,
  listTemplates,
  pairDevice,
  rpc,
  wsUrl,
} from "./api";
import { buildPaneMap, groupTerminalsByProject, projectAvatar, projectToneIndex, visibleLabels } from "./grouping";
import { haptic, runViewTransition, setAppBadge, type BeforeInstallPromptEvent } from "./native";
import { getBrowserSubscription } from "./push";
import PushPanel from "./PushPanel";
import SpacePaneSheet, { type SheetTarget } from "./SpacePaneSheet";
import TerminalView from "./TerminalView";
import {
  statusBadge,
  terminalSubtitle,
  terminalTitle,
  type AppSpacesResponse,
  type EventParams,
  type MachineInfo,
  type MeResponse,
  type PaneInfo,
  type PushStatusResponse,
  type TemplateInfo,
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

type TerminalFilter = "all" | "live" | "blocked";

function readInitialFilter(): TerminalFilter {
  const params = new URLSearchParams(location.search);
  const raw = params.get("filter");
  if (raw === "live" || raw === "blocked") {
    params.delete("filter");
    const qs = params.toString();
    history.replaceState(history.state, "", location.pathname + (qs ? `?${qs}` : "") + location.hash);
    return raw;
  }
  return "all";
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
  const [filter, setFilter] = useState<TerminalFilter>(readInitialFilter);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [collapsedOverrides, setCollapsedOverrides] = useState<Record<string, boolean>>({});
  const [pushOpen, setPushOpen] = useState(false);
  const [pushStatus, setPushStatus] = useState<PushStatusResponse | null>(null);
  const [browserSubscribed, setBrowserSubscribed] = useState(false);
  const [appSpaces, setAppSpaces] = useState<AppSpacesResponse | null>(null);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [machines, setMachines] = useState<MachineInfo[]>([]);
  const [sheetTarget, setSheetTarget] = useState<SheetTarget | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<
    | { kind: "pane"; title: string; address: string; paneInfo: PaneInfo }
    | { kind: "space"; spaceId: string; spaceName: string; paneCount: number }
    | { kind: "rm-terminal"; title: string; address: string }
    | null
  >(null);
  const [deleting, setDeleting] = useState(false);
  const appSpacesTimerRef = useRef<number | null>(null);
  const pairAttempted = useRef(false);
  const pendingTerminal = useRef<string | null>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const pullContentRef = useRef<HTMLDivElement | null>(null);
  const pullIndicatorRef = useRef<HTMLDivElement | null>(null);
  const closingPushRef = useRef(false);
  const selectedRef = useRef<string | null>(null);
  selectedRef.current = selected;

  const historyPath = () => location.pathname + location.search;

  const openTerminal = useCallback((address: string) => {
    haptic(8);
    runViewTransition(() => {
      setSelected(address);
      const currentState = history.state;
      if (currentState && typeof currentState === "object" && "herdrPush" in currentState && currentState.herdrPush) {
        const next = { ...currentState };
        delete (next as { herdrPush?: boolean }).herdrPush;
        history.replaceState(next, "", historyPath());
      }
      history.pushState({ herdrTerminal: address }, "", historyPath());
    }, "forward");
  }, []);

  const closeTerminal = useCallback(() => {
    const state = history.state as { herdrTerminal?: string | null } | null;
    if (state && typeof state.herdrTerminal === "string") {
      history.back();
    } else {
      runViewTransition(() => setSelected(null), "back");
    }
  }, []);

  const switchTerminal = useCallback((address: string) => {
    haptic(8);
    setSelected(address);
    history.replaceState({ herdrTerminal: address }, "", historyPath());
  }, []);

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
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => setInstallPrompt(null);
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstall);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const promptInstall = useCallback(async () => {
    if (!installPrompt) return;
    haptic(8);
    try {
      await installPrompt.prompt();
      const choice = await installPrompt.userChoice;
      if (choice.outcome === "accepted") {
        setInstallPrompt(null);
      }
    } catch {
      setInstallPrompt(null);
    }
  }, [installPrompt]);

  useEffect(() => {
    const onUnauthorized = () => {
      history.replaceState(null, "", location.pathname + location.search);
      closingPushRef.current = false;
      setPhase("pair");
      setMe(null);
      setSelected(null);
      setPushOpen(false);
      setSheetTarget(null);
      setConfirmDelete(null);
      setAppSpaces(null);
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
        if (terminals[addr]) openTerminal(addr);
      }
    };
    readHashTerminal();
    window.addEventListener("hashchange", readHashTerminal);
    return () => window.removeEventListener("hashchange", readHashTerminal);
  }, [terminals, openTerminal]);

  useEffect(() => {
    const onPopState = () => {
      closingPushRef.current = false;
      const state = (history.state ?? {}) as { herdrTerminal?: string | null; herdrPush?: boolean };
      const nextSelected = typeof state.herdrTerminal === "string" ? state.herdrTerminal : null;
      setPushOpen(Boolean(state.herdrPush));
      if (nextSelected !== selectedRef.current) {
        runViewTransition(() => setSelected(nextSelected), nextSelected ? "forward" : "back");
      } else {
        setSelected(nextSelected);
      }
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    const onSwMessage = (ev: MessageEvent) => {
      const data = ev.data as { type?: string; terminal?: string } | null;
      if (data?.type === "herdr-open-terminal" && typeof data.terminal === "string" && data.terminal) {
        const addr = data.terminal;
        setPushOpen(false);
        if (terminals[addr]) {
          openTerminal(addr);
        } else {
          pendingTerminal.current = addr;
        }
      }
    };
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onSwMessage);
  }, [terminals, openTerminal]);

  const loadPushState = useCallback(async () => {
    try {
      const [status, sub] = await Promise.all([getPushStatus(), getBrowserSubscription().catch(() => null)]);
      setPushStatus(status);
      setBrowserSubscribed(Boolean(sub && status.endpoints.includes(sub.endpoint)));
    } catch {
      // Non-fatal: push panel will retry when opened.
    }
  }, []);

  const openPush = useCallback(() => {
    haptic(6);
    const state = history.state && typeof history.state === "object" ? { ...history.state } : {};
    history.pushState({ ...state, herdrPush: true }, "", historyPath());
    setPushOpen(true);
    void loadPushState();
  }, [loadPushState]);

  const closePush = useCallback(() => {
    if (closingPushRef.current) return;
    const state = history.state as { herdrPush?: boolean } | null;
    if (state && state.herdrPush) {
      closingPushRef.current = true;
      history.back();
    } else {
      setPushOpen(false);
    }
  }, []);

  const loadAppSpaces = useCallback(async () => {
    try {
      const next = await getAppSpaces();
      setAppSpaces(next);
    } catch {
      // Non-fatal: desktop app may not be running.
    }
  }, []);

  const scheduleLoadAppSpaces = useCallback(() => {
    if (appSpacesTimerRef.current != null) window.clearTimeout(appSpacesTimerRef.current);
    appSpacesTimerRef.current = window.setTimeout(() => {
      appSpacesTimerRef.current = null;
      void loadAppSpaces();
    }, 250);
  }, [loadAppSpaces]);

  useEffect(
    () => () => {
      if (appSpacesTimerRef.current != null) window.clearTimeout(appSpacesTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (phase === "app") {
      void loadPushState();
      void loadAppSpaces();
    } else {
      setPushStatus(null);
      setBrowserSubscribed(false);
      setPushOpen(false);
      setAppSpaces(null);
      setSheetTarget(null);
      setConfirmDelete(null);
    }
  }, [phase, loadPushState, loadAppSpaces]);

  useEffect(() => {
    if (!confirmDelete) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !deleting) setConfirmDelete(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirmDelete, deleting]);

  const loadCoreCatalog = useCallback(async () => {
    const [tpls, machs] = await Promise.all([listTemplates(), listMachines()]);
    setTemplates(tpls);
    setMachines(machs);
  }, []);

  useEffect(() => {
    if (phase !== "app") return;
    void loadCoreCatalog();
  }, [phase, loadCoreCatalog]);

  const refresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const [result] = await Promise.all([
        rpc<{ terminals: TerminalRecord[] }>("terminal.list", { all: true }),
        loadAppSpaces(),
        loadCoreCatalog(),
      ]);
      const next: Record<string, TerminalRecord> = {};
      for (const t of result.terminals ?? []) next[t.address] = t;
      setTerminals(next);
      setListError(null);
    } catch (err) {
      setListError(describeError(err));
    } finally {
      setRefreshing(false);
    }
  }, [loadAppSpaces, loadCoreCatalog]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  // Native pull-to-refresh on the terminal list.
  useEffect(() => {
    if (phase !== "app") return;
    const list = listRef.current;
    const content = pullContentRef.current;
    const indicator = pullIndicatorRef.current;
    if (!list || !content || !indicator) return;

    const maxPull = 120;
    const threshold = 60;
    const holdHeight = 52;
    let tracking = false;
    let pulling = false;
    let busy = false;
    let startY = 0;
    let dist = 0;
    let touchId: number | null = null;

    const reduced = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const rubberband = (overshoot: number) => (overshoot * maxPull * 0.55) / (maxPull + 0.55 * Math.abs(overshoot));

    const applyPull = (value: number) => {
      content.style.transform = value > 0 ? `translate3d(0, ${value}px, 0)` : "";
      indicator.style.opacity = String(Math.min(1, value / 36));
      indicator.style.transform = value > 0 ? `scale(${Math.min(1, 0.6 + value / 150)})` : "";
      indicator.style.setProperty("--pull-rot", `${value * 2.6}deg`);
      indicator.classList.toggle("ready", value >= threshold);
    };

    const collapse = (ms: number) => {
      const duration = reduced() ? 0 : ms;
      content.style.transition = duration ? `transform ${duration}ms cubic-bezier(0.32, 0.72, 0, 1)` : "none";
      indicator.style.transition = duration ? `opacity ${duration}ms ease, transform ${duration}ms ease` : "none";
      content.style.transform = "";
      indicator.style.opacity = "0";
      indicator.style.transform = "";
      indicator.classList.remove("ready", "spinning");
    };

    const onStart = (e: TouchEvent) => {
      if (busy || e.touches.length !== 1 || list.scrollTop > 0) return;
      touchId = e.touches[0].identifier;
      startY = e.touches[0].clientY;
      dist = 0;
      tracking = true;
      pulling = false;
    };

    const onMove = (e: TouchEvent) => {
      if (!tracking || touchId == null) return;
      const t = Array.from(e.touches).find((item) => item.identifier === touchId);
      if (!t) return;
      if (list.scrollTop > 0) {
        tracking = false;
        if (pulling) {
          pulling = false;
          collapse(200);
        }
        return;
      }
      const dy = t.clientY - startY;
      if (dy <= 0) {
        if (pulling) {
          pulling = false;
          dist = 0;
          collapse(180);
        }
        return;
      }
      if (!pulling) {
        if (dy < 6) return;
        pulling = true;
        content.style.transition = "none";
        indicator.style.transition = "none";
      }
      if (e.cancelable) e.preventDefault();
      dist = rubberband(dy);
      applyPull(dist);
    };

    const onEnd = () => {
      if (!tracking) return;
      tracking = false;
      touchId = null;
      if (!pulling) return;
      pulling = false;
      if (dist >= threshold) {
        busy = true;
        dist = 0;
        haptic(12);
        indicator.classList.remove("ready");
        indicator.classList.add("spinning");
        indicator.style.opacity = "1";
        indicator.style.transform = "";
        content.style.transition = reduced() ? "none" : "transform 220ms cubic-bezier(0.32, 0.72, 0, 1)";
        content.style.transform = `translate3d(0, ${holdHeight}px, 0)`;
        void Promise.resolve(refreshRef.current()).finally(() => {
          busy = false;
          collapse(220);
        });
      } else {
        dist = 0;
        collapse(200);
      }
    };

    list.addEventListener("touchstart", onStart, { passive: true });
    list.addEventListener("touchmove", onMove, { passive: false });
    list.addEventListener("touchend", onEnd, { passive: true });
    list.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      list.removeEventListener("touchstart", onStart);
      list.removeEventListener("touchmove", onMove);
      list.removeEventListener("touchend", onEnd);
      list.removeEventListener("touchcancel", onEnd);
      content.style.transform = "";
      content.style.transition = "";
      indicator.style.opacity = "0";
      indicator.classList.remove("ready", "spinning");
    };
  }, [phase, scheduleLoadAppSpaces]);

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

    const reconnectNow = () => {
      if (disposed) return;
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        return;
      }
      if (timer != null) {
        window.clearTimeout(timer);
        timer = null;
      }
      attempt = 0;
      connect();
    };

    const onVisibility = () => {
      const visible = document.visibilityState === "visible";
      sendVisibility(socket, visible);
      if (visible) reconnectNow();
    };
    const onPageHide = () => sendVisibility(socket, false);
    const onPageShow = () => {
      const visible = document.visibilityState === "visible";
      sendVisibility(socket, visible);
      if (visible) reconnectNow();
    };
    const onOnline = () => reconnectNow();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", onOnline);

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
          scheduleLoadAppSpaces();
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
          if (
            params.type === "created" ||
            params.type === "restarted" ||
            params.type === "removed" ||
            params.type === "finished" ||
            params.type === "labels"
          ) {
            scheduleLoadAppSpaces();
          }
        } else if (msg.method === "missed") {
          const params = msg.params as { terminals?: TerminalRecord[] };
          const list = params.terminals ?? [];
          const next: Record<string, TerminalRecord> = {};
          for (const t of list) next[t.address] = t;
          setTerminals(next);
          scheduleLoadAppSpaces();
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
      window.removeEventListener("online", onOnline);
      if (timer != null) window.clearTimeout(timer);
      socket?.close();
    };
  }, [phase, scheduleLoadAppSpaces]);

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
  const spaces = useMemo(() => appSpaces?.spaces ?? [], [appSpaces]);
  const paneMap = useMemo(() => buildPaneMap(spaces), [spaces]);
  const groups = useMemo(
    () =>
      groupTerminalsByProject(terminals, {
        liveOnly: filter === "live",
        blockedOnly: filter === "blocked",
        spaces,
      }),
    [terminals, filter, spaces],
  );
  const current = selected ? terminals[selected] : undefined;
  const liveCount = useMemo(() => allList.filter((t) => t.state === "live").length, [allList]);
  const finishedCount = allList.length - liveCount;
  const blockedList = useMemo(
    () =>
      allList
        .filter((t) => t.state === "live" && statusBadge(t).tone === "blocked")
        .sort((a, b) => (a.status_ms ?? 0) - (b.status_ms ?? 0) || a.address.localeCompare(b.address)),
    [allList],
  );
  const blockedCount = blockedList.length;
  const otherBlocked = useMemo(
    () => (current ? blockedList.filter((t) => t.address !== current.address) : blockedList),
    [blockedList, current],
  );
  const fallbackFolders = useMemo(
    () =>
      allList
        .map((t) => t.foreground?.cwd ?? t.cwd)
        .filter((c): c is string => Boolean(c && c.trim())),
    [allList],
  );

  const executeDelete = async () => {
    if (!confirmDelete || deleting) return;
    haptic([12, 40, 18]);
    setDeleting(true);
    setListError(null);
    const target = confirmDelete;
    try {
      if (target.kind === "pane") {
        await closePaneApi({
          pane: target.paneInfo.paneId,
          space: target.paneInfo.spaceId,
          allow_close_space: true,
        });
      } else if (target.kind === "space") {
        await closeSpaceApi(target.spaceId);
      } else {
        await rpc("terminal.rm", { terminal: target.address });
      }
      setConfirmDelete(null);
      await refresh();
    } catch (err) {
      setConfirmDelete(null);
      setListError(describeError(err));
    } finally {
      setDeleting(false);
    }
  };

  const handleCreatedTerminal = useCallback(
    (terminalAddr?: string) => {
      setSheetTarget(null);
      if (terminalAddr) {
        pendingTerminal.current = terminalAddr;
        if (terminals[terminalAddr]) {
          pendingTerminal.current = null;
          openTerminal(terminalAddr);
        }
      }
      void refresh();
    },
    [terminals, openTerminal, refresh],
  );

  useEffect(() => {
    setAppBadge(phase === "app" ? blockedCount : 0);
  }, [phase, blockedCount]);

  const toggleGroup = useCallback((key: string, currentlyCollapsed: boolean) => {
    setCollapsedOverrides((prev) => ({ ...prev, [key]: !currentlyCollapsed }));
  }, []);

  useEffect(() => {
    const target = pendingTerminal.current;
    if (target && terminals[target]) {
      pendingTerminal.current = null;
      openTerminal(target);
      return;
    }
    if (selected && !terminals[selected]) {
      openTerminalCleanup();
    }
  }, [selected, terminals, openTerminal]);

  function openTerminalCleanup() {
    const state = history.state as { herdrTerminal?: string | null } | null;
    if (state && typeof state.herdrTerminal === "string") {
      history.replaceState(null, "", historyPath());
    }
    runViewTransition(() => setSelected(null), "back");
  }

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

  return (
    <>
    <div
      className="app-shell"
      aria-hidden={current || pushOpen || sheetTarget || confirmDelete ? true : undefined}
      inert={current || pushOpen || sheetTarget || confirmDelete ? true : undefined}
    >
      <header className="app-header">
        <div className="brand-glass">
          <span className="brand-glyph" aria-hidden="true">
            ›_
          </span>
          <div className="brand-text">
            <div className="brand-title-row">
              <span className="brand-title">Herdr</span>
              <span
                className={`live-dot ${connected ? "on" : "off"}`}
                title={connected ? "Live updates connected" : "Reconnecting"}
                aria-label={connected ? "Live" : "Offline"}
              />
            </div>
            <div className="brand-sub">
              {connected
                ? location.host || (me?.bridge.base_url ? bridgeHost(me.bridge.base_url) : me?.device.name || "Live")
                : "Reconnecting…"}
            </div>
          </div>
        </div>
        <div className="header-actions">
          <div className="glass-group">
            {installPrompt && (
              <button
                type="button"
                className="glass-group-btn accent"
                onClick={() => void promptInstall()}
                aria-label="Install Herdr app"
                title="Install Herdr app"
              >
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M12 3v12" />
                  <path d="M7 11l5 5 5-5" />
                  <path d="M5 20h14" />
                </svg>
              </button>
            )}
            <button
              type="button"
              className={`glass-group-btn ${pushStatus?.subscribed && browserSubscribed ? "accent" : ""}`}
              onClick={openPush}
              aria-label="Push notifications"
              title={pushStatus?.subscribed && browserSubscribed ? "Notifications enabled" : "Configure push notifications"}
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
                <path d="M13.73 21a2 2 0 0 1-3.46 0" />
              </svg>
            </button>
            <button
              type="button"
              className="glass-group-btn"
              onClick={() => void refresh()}
              disabled={refreshing}
              aria-label="Refresh terminals"
              title="Refresh terminals"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={refreshing ? "spin" : ""}>
                <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                <path d="M21 3v6h-6" />
              </svg>
            </button>
          </div>
          <button
            type="button"
            className="icon-button add-space-btn"
            onClick={() => {
              haptic(6);
              setSheetTarget({ kind: appSpaces?.available ? "space" : "terminal" });
            }}
            aria-label={appSpaces?.available ? "New space or terminal" : "New terminal"}
            title={appSpaces?.available ? "New space or terminal" : "New terminal"}
          >
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
        </div>
      </header>

      <main className="terminal-list" ref={listRef}>
        <div className="pull-indicator" ref={pullIndicatorRef} aria-hidden="true">
          <svg
            viewBox="0 0 24 24"
            width="20"
            height="20"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M21 12a9 9 0 1 1-2.64-6.36" />
            <path d="M21 3v6h-6" />
          </svg>
        </div>
        <div className="terminal-list-content" ref={pullContentRef}>
        {listError && (
          <div className="notice error" role="alert">
            {listError}
          </div>
        )}
        <div className="summary-row">
          <div className="summary-stats">
            <span>
              {groups.length} {groups.length === 1 ? (appSpaces?.available ? "space" : "project") : appSpaces?.available ? "spaces" : "projects"} · {liveCount} live
            </span>
            {blockedCount > 0 && (
              <span className="summary-blocked">
                · {blockedCount} need{blockedCount === 1 ? "s" : ""} you
              </span>
            )}
          </div>
          {(finishedCount > 0 || blockedCount > 0 || filter !== "all") && (
            <div className="filter-pills" role="group" aria-label="Filter terminals">
              {(blockedCount > 0 || filter === "blocked") && (
                <button
                  type="button"
                  className={`filter-pill ${filter === "blocked" ? "active" : ""}`}
                  onClick={() => {
                    haptic(5);
                    setFilter("blocked");
                  }}
                >
                  Needs you ({blockedCount})
                </button>
              )}
              {(finishedCount > 0 || filter === "live") && (
                <button
                  type="button"
                  className={`filter-pill ${filter === "live" ? "active" : ""}`}
                  onClick={() => {
                    haptic(5);
                    setFilter("live");
                  }}
                >
                  Live ({liveCount})
                </button>
              )}
              <button
                type="button"
                className={`filter-pill ${filter === "all" ? "active" : ""}`}
                onClick={() => {
                  haptic(5);
                  setFilter("all");
                }}
              >
                All ({allList.length})
              </button>
            </div>
          )}
        </div>

        {allList.length === 0 && groups.length === 0 && !listError && (
          <div className="empty-state">
            <div className="empty-icon">›_</div>
            <h2>No terminals yet</h2>
            <p className="muted">
              {appSpaces?.available ? (
                "Create a new space to start a shell or coding agent."
              ) : (
                <>
                  Start a program or agent on your computer:
                  <br />
                  <code>hc run --bg --name dev</code>
                </>
              )}
            </p>
            {appSpaces?.available && (
              <button
                type="button"
                className="primary empty-action"
                onClick={() => {
                  haptic(6);
                  setSheetTarget({ kind: "space" });
                }}
              >
                New space
              </button>
            )}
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

        {allList.length > 0 && groups.length === 0 && filter === "blocked" && (
          <div className="empty-state">
            <div className="empty-icon">›_</div>
            <h2>All caught up</h2>
            <p className="muted">No terminals are waiting for input right now.</p>
            <button type="button" className="ghost empty-action" onClick={() => setFilter("all")}>
              Show all ({allList.length})
            </button>
          </div>
        )}

        {groups.map((group) => {
          const isFinishedOnly = group.liveCount === 0 && !group.spaceId;
          const defaultCollapsed = isFinishedOnly && liveCount > 0;
          const collapsed = collapsedOverrides[group.key] ?? defaultCollapsed;
          const toneIndex = projectToneIndex(group.name);
          const countLabel =
            group.liveCount > 0
              ? group.finishedCount > 0 && filter === "all"
                ? `${group.liveCount} live · ${group.finishedCount} done`
                : `${group.liveCount} live`
              : group.finishedCount > 0
                ? `${group.finishedCount} finished`
                : "empty";

          return (
            <section
              key={group.key}
              className={`project-group ${isFinishedOnly ? "finished-only" : ""} ${collapsed ? "collapsed" : ""}`}
            >
              <div className="project-header-bar">
                <button
                  type="button"
                  className="project-header"
                  aria-expanded={!collapsed}
                  onClick={() => {
                    haptic(5);
                    toggleGroup(group.key, collapsed);
                  }}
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
                {group.spaceId && appSpaces?.available && (
                  <button
                    type="button"
                    className="group-add-btn"
                    aria-label={`Add pane to ${group.name}`}
                    title={`Add pane to ${group.name}`}
                    onClick={() => {
                      haptic(6);
                      setSheetTarget({
                        kind: "pane",
                        spaceId: group.spaceId!,
                        spaceName: group.name,
                        spaceFolder: group.spaceFolder,
                        primaryPaneId: group.primaryPaneId,
                        paneCount: group.paneCount,
                      });
                    }}
                  >
                    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
                      <path d="M12 5v14M5 12h14" />
                    </svg>
                  </button>
                )}
              </div>

              {!collapsed && (
                <div className="project-terminals">
                  {group.terminals.length === 0 && group.spaceId && (
                    <div className="empty-space-row">
                      <span className="muted small">No panes in this space</span>
                      {appSpaces?.available && (
                        <button
                          type="button"
                          className="filter-pill"
                          onClick={() => {
                            haptic(6);
                            setSheetTarget({
                              kind: "pane",
                              spaceId: group.spaceId!,
                              spaceName: group.name,
                              spaceFolder: group.spaceFolder,
                              primaryPaneId: group.primaryPaneId,
                              paneCount: group.paneCount,
                            });
                          }}
                        >
                          + Add pane
                        </button>
                      )}
                    </div>
                  )}
                  {group.terminals.map(({ terminal: t, tab, cwdHint, paneInfo }) => {
                    const badge = statusBadge(t);
                    const subtitle = terminalSubtitle(t);
                    const labels = visibleLabels(t, group.name).slice(0, 3);
                    const showTabChip = Boolean(tab && (group.hasMultipleTabs || !/^\d+$/.test(tab)));
                    const tabLabel = tab && /^\d+$/.test(tab) ? `tab ${tab}` : tab;
                    const hasMeta = Boolean(
                      t.status?.app || t.template || showTabChip || t.keep || labels.length > 0 || cwdHint,
                    );
                    const canRemoveRow = Boolean(paneInfo && appSpaces?.available) || t.state === "finished";

                    return (
                      <div key={t.address} className="terminal-row-wrap">
                        <button
                          type="button"
                          className={`terminal-row ${t.state === "finished" ? "finished" : ""}`}
                          onClick={() => openTerminal(t.address)}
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
                        {canRemoveRow && (
                          <button
                            type="button"
                            className="row-close-btn"
                            aria-label={paneInfo ? `Close pane ${terminalTitle(t)}` : `Remove ${terminalTitle(t)}`}
                            title={paneInfo ? "Close pane" : "Remove finished terminal"}
                            onClick={() => {
                              haptic(6);
                              if (paneInfo && appSpaces?.available) {
                                setConfirmDelete({
                                  kind: "pane",
                                  title: terminalTitle(t),
                                  address: t.address,
                                  paneInfo,
                                });
                              } else {
                                setConfirmDelete({
                                  kind: "rm-terminal",
                                  title: terminalTitle(t),
                                  address: t.address,
                                });
                              }
                            }}
                          >
                            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
                              <path d="M6 6l12 12M18 6L6 18" />
                            </svg>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
        </div>
      </main>
    </div>
    {current && (
      <div className="terminal-layer" inert={pushOpen ? true : undefined} aria-hidden={pushOpen ? true : undefined}>
        <TerminalView
          key={current.address}
          terminal={current}
          paneInfo={appSpaces?.available ? paneMap[current.address] : undefined}
          nextBlocked={otherBlocked[0]}
          otherBlockedCount={otherBlocked.length}
          onSwitchTerminal={switchTerminal}
          onBack={closeTerminal}
          onPaneClosed={() => void refresh()}
        />
      </div>
    )}
    <SpacePaneSheet
      target={sheetTarget}
      appAvailable={Boolean(appSpaces?.available)}
      spaces={spaces}
      recent={appSpaces?.recent ?? []}
      fallbackFolders={fallbackFolders}
      agents={appSpaces?.agents ?? []}
      templates={templates}
      machines={machines}
      onClose={() => setSheetTarget(null)}
      onCreated={handleCreatedTerminal}
      onRequestCloseSpace={(spaceId, spaceName, paneCount) => {
        setSheetTarget(null);
        setConfirmDelete({ kind: "space", spaceId, spaceName, paneCount });
      }}
    />
    {confirmDelete && (
      <div className="alert-backdrop" role="presentation" onClick={() => !deleting && setConfirmDelete(null)}>
        <div
          className="alert-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="delete-alert-title"
          aria-describedby="delete-alert-detail"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="alert-body">
            <div className="alert-title" id="delete-alert-title">
              {confirmDelete.kind === "space"
                ? `Close space "${confirmDelete.spaceName}"?`
                : confirmDelete.kind === "rm-terminal"
                  ? "Remove finished terminal?"
                  : confirmDelete.paneInfo.isOnlyPaneInSpace
                    ? "Close pane & space?"
                    : "Close pane?"}
            </div>
            <div className="alert-detail" id="delete-alert-detail">
              {confirmDelete.kind === "space"
                ? `Closes ${confirmDelete.spaceName} and ends all ${confirmDelete.paneCount} ${confirmDelete.paneCount === 1 ? "pane" : "panes"} inside it.`
                : confirmDelete.kind === "rm-terminal"
                  ? `Removes saved output for ${confirmDelete.title} (${confirmDelete.address}).`
                  : confirmDelete.paneInfo.isOnlyPaneInSpace
                    ? `${confirmDelete.title} (${confirmDelete.address}) is the last pane in ${confirmDelete.paneInfo.spaceName}. Closing it also closes the space.`
                    : `Closes ${confirmDelete.title} (${confirmDelete.address}) and ends its running process.`}
            </div>
          </div>
          <div className="alert-actions">
            <button
              type="button"
              className="alert-action cancel"
              autoFocus
              disabled={deleting}
              onClick={() => setConfirmDelete(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="alert-action destructive"
              disabled={deleting}
              onClick={() => void executeDelete()}
            >
              {deleting
                ? "Closing…"
                : confirmDelete.kind === "rm-terminal"
                  ? "Remove"
                  : confirmDelete.kind === "space"
                    ? "Close space"
                    : confirmDelete.paneInfo.isOnlyPaneInSpace
                      ? "Close both"
                      : "Close pane"}
            </button>
          </div>
        </div>
      </div>
    )}
    <PushPanel
      open={pushOpen}
      status={pushStatus}
      browserSubscribed={browserSubscribed}
      publicUrl={me?.bridge.base_url}
      onClose={closePush}
      onUpdated={(next, subscribed) => {
        setPushStatus(next);
        setBrowserSubscribed(subscribed);
      }}
    />
    </>
  );
}
