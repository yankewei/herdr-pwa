import { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
} from "./api";
import { buildPaneMap, groupTerminalsByProject } from "./grouping";
import { haptic, runViewTransition, setAppBadge, type BeforeInstallPromptEvent } from "./native";
import { getBrowserSubscription } from "./push";
import PushPanel from "./PushPanel";
import SpacePaneSheet, { type SheetTarget } from "./SpacePaneSheet";
import TerminalView from "./TerminalView";
import type {
  AppSpacesResponse,
  MachineInfo,
  MeResponse,
  PaneInfo,
  PushStatusResponse,
  TemplateInfo,
  TerminalRecord,
} from "./types";
import AppHeader from "./app/AppHeader";
import DeleteConfirmDialog, { type DeleteTarget } from "./app/DeleteConfirmDialog";
import { detectDeviceName, sortBlockedTerminals, terminalsToMap, type TerminalFilter } from "./app/events";
import { BootScreen, PairScreen } from "./app/PairScreen";
import {
  PAIR_PATH,
  buildPaneAddressMap,
  listPath,
  parseRoute,
  resolveTerminalAddress,
  routeUrl,
  terminalRouteKey,
  type AppRoute,
} from "./app/router";
import TerminalGroupCard from "./app/TerminalGroupCard";
import { useEventStream } from "./app/useEventStream";
import { usePullToRefresh } from "./app/usePullToRefresh";

