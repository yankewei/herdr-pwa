import { effectiveStatus, type TerminalRecord } from "./types";

export interface AgentIconSpec {
  key: string;
  label: string;
  src: string;
  tint: boolean;
  isAgent: boolean;
  darkTile?: boolean;
  color?: string;
}

const REGISTRY: Record<string, Omit<AgentIconSpec, "key" | "src">> = {
  claude: { label: "Claude Code", tint: false, isAgent: true },
  codex: { label: "Codex", tint: false, isAgent: true },
  antigravity: { label: "Antigravity", tint: false, isAgent: true },
  opencode: { label: "OpenCode", tint: true, isAgent: true, color: "#0f172a" },
  pi: { label: "Pi", tint: true, isAgent: true, color: "#0f172a" },
  cursor: { label: "Cursor", tint: true, isAgent: true, color: "#0f172a" },
  copilot: { label: "GitHub Copilot", tint: true, isAgent: true, color: "#0f172a" },
  amp: { label: "Amp", tint: false, isAgent: true },
  gemini: { label: "Gemini", tint: true, isAgent: true, color: "#4f46e5" },
  grok: { label: "Grok", tint: true, isAgent: true, color: "#0f172a" },
  crush: { label: "Crush", tint: false, isAgent: true },
  "dsh-tui": { label: "DeepSeek", tint: true, isAgent: true, color: "#2563eb" },
  goose: { label: "Goose", tint: true, isAgent: true, color: "#0f172a" },
  hermes: { label: "Hermes", tint: true, isAgent: true, color: "#0f172a" },
  kimi: { label: "Kimi", tint: false, isAgent: true, darkTile: true },
  kiro: { label: "Kiro", tint: false, isAgent: true },
  omp: { label: "oh-my-pi", tint: true, isAgent: true, color: "#0f172a" },
  pig: { label: "PiG", tint: false, isAgent: true },
  qoder: { label: "Qoder", tint: true, isAgent: true, color: "#0f172a" },
  agent: { label: "Agent", tint: true, isAgent: true, color: "#0f766e" },
  shell: { label: "Terminal", tint: true, isAgent: false, color: "#64748b" },
};

const ALIASES: Record<string, string> = {
  claude: "claude",
  "claude-code": "claude",
  "claude code": "claude",
  codex: "codex",
  "openai-codex": "codex",
  antigravity: "antigravity",
  agy: "antigravity",
  opencode: "opencode",
  "open-code": "opencode",
  pi: "pi",
  "pi-coding-agent": "pi",
  cursor: "cursor",
  "cursor-agent": "cursor",
  agent: "cursor",
  copilot: "copilot",
  "github-copilot": "copilot",
  "github copilot": "copilot",
  amp: "amp",
  gemini: "gemini",
  "gemini-cli": "gemini",
  grok: "grok",
  crush: "crush",
  "dsh-tui": "dsh-tui",
  dsh: "dsh-tui",
  deepseek: "dsh-tui",
  "deepseek harness": "dsh-tui",
  goose: "goose",
  hermes: "hermes",
  "hermes-agent": "hermes",
  kimi: "kimi",
  "kimi-cli": "kimi",
  kiro: "kiro",
  "kiro-cli": "kiro",
  omp: "omp",
  "oh-my-pi": "omp",
  pig: "pig",
  qoder: "qoder",
  qodercli: "qoder",
};

export function resolveAgentIconByKey(key: string): AgentIconSpec {
  return specFor(key);
}

function specFor(key: string): AgentIconSpec {
  const entry = REGISTRY[key] ?? REGISTRY.shell;
  return {
    key,
    src: `/icons/${key}.svg`,
    ...entry,
  };
}

function basenameLower(token: string): string {
  const cleaned = token.trim().replace(/^["']|["']$/g, "");
  const base = cleaned.split(/[/\\]/).pop() ?? cleaned;
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|mjs|cjs|js)$/i, "");
}

function matchCandidate(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (ALIASES[trimmed]) return ALIASES[trimmed];
  const base = basenameLower(trimmed);
  if (ALIASES[base]) return ALIASES[base];
  return null;
}

function matchArgv(argv?: string[] | null): string | null {
  if (!argv || argv.length === 0) return null;
  // Inspect executable and first script argument (e.g. `node /path/to/claude`).
  for (let i = 0; i < Math.min(argv.length, 3); i++) {
    const token = argv[i];
    if (!token || token.startsWith("-")) continue;
    const hit = matchCandidate(token);
    if (hit) return hit;
  }
  return null;
}

function matchTitle(title?: string | null): string | null {
  if (!title) return null;
  const trimmed = title.trim();
  if (!trimmed) return null;
  if (/^oc\s*\|/i.test(trimmed)) return "opencode";
  const firstWord = trimmed.split(/\s+/)[0];
  if (firstWord && firstWord.toLowerCase() !== "agent") {
    return matchCandidate(firstWord);
  }
  return null;
}

export function resolveAgentIcon(t: TerminalRecord): AgentIconSpec {
  const status = effectiveStatus(t);

  const byApp = matchCandidate(status?.app);
  if (byApp) return specFor(byApp);

  const byTemplate = matchCandidate(t.template);
  if (byTemplate) return specFor(byTemplate);

  const byFgName = matchCandidate(t.foreground?.name);
  if (byFgName) return specFor(byFgName);

  const byFgArgv = matchArgv(t.foreground?.argv);
  if (byFgArgv) return specFor(byFgArgv);

  const byArgv = matchArgv(t.argv);
  if (byArgv) return specFor(byArgv);

  const byTitle = matchTitle(t.title);
  if (byTitle) return specFor(byTitle);

  if (status) return specFor("agent");
  return specFor("shell");
}
