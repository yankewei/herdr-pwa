export interface StatusInfo {
  state: string;
  kind?: string;
  progress?: number;
  app?: string;
  title?: string;
  msg?: string;
}

export interface ForegroundInfo {
  pid: number;
  name: string;
  argv: string[];
  cwd?: string | null;
}

export interface TerminalRecord {
  address: string;
  name?: string | null;
  title?: string;
  labels?: Record<string, string>;
  cwd?: string;
  argv?: string[];
  state: "live" | "finished" | string;
  status?: StatusInfo | null;
  records?: Record<string, StatusInfo>;
  status_ms?: number | null;
  reported?: boolean;
  keep?: boolean;
  parent?: string | null;
  template?: string | null;
  exit_code?: number | null;
  signal?: number | null;
  reason?: string | null;
  finished_ms?: number | null;
  created_ms?: number;
  cols?: number;
  rows?: number;
  turn?: number;
  printed?: number;
  foreground?: ForegroundInfo | null;
}

export interface DeviceView {
  id: string;
  name: string;
  created_ms: number;
  last_seen_ms: number;
  expires_ms?: number | null;
}

export interface MeResponse {
  authenticated: boolean;
  device: DeviceView;
  bridge: { version: string; base_url: string; uptime_s: number };
}

export interface ApiErrorBody {
  kind: string;
  message: string;
  hint?: string;
}

export interface PushPrefs {
  blocked: boolean;
  done: boolean;
  error: boolean;
  finished: boolean;
  include_body: boolean;
}

export interface PushStatusResponse {
  public_key: string;
  subscribed: boolean;
  endpoints: string[];
  prefs: PushPrefs;
}

export interface PushTestResponse {
  sent: number;
  failed: number;
  pruned: number;
  errors?: string[];
}

export interface AppPaneTerminal {
  terminal: string;
  pane: string;
  status?: string | null;
  app?: string | null;
  name?: string | null;
}

export interface AppTab {
  id: string;
  name: string;
  active?: boolean;
  settled?: boolean;
  terminals: AppPaneTerminal[];
}

export interface AppSpace {
  id: string;
  name: string;
  folder?: string | null;
  machine?: string | null;
  active?: boolean;
  tabs: AppTab[];
}

export interface AppRecentFolder {
  name?: string;
  folder: string;
}

export interface AgentPreset {
  key: string;
  label: string;
  argv: string[];
  installed: boolean;
}

export interface AppSpacesResponse {
  available: boolean;
  spaces: AppSpace[];
  recent: AppRecentFolder[];
  agents: AgentPreset[];
}

export interface PaneInfo {
  paneId: string;
  tabId: string;
  tabName?: string;
  spaceId: string;
  spaceName: string;
  spaceFolder?: string | null;
  spaceMachine?: string | null;
  isOnlyPaneInSpace: boolean;
}

export interface SpaceCreateResult {
  space?: string;
  tab?: string;
  pane?: string;
  terminal?: string;
}

export interface PaneCreateResult {
  space?: string;
  tab?: string;
  pane?: string;
  terminal?: string;
}

export interface TemplateInfo {
  name: string;
  description: string;
  command: string;
  error?: string | null;
}

export interface MachineInfo {
  name: string;
  target: string;
  id: string;
  host: string;
  version: string;
  session?: string | null;
  temporary?: boolean;
  via?: boolean;
}

export interface PutResult {
  path: string;
  bytes: number;
}

export interface RunResult {
  address: string;
  name?: string | null;
  cwd?: string;
  state?: string;
}

/** Event notification params as delivered by herdr-core. */
export interface EventParams {
  seq: number;
  type: string;
  terminal?: string;
  machine?: string;
  data?: Record<string, unknown>;
}

export function effectiveStatus(t: TerminalRecord): StatusInfo | null {
  if (t.status) return t.status;
  if (t.records) {
    for (const status of Object.values(t.records)) {
      if (status?.state === "blocked") return status;
    }
  }
  return null;
}

export type BadgeTone = "working" | "blocked" | "done" | "error" | "idle" | "live" | "finished";

export function statusBadge(t: TerminalRecord): { word: string; tone: BadgeTone } {
  if (t.state === "finished") {
    if (t.reason === "killed") return { word: "killed", tone: "error" };
    if (t.exit_code != null) return { word: t.exit_code === 0 ? "exited" : `exit ${t.exit_code}`, tone: t.exit_code === 0 ? "done" : "error" };
    if (t.signal != null) return { word: `signal ${t.signal}`, tone: "error" };
    return { word: t.reason || "finished", tone: "finished" };
  }
  const status = effectiveStatus(t);
  if (!status) return { word: "live", tone: "live" };
  switch (status.state) {
    case "working":
      return { word: status.progress != null ? `working ${status.progress}%` : "working", tone: "working" };
    case "blocked":
      return { word: status.kind ? `blocked · ${status.kind}` : "blocked", tone: "blocked" };
    case "done":
      return { word: "done", tone: "done" };
    case "error":
      return { word: "error", tone: "error" };
    case "idle":
      return { word: "idle", tone: "idle" };
    default:
      return { word: status.state, tone: "idle" };
  }
}

export function terminalTitle(t: TerminalRecord): string {
  if (t.name) return t.name;
  if (t.title) return t.title;
  const base = t.cwd?.split("/").filter(Boolean).pop();
  if (base) return base;
  return t.address;
}

export function terminalSubtitle(t: TerminalRecord): string {
  const statusMsg = effectiveStatus(t)?.msg?.trim();
  if (statusMsg) return statusMsg;
  if (t.name && t.title) return t.title;
  const fg = t.foreground?.name;
  if (fg) return fg;
  if (t.argv?.length) return t.argv.join(" ");
  return t.cwd || "";
}
