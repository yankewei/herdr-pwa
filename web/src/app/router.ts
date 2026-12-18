import type { PaneInfo, TerminalRecord } from "../types";
import type { TerminalFilter } from "./events";

export type AppRoute =
  | { kind: "list"; filter: TerminalFilter }
  | { kind: "pair"; code?: string }
  | { kind: "push" }
  | { kind: "terminal"; key: string };

export const PAIR_PATH = "/pair";
export const PUSH_PATH = "/push";

export function pairPath(code?: string): string {
  const trimmed = code?.trim();
  return trimmed ? `${PAIR_PATH}?code=${encodeURIComponent(trimmed)}` : PAIR_PATH;
}

export function listPath(filter: TerminalFilter = "all"): string {
  return filter === "all" ? "/" : `/?filter=${filter}`;
}

export function terminalPath(key: string): string {
  return `/terminal/${encodeURIComponent(key)}`;
}

export function routeUrl(route: AppRoute): string {
  switch (route.kind) {
    case "list":
      return listPath(route.filter);
    case "pair":
      return pairPath(route.code);
    case "push":
      return PUSH_PATH;
    case "terminal":
      return terminalPath(route.key);
  }
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function parseRoute(pathname: string, search: string): AppRoute {
  const params = new URLSearchParams(search);
  const rawFilter = params.get("filter");
  const filter: TerminalFilter = rawFilter === "live" || rawFilter === "blocked" ? rawFilter : "all";
  const segments = pathname.split("/").filter(Boolean);

  if (segments[0] === "terminal" && segments[1]) {
    return { kind: "terminal", key: decodeSegment(segments[1]) };
  }
  if (segments.length === 1 && segments[0] === "pair") {
    const code = params.get("code")?.trim() || undefined;
    return code ? { kind: "pair", code } : { kind: "pair" };
  }
  if (segments.length === 1 && segments[0] === "push") {
    return { kind: "push" };
  }
  return { kind: "list", filter };
}

/** Reverse pane-info lookup: pane id -> terminal address. */
export function buildPaneAddressMap(paneMap: Record<string, PaneInfo>): Map<string, string> {
  const out = new Map<string, string>();
  for (const [address, info] of Object.entries(paneMap)) {
    if (info.paneId) out.set(info.paneId, address);
  }
  return out;
}

/**
 * URL key for a terminal: its Herdr pane id when known, otherwise the terminal
 * address so headless terminals without a pane still have a stable deep link.
 */
export function terminalRouteKey(address: string, paneMap: Record<string, PaneInfo>): string {
  const info = Object.hasOwn(paneMap, address) ? paneMap[address] : undefined;
  return info?.paneId || address;
}

export function resolveTerminalAddress(
  key: string,
  terminals: Record<string, TerminalRecord>,
  paneAddressByPaneId: Map<string, string>,
): string | null {
  const viaPane = paneAddressByPaneId.get(key);
  if (viaPane) return Object.hasOwn(terminals, viaPane) ? viaPane : null;
  return Object.hasOwn(terminals, key) ? key : null;
}