export default function App() {
  const initialRouteRef = useRef<AppRoute | null>(null);
  if (initialRouteRef.current === null) {
    initialRouteRef.current = parseRoute(location.pathname, location.search);
  }
  const [route, setRoute] = useState<AppRoute>(() => initialRouteRef.current!);
  const [phase, setPhase] = useState<"boot" | "pair" | "app">("boot");
  const [me, setMe] = useState<MeResponse | null>(null);
  const [terminals, setTerminals] = useState<Record<string, TerminalRecord>>({});
  const [terminalsLoaded, setTerminalsLoaded] = useState(false);
  const [connected, setConnected] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [code, setCode] = useState(() =>
    initialRouteRef.current?.kind === "pair" ? (initialRouteRef.current.code ?? "") : "",
  );
  const [pairing, setPairing] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [filter, setFilter] = useState<TerminalFilter>(() =>
    initialRouteRef.current?.kind === "list" ? initialRouteRef.current.filter : "all",
  );
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [collapsedOverrides, setCollapsedOverrides] = useState<Record<string, boolean>>({});
  const [pushStatus, setPushStatus] = useState<PushStatusResponse | null>(null);
  const [browserSubscribed, setBrowserSubscribed] = useState(false);
  const [appSpaces, setAppSpaces] = useState<AppSpacesResponse | null>(null);
  const [appSpacesLoaded, setAppSpacesLoaded] = useState(false);
  const [templates, setTemplates] = useState<TemplateInfo[]>([]);
  const [machines, setMachines] = useState<MachineInfo[]>([]);
  const [sheetTarget, setSheetTarget] = useState<SheetTarget | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<DeleteTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const appSpacesTimerRef = useRef<number | null>(null);
  const autoPairAttempted = useRef(false);
  const pendingTerminal = useRef<string | null>(null);
  const postPairRouteRef = useRef<AppRoute | null>(null);
  const listRef = useRef<HTMLElement | null>(null);
  const pullContentRef = useRef<HTMLDivElement | null>(null);
  const pullIndicatorRef = useRef<HTMLDivElement | null>(null);
  const closingPushRef = useRef(false);
  const routeRef = useRef(route);
  routeRef.current = route;
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const paneMapRef = useRef<Record<string, PaneInfo>>({});

  const openTerminal = useCallback((address: string) => {
    haptic(8);
    const key = terminalRouteKey(address, paneMapRef.current);
    const next: AppRoute = { kind: "terminal", key };
    runViewTransition(() => {
      if (routeRef.current.kind === "push") {
        history.replaceState(null, "", listPath(filterRef.current));
      }
      history.pushState({ herdrRoute: "terminal" }, "", routeUrl(next));
      setRoute(next);
    }, "forward");
  }, []);

  const closeTerminal = useCallback(() => {
    const state = history.state as { herdrRoute?: string } | null;
    if (state?.herdrRoute === "terminal") {
      history.back();
    } else {
      const next: AppRoute = { kind: "list", filter: filterRef.current };
      history.replaceState(null, "", routeUrl(next));
      runViewTransition(() => setRoute(next), "back");
    }
  }, []);

  const switchTerminal = useCallback((address: string) => {
    haptic(8);
    const key = terminalRouteKey(address, paneMapRef.current);
    const next: AppRoute = { kind: "terminal", key };
    history.replaceState(history.state, "", routeUrl(next));
    setRoute(next);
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

  const pairWithCode = useCallback(
    async (rawCode: string) => {
      const trimmed = rawCode.trim();
      if (!trimmed) return;
      setPairing(true);
      setPairError(null);
      try {
        await pairDevice(trimmed, detectDeviceName());
        await loadMe();
      } catch (err) {
        setPairError(describeError(err));
        setPhase("pair");
      } finally {
        setPairing(false);
      }
    },
    [loadMe],
  );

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
      closingPushRef.current = false;
      setPhase("pair");
      setMe(null);
      setSheetTarget(null);
      setConfirmDelete(null);
      setAppSpaces(null);
      setAppSpacesLoaded(false);
    };
    window.addEventListener("herdr-unauthorized", onUnauthorized);
    return () => window.removeEventListener("herdr-unauthorized", onUnauthorized);
  }, []);

  useEffect(() => {
    void loadMe();
  }, [loadMe]);

  useEffect(() => {
    if (phase !== "pair" || route.kind !== "pair" || !route.code || autoPairAttempted.current) return;
    autoPairAttempted.current = true;
    setCode(route.code.toUpperCase());
    void pairWithCode(route.code);
  }, [phase, route, pairWithCode]);

  useEffect(() => {
    const onPopState = () => {
      closingPushRef.current = false;
      const next = parseRoute(location.pathname, location.search);
      const prevKind = routeRef.current.kind;
      if (next.kind === "list") setFilter(next.filter);
      const apply = () => setRoute(next);
      if ((prevKind === "terminal") !== (next.kind === "terminal")) {
        runViewTransition(apply, next.kind === "terminal" ? "forward" : "back");
      } else {
        apply();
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
    const next: AppRoute = { kind: "push" };
    history.pushState({ herdrRoute: "push" }, "", routeUrl(next));
    setRoute(next);
    void loadPushState();
  }, [loadPushState]);

  const closePush = useCallback(() => {
    if (closingPushRef.current) return;
    const state = history.state as { herdrRoute?: string } | null;
    if (state?.herdrRoute === "push") {
      closingPushRef.current = true;
      history.back();
    } else {
      const next: AppRoute = { kind: "list", filter: filterRef.current };
      history.replaceState(null, "", routeUrl(next));
      setRoute(next);
    }
  }, []);

  const loadAppSpaces = useCallback(async () => {
    try {
      const next = await getAppSpaces();
      setAppSpaces(next);
    } catch {
      // Non-fatal: desktop app may not be running.
    } finally {
      setAppSpacesLoaded(true);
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
      setAppSpaces(null);
      setAppSpacesLoaded(false);
      setSheetTarget(null);
      setConfirmDelete(null);
    }
  }, [phase, loadPushState, loadAppSpaces]);

  useEffect(() => {
    if (phase === "pair") {
      if (route.kind !== "pair") {
        postPairRouteRef.current = route;
        history.replaceState(null, "", PAIR_PATH);
        setRoute({ kind: "pair" });
      }
      return;
    }
    if (phase === "app" && route.kind === "pair") {
      const next = postPairRouteRef.current ?? { kind: "list", filter: filterRef.current };
      postPairRouteRef.current = null;
      if (next.kind === "list") setFilter(next.filter);
      history.replaceState(null, "", routeUrl(next));
      setRoute(next);
    }
  }, [phase, route]);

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
      setTerminals(terminalsToMap(result.terminals ?? []));
      setListError(null);
    } catch (err) {
      setListError(describeError(err));
    } finally {
      setRefreshing(false);
      setTerminalsLoaded(true);
    }
  }, [loadAppSpaces, loadCoreCatalog]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  usePullToRefresh({
    active: phase === "app",
    listRef,
    pullContentRef,
    pullIndicatorRef,
    refreshRef,
  });

  const handleTerminalSnapshot = useCallback(() => setTerminalsLoaded(true), []);

  useEventStream({
    active: phase === "app",
    setTerminals,
    setConnected,
    setListError,
    scheduleLoadAppSpaces,
    onSnapshot: handleTerminalSnapshot,
  });

  const submitPair = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!code.trim() || pairing) return;
    await pairWithCode(code);
  };

  const allList = useMemo(() => Object.values(terminals), [terminals]);
  const spaces = useMemo(() => appSpaces?.spaces ?? [], [appSpaces]);
  const paneMap = useMemo(() => buildPaneMap(spaces), [spaces]);
  paneMapRef.current = paneMap;
  const paneAddressByPaneId = useMemo(() => buildPaneAddressMap(paneMap), [paneMap]);
  const routeTerminalAddress = useMemo(
    () => (route.kind === "terminal" ? resolveTerminalAddress(route.key, terminals, paneAddressByPaneId) : null),
    [route, terminals, paneAddressByPaneId],
  );
  const pushOpen = route.kind === "push";
  const groups = useMemo(
    () =>
      groupTerminalsByProject(terminals, {
        liveOnly: filter === "live",
        blockedOnly: filter === "blocked",
        spaces,
      }),
    [terminals, filter, spaces],
  );
  const current = routeTerminalAddress ? terminals[routeTerminalAddress] : undefined;
  const liveCount = useMemo(() => allList.filter((t) => t.state === "live").length, [allList]);
  const finishedCount = allList.length - liveCount;
  const blockedList = useMemo(() => sortBlockedTerminals(allList), [allList]);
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

  const changeFilter = useCallback((nextFilter: TerminalFilter) => {
    setFilter(nextFilter);
    if (routeRef.current.kind === "list") {
      const next: AppRoute = { kind: "list", filter: nextFilter };
      history.replaceState(history.state, "", routeUrl(next));
      setRoute(next);
    }
  }, []);

  useEffect(() => {
    const target = pendingTerminal.current;
    if (target && terminals[target]) {
      pendingTerminal.current = null;
      openTerminal(target);
    }
  }, [terminals, openTerminal]);

  useEffect(() => {
    if (phase !== "app" || route.kind !== "terminal") return;
    if (!routeTerminalAddress) {
      if (terminalsLoaded && appSpacesLoaded && appSpaces !== null) {
        const next: AppRoute = { kind: "list", filter: filterRef.current };
        history.replaceState(null, "", routeUrl(next));
        runViewTransition(() => setRoute(next), "back");
      }
      return;
    }
    const info = paneMap[routeTerminalAddress];
    if (info && route.key !== info.paneId) {
      const next: AppRoute = { kind: "terminal", key: info.paneId };
      history.replaceState(history.state, "", routeUrl(next));
      setRoute(next);
    }
  }, [phase, route, routeTerminalAddress, terminalsLoaded, appSpacesLoaded, appSpaces, paneMap]);

  if (phase === "boot") {
    return <BootScreen />;
  }

  if (phase === "pair") {
    return (
      <PairScreen
        code={code}
        pairing={pairing}
        pairError={pairError}
        onCodeChange={setCode}
        onSubmit={(e) => void submitPair(e)}
      />
    );
  }

  const appAvailable = Boolean(appSpaces?.available);

  return (
    <>
      <div
        className="app-shell"
        aria-hidden={current || pushOpen || sheetTarget || confirmDelete ? true : undefined}
        inert={current || pushOpen || sheetTarget || confirmDelete ? true : undefined}
      >
        <AppHeader
          connected={connected}
          me={me}
          canInstall={Boolean(installPrompt)}
          pushActive={Boolean(pushStatus?.subscribed && browserSubscribed)}
          refreshing={refreshing}
          appAvailable={appAvailable}
          onInstall={() => void promptInstall()}
          onOpenPush={openPush}
          onRefresh={() => void refresh()}
          onNewTarget={() => setSheetTarget({ kind: appAvailable ? "space" : "terminal" })}
        />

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
                  {groups.length}{" "}
                  {groups.length === 1 ? (appAvailable ? "space" : "project") : appAvailable ? "spaces" : "projects"} ·{" "}
                  {liveCount} live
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
                        changeFilter("blocked");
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
                        changeFilter("live");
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
                      changeFilter("all");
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
                  {appAvailable ? (
                    "Create a new space to start a shell or coding agent."
                  ) : (
                    <>
                      Start a program or agent on your computer:
                      <br />
                      <code>hc run --bg --name dev</code>
                    </>
                  )}
                </p>
                {appAvailable && (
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
                <button type="button" className="ghost empty-action" onClick={() => changeFilter("all")}>
                  Show all ({allList.length})
                </button>
              </div>
            )}

            {allList.length > 0 && groups.length === 0 && filter === "blocked" && (
              <div className="empty-state">
                <div className="empty-icon">›_</div>
                <h2>All caught up</h2>
                <p className="muted">No terminals are waiting for input right now.</p>
                <button type="button" className="ghost empty-action" onClick={() => changeFilter("all")}>
                  Show all ({allList.length})
                </button>
              </div>
            )}

            {groups.map((group) => (
              <TerminalGroupCard
                key={group.key}
                group={group}
                filter={filter}
                liveCount={liveCount}
                collapsedOverride={collapsedOverrides[group.key]}
                appAvailable={appAvailable}
                onToggleGroup={toggleGroup}
                onOpenTerminal={openTerminal}
                onOpenSheet={setSheetTarget}
                onRequestDelete={setConfirmDelete}
              />
            ))}
          </div>
        </main>
      </div>

      {current && (
        <div className="terminal-layer" inert={pushOpen ? true : undefined} aria-hidden={pushOpen ? true : undefined}>
          <TerminalView
            key={current.address}
            terminal={current}
            paneInfo={appAvailable ? paneMap[current.address] : undefined}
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
        appAvailable={appAvailable}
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
        <DeleteConfirmDialog
          target={confirmDelete}
          deleting={deleting}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => void executeDelete()}
        />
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
