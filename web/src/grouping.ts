import { statusBadge, type TerminalRecord } from "./types";

export interface GroupedTerminal {
  terminal: TerminalRecord;
  tab?: string;
  cwdHint: string | null;
}

export interface ProjectGroup {
  key: string;
  name: string;
  machine: string | null;
  path: string | null;
  terminals: GroupedTerminal[];
  liveCount: number;
  finishedCount: number;
  blockedCount: number;
  workingCount: number;
  hasMultipleTabs: boolean;
}

export function terminalMachine(address: string): string | null {
  const slash = address.indexOf("/");
  if (slash <= 0) return null;
  return address.slice(0, slash);
}

export function parseWhereLabel(where?: string): { project: string; tab?: string } | null {
  if (!where) return null;
  const trimmed = where.trim();
  if (!trimmed) return null;
  const sep = trimmed.lastIndexOf(" / ");
  if (sep > 0) {
    const project = trimmed.slice(0, sep).trim();
    const tab = trimmed.slice(sep + 3).trim() || undefined;
    if (project) return { project, tab };
  }
  return { project: trimmed };
}

const HOME_DIR_RE = /^(?:\/(?:Users|home)\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)$/;
const HOME_PREFIX_RE = /^(?:\/(?:Users|home)\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[/\\]|$)/;

export function pathToProjectName(path?: string | null): string | null {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  if (trimmed === "/" || trimmed === "~") return trimmed;
  const clean = trimmed.replace(/[/\\]+$/, "");
  if (!clean) return "/";
  if (HOME_DIR_RE.test(clean)) return "~";
  const seg = clean.split(/[/\\]/).filter(Boolean).pop();
  return seg || "/";
}

export function shortenPath(path?: string | null): string | null {
  if (!path) return null;
  const trimmed = path.trim();
  if (!trimmed) return null;
  const clean = trimmed.length > 1 ? trimmed.replace(/[/\\]+$/, "") : trimmed;
  if (HOME_DIR_RE.test(clean)) return "~";
  if (HOME_PREFIX_RE.test(clean)) {
    return clean.replace(HOME_PREFIX_RE, "~").replace(/\\/g, "/");
  }
  return clean;
}

export function visibleLabels(t: TerminalRecord, projectName: string): [string, string][] {
  const entries = Object.entries(t.labels ?? {});
  return entries.filter(([k, v]) => {
    if (k.startsWith("herdr.") || k === "where") return false;
    if (k === "project" && v.trim() === projectName) return false;
    return true;
  });
}

const LEADING_EMOJI_RE =
  /^(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}(?=\uFE0F)|\p{Emoji_Modifier_Base}(?=\p{Emoji_Modifier}))\uFE0F?[\p{Emoji_Modifier}\u{E0020}-\u{E007F}]*(?:\u200D\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?)*)/u;

export function projectAvatar(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const emoji = LEADING_EMOJI_RE.exec(trimmed)?.[0];
  if (emoji) return emoji;
  if (trimmed === "~" || trimmed === "/") return trimmed;
  return Array.from(trimmed)[0]?.toUpperCase() ?? "?";
}

