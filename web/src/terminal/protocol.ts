export const DATA = 0;
export const CREDIT = 1;
export const CLOSE = 2;
export const RESIZE = 3;
export const FOCUS = 4;
export const SIZE_CONTROL = 7;

export const LIGHT_THEME = {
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

export const DARK_THEME = {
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

export const SPECIAL_KEYS: readonly { label: string; bytes: string }[] = [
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

export const SEARCH_DECORATIONS = {
  matchBackground: "#f59e0b55",
  matchOverviewRuler: "#f59e0b",
  activeMatchBackground: "#d97706cc",
  activeMatchBorder: "#b45309",
  activeMatchColorOverviewRuler: "#d97706",
};

export interface OverlayState {
  title: string;
  detail?: string;
  retry?: boolean;
}

export interface TextMatchRange {
  start: number;
  end: number;
}

export function u16le(view: Uint8Array, offset: number): number {
  return view[offset] | (view[offset + 1] << 8);
}

export function u32le(value: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

export function encodeFrame(kind: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const frame = new Uint8Array(1 + payload.length);
  frame[0] = kind;
  frame.set(payload, 1);
  return frame;
}

export function decodeFrame(data: Uint8Array): { kind: number; payload: Uint8Array } | null {
  if (data.length === 0) return null;
  return { kind: data[0], payload: data.subarray(1) };
}

export function encodeResizePayload(cols: number, rows: number): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(4);
  const view = new DataView(payload.buffer);
  view.setUint16(0, cols, true);
  view.setUint16(2, rows, true);
  return payload;
}

export function isProcessExit(reason?: string | null, exitCode?: number | null, signal?: number | null): boolean {
  return reason === "exited" || (reason == null && exitCode != null && signal == null);
}

export function isRecoverableCloseReason(reason: string): boolean {
  return reason === "lost" || reason === "signaled" || reason === "holder_lost" || reason === "size_control_lost";
}

export function closeMessage(info: { reason?: string; exit_code?: number | null; signal?: number | null }): string {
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

export function findTextMatches(text: string, query: string, limit = 500): TextMatchRange[] {
  if (!text || !query) return [];
  const q = query.toLowerCase();
  const hay = text.toLowerCase();
  const out: TextMatchRange[] = [];
  let pos = 0;
  while (out.length < limit) {
    const idx = hay.indexOf(q, pos);
    if (idx === -1) break;
    out.push({ start: idx, end: idx + q.length });
    pos = idx + Math.max(1, q.length);
  }
  return out;
}

export function colorSchemeQuery(): MediaQueryList | null {
  return typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia("(prefers-color-scheme: dark)")
    : null;
}
