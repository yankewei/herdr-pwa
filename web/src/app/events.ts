import { statusBadge, type EventParams, type TerminalRecord } from "../types";

export type TerminalFilter = "all" | "live" | "blocked";

export function detectDeviceName(ua: string = typeof navigator !== "undefined" ? navigator.userAgent : ""): string {
  if (/iPhone/i.test(ua)) return "iPhone";
  if (/iPad/i.test(ua)) return "iPad";
  if (/Android/i.test(ua)) return "Android";
  if (/Macintosh/i.test(ua)) return "Mac";
  if (/Windows/i.test(ua)) return "Windows";
  return "Phone";
}

export function bridgeHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

export function readInitialFilter(): TerminalFilter {
  if (typeof location === "undefined") return "all";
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

export function terminalsToMap(list: TerminalRecord[]): Record<string, TerminalRecord> {
  const next: Record<string, TerminalRecord> = {};
  for (const t of list) next[t.address] = t;
  return next;
}

export function sortBlockedTerminals(terminals: TerminalRecord[]): TerminalRecord[] {
  return terminals
    .filter((t) => t.state === "live" && statusBadge(t).tone === "blocked")
    .sort((a, b) => (a.status_ms ?? 0) - (b.status_ms ?? 0) || a.address.localeCompare(b.address));
}

export function eventAffectsSpaces(type: string): boolean {
  return (
    type === "created" ||
    type === "restarted" ||
    type === "removed" ||
    type === "finished" ||
    type === "labels"
  );
}

export function applyEvent(map: Record<string, TerminalRecord>, params: EventParams): Record<string, TerminalRecord> {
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