export function projectToneIndex(name: string): number {
  let hash = 0;
  for (let i = 0; i < name.length; i++) {
    hash = (hash * 31 + name.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 6;
}

function resolveProject(
  t: TerminalRecord,
  all: Record<string, TerminalRecord>,
): { name: string; machine: string | null; tab?: string } {
  const machine = terminalMachine(t.address);

  const parsedWhere = parseWhereLabel(t.labels?.where);
  if (parsedWhere) {
    return { name: parsedWhere.project, machine, tab: parsedWhere.tab };
  }

  const labelProject = t.labels?.project?.trim();
  if (labelProject) {
    return { name: labelProject, machine };
  }

  // Sub-agents started via `hc run` inherit their parent's project when they have no `where` label.
  const visited = new Set<string>([t.address]);
  let parentAddr = t.parent ?? null;
  while (parentAddr && !visited.has(parentAddr)) {
    visited.add(parentAddr);
    const parent = all[parentAddr];
    if (!parent) break;
    const parentWhere = parseWhereLabel(parent.labels?.where);
    if (parentWhere) {
      return { name: parentWhere.project, machine, tab: parentWhere.tab };
    }
    const parentLabel = parent.labels?.project?.trim();
    if (parentLabel) {
      return { name: parentLabel, machine };
    }
    parentAddr = parent.parent ?? null;
  }

  const fromPath = pathToProjectName(t.foreground?.cwd) ?? pathToProjectName(t.cwd);
  if (fromPath) {
    return { name: fromPath, machine };
  }

  return { name: "Other", machine };
}

function pickGroupPath(terminals: TerminalRecord[], projectName: string): string | null {
  const candidates = terminals.filter((t) => t.state === "live");
  const pool = candidates.length > 0 ? candidates : terminals;
  const counts = new Map<string, number>();
  for (const t of pool) {
    const p = shortenPath(t.foreground?.cwd ?? t.cwd);
    if (!p) continue;
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = -1;
  let bestMatchesName = false;
  for (const [path, count] of counts) {
    const matchesName = pathToProjectName(path) === projectName;
    if (
      count > bestCount ||
      (count === bestCount && matchesName && !bestMatchesName) ||
      (count === bestCount && matchesName === bestMatchesName && best && path.length < best.length)
    ) {
      best = path;
      bestCount = count;
      bestMatchesName = matchesName;
    }
  }
  return best;
}

export function groupTerminalsByProject(
  map: Record<string, TerminalRecord>,
  options?: { liveOnly?: boolean; blockedOnly?: boolean },
): ProjectGroup[] {
  const liveOnly = options?.liveOnly ?? false;
  const blockedOnly = options?.blockedOnly ?? false;
  const buckets = new Map<
    string,
    {
      key: string;
      name: string;
      machine: string | null;
      items: { terminal: TerminalRecord; tab?: string }[];
    }
  >();

  for (const t of Object.values(map)) {
    if (liveOnly && t.state !== "live") continue;
    if (blockedOnly && statusBadge(t).tone !== "blocked") continue;
    const resolved = resolveProject(t, map);
    const key = `${resolved.machine ?? ""}\0${resolved.name}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { key, name: resolved.name, machine: resolved.machine, items: [] };
      buckets.set(key, bucket);
    }
    bucket.items.push({ terminal: t, tab: resolved.tab });
  }

  const groups: ProjectGroup[] = [];
  for (const bucket of buckets.values()) {
    bucket.items.sort((a, b) => {
      const liveDiff = Number(b.terminal.state === "live") - Number(a.terminal.state === "live");
      if (liveDiff !== 0) return liveDiff;
      const blockedDiff =
        Number(statusBadge(b.terminal).tone === "blocked") - Number(statusBadge(a.terminal).tone === "blocked");
      if (blockedDiff !== 0) return blockedDiff;
      return a.terminal.address.localeCompare(b.terminal.address, undefined, { numeric: true });
    });

    const path = pickGroupPath(
      bucket.items.map((item) => item.terminal),
      bucket.name,
    );
    const distinctTabs = new Set(bucket.items.map((item) => item.tab).filter(Boolean));
    let liveCount = 0;
    let finishedCount = 0;
    let blockedCount = 0;
    let workingCount = 0;

    const terminals: GroupedTerminal[] = bucket.items.map(({ terminal, tab }) => {
      const badge = statusBadge(terminal);
      if (terminal.state === "live") liveCount += 1;
      else finishedCount += 1;
      if (badge.tone === "blocked") blockedCount += 1;
      if (badge.tone === "working") workingCount += 1;
      const shortCwd = shortenPath(terminal.foreground?.cwd ?? terminal.cwd);
      const cwdHint = shortCwd && shortCwd !== path ? shortCwd : null;
      return { terminal, tab, cwdHint };
    });

    groups.push({
      key: bucket.key,
      name: bucket.name,
      machine: bucket.machine,
      path,
      terminals,
      liveCount,
      finishedCount,
      blockedCount,
      workingCount,
      hasMultipleTabs: distinctTabs.size > 1,
    });
  }

  groups.sort((a, b) => {
    const aLive = a.liveCount > 0 ? 1 : 0;
    const bLive = b.liveCount > 0 ? 1 : 0;
    if (aLive !== bLive) return bLive - aLive;

    if (aLive > 0) {
      const aBlocked = a.blockedCount > 0 ? 1 : 0;
      const bBlocked = b.blockedCount > 0 ? 1 : 0;
      if (aBlocked !== bBlocked) return bBlocked - aBlocked;
    }

    const aRemote = a.machine ? 1 : 0;
    const bRemote = b.machine ? 1 : 0;
    if (aRemote !== bRemote) return aRemote - bRemote;
    if (a.machine && b.machine && a.machine !== b.machine) {
      return a.machine.localeCompare(b.machine, undefined, { numeric: true, sensitivity: "base" });
    }

    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });

  return groups;
}
