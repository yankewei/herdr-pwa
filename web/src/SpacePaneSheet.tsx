import { useEffect, useMemo, useRef, useState } from "react";
import { resolveAgentIconByKey } from "./agentIcons";
import { createPaneApi, createSpaceApi, describeError } from "./api";
import { shortenPath } from "./grouping";
import { haptic } from "./native";
import type { AgentPreset, AppRecentFolder, AppSpace } from "./types";

export type SheetTarget =
  | { kind: "space" }
  | {
      kind: "pane";
      spaceId: string;
      spaceName: string;
      spaceFolder?: string | null;
      primaryPaneId?: string | null;
      paneCount: number;
    };

interface Props {
  target: SheetTarget | null;
  spaces: AppSpace[];
  recent: AppRecentFolder[];
  agents: AgentPreset[];
  onClose: () => void;
  onCreated: (terminal?: string) => void;
  onRequestCloseSpace?: (spaceId: string, spaceName: string, paneCount: number) => void;
}

type PaneMode = "split-right" | "split-down" | "tab";

function splitCommandLine(input: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (const ch of input.trim()) {
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === "\\" && quote !== "'") {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

export default function SpacePaneSheet({
  target,
  spaces,
  recent,
  agents,
  onClose,
  onCreated,
  onRequestCloseSpace,
}: Props) {
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [paneMode, setPaneMode] = useState<PaneMode>("split-right");
  const [presetKey, setPresetKey] = useState<string>("shell");
  const [customCmd, setCustomCmd] = useState("");
  const [task, setTask] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const closeTimer = useRef<number | null>(null);
  const drag = useRef<{
    id: number;
    startY: number;
    lastY: number;
    lastT: number;
    vy: number;
    dy: number;
    active: boolean;
  } | null>(null);

  const open = target != null;
  const isSpace = target?.kind === "space";
  const canSplit = target?.kind === "pane" && Boolean(target.primaryPaneId);

  useEffect(() => {
    if (!target) return;
    setName("");
    setFolder("");
    setPresetKey("shell");
    setCustomCmd("");
    setTask("");
    setError(null);
    setSubmitting(false);
    if (target.kind === "pane") {
      setPaneMode(target.primaryPaneId ? "split-right" : "tab");
    }
    const timer = window.setTimeout(() => closeRef.current?.focus({ preventScroll: true }), 60);
    return () => window.clearTimeout(timer);
  }, [target]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, submitting, onClose]);

  useEffect(
    () => () => {
      if (closeTimer.current != null) window.clearTimeout(closeTimer.current);
    },
    [],
  );

  const folderSuggestions = useMemo(() => {
    const seen = new Set<string>();
    const list: { full: string; label: string }[] = [];
    const push = (raw?: string | null) => {
      const trimmed = raw?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      list.push({ full: trimmed, label: shortenPath(trimmed) ?? trimmed });
    };
    for (const r of recent) push(r.folder);
    for (const s of spaces) push(s.folder);
    return list.slice(0, 6);
  }, [recent, spaces]);

  const installedAgents = useMemo(() => agents.filter((a) => a.installed), [agents]);
  const selectedAgent = useMemo(
    () => installedAgents.find((a) => a.key === presetKey) ?? null,
    [installedAgents, presetKey],
  );

  const onHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    const active = document.activeElement;
    if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
      active.blur();
    }
    const card = cardRef.current;
    if (!card || submitting) return;
    drag.current = {
      id: e.pointerId,
      startY: e.clientY,
      lastY: e.clientY,
      lastT: performance.now(),
      vy: 0,
      dy: 0,
      active: false,
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  const onHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    const card = cardRef.current;
    if (!d || d.id !== e.pointerId || !card) return;
    const dy = e.clientY - d.startY;
    if (!d.active) {
      if (Math.abs(dy) < 6) return;
      if (dy < 0) {
        drag.current = null;
        return;
      }
      d.active = true;
      card.style.animation = "none";
      card.style.transition = "none";
    }
    const now = performance.now();
    const dt = Math.max(1, now - d.lastT);
    d.vy = d.vy * 0.4 + ((e.clientY - d.lastY) / dt) * 0.6;
    d.lastY = e.clientY;
    d.lastT = now;
    d.dy = dy;
    const height = card.getBoundingClientRect().height || 480;
    const resisted = dy > height * 0.35 ? height * 0.35 + (dy - height * 0.35) * 0.3 : dy;
    card.style.transform = `translate3d(0, ${Math.max(0, resisted)}px, 0)`;
  };

  const finishDrag = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const d = drag.current;
    const card = cardRef.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (!card) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    if (!d.active) return;
    const shouldClose = !cancelled && (d.dy > 110 || (d.vy > 0.55 && d.dy > 24));
    if (shouldClose) {
      haptic(8);
      card.style.transition = "transform 200ms cubic-bezier(0.32, 0.72, 0, 1)";
      card.style.transform = "translate3d(0, 100%, 0)";
      if (closeTimer.current != null) window.clearTimeout(closeTimer.current);
      closeTimer.current = window.setTimeout(onClose, 180);
    } else {
      card.style.transition = "transform 280ms cubic-bezier(0.32, 0.72, 0, 1)";
      card.style.transform = "";
    }
  };

  if (!target) return null;

  const resolveArgv = (): string[] | undefined => {
    if (presetKey === "shell") return undefined;
    if (presetKey === "custom") {
      const parsed = splitCommandLine(customCmd);
      return parsed.length > 0 ? parsed : undefined;
    }
    return selectedAgent?.argv;
  };

  const showTaskField = (isSpace || paneMode === "tab") && presetKey !== "shell";

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    if (presetKey === "custom" && splitCommandLine(customCmd).length === 0) {
      setError("Enter a command to run, or choose Shell.");
      return;
    }
    haptic(8);
    setSubmitting(true);
    setError(null);
    const argv = resolveArgv();
    try {
      if (target.kind === "space") {
        const res = await createSpaceApi({
          name: name.trim() || undefined,
          folder: folder.trim() || undefined,
          argv,
          task: showTaskField && task.trim() ? task.trim() : undefined,
          focus: false,
        });
        onCreated(res.terminal);
      } else {
        const res = await createPaneApi({
          space: target.spaceId,
          pane: paneMode === "tab" ? undefined : (target.primaryPaneId ?? undefined),
          mode: paneMode,
          name: paneMode === "tab" && name.trim() ? name.trim() : undefined,
          folder: paneMode === "tab" && folder.trim() ? folder.trim() : undefined,
          argv,
          task: showTaskField && task.trim() ? task.trim() : undefined,
          focus: false,
        });
        onCreated(res.terminal);
      }
    } catch (err) {
      setError(describeError(err));
      setSubmitting(false);
    }
  };

  return (
    <div className="sheet-backdrop" role="presentation" onClick={() => !submitting && onClose()}>
      <div
        className="sheet-card"
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="space-pane-sheet-title"
        onClick={(e) => {
          e.stopPropagation();
          if (!(e.target as HTMLElement).closest("input, textarea, select, button, label, a")) {
            const active = document.activeElement;
            if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
              active.blur();
            }
          }
        }}
      >
        <div className="sheet-grabber" aria-hidden="true" />
        <div
          className="sheet-header"
          onPointerDown={onHeaderPointerDown}
          onPointerMove={onHeaderPointerMove}
          onPointerUp={(e) => finishDrag(e, false)}
          onPointerCancel={(e) => finishDrag(e, true)}
        >
          <div>
            <h2 id="space-pane-sheet-title">{isSpace ? "New Space" : `Add Pane · ${target.spaceName}`}</h2>
            <div className="sheet-sub">
              {isSpace
                ? "Create a new Herdr space and launch its first pane"
                : target.spaceFolder
                  ? shortenPath(target.spaceFolder)
                  : "Open a split or tab in this space"}
            </div>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="icon-button"
            disabled={submitting}
            onClick={onClose}
            aria-label="Close"
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        <form className="sheet-form" onSubmit={(e) => void submit(e)}>
          {!isSpace && (
            <div className="form-field">
              <div className="push-section-label">Placement</div>
              <div className="segment-group" role="group" aria-label="Pane placement">
                <button
                  type="button"
                  className={`segment-btn ${paneMode === "split-right" ? "active" : ""}`}
                  disabled={!canSplit || submitting}
                  onClick={() => {
                    haptic(5);
                    setPaneMode("split-right");
                  }}
                >
                  Split Right
                </button>
                <button
                  type="button"
                  className={`segment-btn ${paneMode === "split-down" ? "active" : ""}`}
                  disabled={!canSplit || submitting}
                  onClick={() => {
                    haptic(5);
                    setPaneMode("split-down");
                  }}
                >
                  Split Down
                </button>
                <button
                  type="button"
                  className={`segment-btn ${paneMode === "tab" ? "active" : ""}`}
                  disabled={submitting}
                  onClick={() => {
                    haptic(5);
                    setPaneMode("tab");
                  }}
                >
                  New Tab
                </button>
              </div>
            </div>
          )}

          <div className="form-field">
            <div className="push-section-label">Program</div>
            <div className="preset-grid">
              <button
                type="button"
                className={`preset-chip ${presetKey === "shell" ? "active" : ""}`}
                disabled={submitting}
                onClick={() => {
                  haptic(5);
                  setPresetKey("shell");
                }}
              >
                <span className="preset-glyph" aria-hidden="true">›_</span>
                <span>Shell</span>
              </button>
              {installedAgents.map((agent) => {
                const spec = resolveAgentIconByKey(agent.key);
                return (
                  <button
                    key={agent.key}
                    type="button"
                    className={`preset-chip ${presetKey === agent.key ? "active" : ""}`}
                    disabled={submitting}
                    onClick={() => {
                      haptic(5);
                      setPresetKey(agent.key);
                    }}
                  >
                    <span className={`preset-icon-tile ${spec.darkTile ? "dark-tile" : ""}`} aria-hidden="true">
                      {spec.tint ? (
                        <span
                          className="agent-icon-mask preset-icon-glyph"
                          style={{
                            WebkitMaskImage: `url(${spec.src})`,
                            maskImage: `url(${spec.src})`,
                            color: spec.color,
                          }}
                        />
                      ) : (
                        <img className="preset-icon" src={spec.src} alt="" draggable={false} />
                      )}
                    </span>
                    <span>{agent.label}</span>
                  </button>
                );
              })}
              <button
                type="button"
                className={`preset-chip ${presetKey === "custom" ? "active" : ""}`}
                disabled={submitting}
                onClick={() => {
                  haptic(5);
                  setPresetKey("custom");
                }}
              >
                <span>Custom…</span>
              </button>
            </div>
            {presetKey === "custom" && (
              <input
                className="sheet-input mono"
                value={customCmd}
                onChange={(e) => setCustomCmd(e.target.value)}
                placeholder="e.g. claude --resume or npm run dev"
                aria-label="Command"
                autoCapitalize="off"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                disabled={submitting}
              />
            )}
          </div>

          {(isSpace || paneMode === "tab") && (
            <>
              <div className="form-field">
                <label className="push-section-label" htmlFor="sp-folder-input">
                  Folder
                </label>
                <input
                  id="sp-folder-input"
                  className="sheet-input mono"
                  value={folder}
                  onChange={(e) => setFolder(e.target.value)}
                  placeholder={
                    !isSpace && target.spaceFolder
                      ? shortenPath(target.spaceFolder) ?? target.spaceFolder
                      : "~/Documents/github/my-project"
                  }
                  autoCapitalize="off"
                  autoCorrect="off"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={submitting}
                />
                {folderSuggestions.length > 0 && (
                  <div className="folder-chips">
                    {folderSuggestions.map((item) => (
                      <button
                        key={item.full}
                        type="button"
                        className={`folder-chip ${folder === item.full ? "active" : ""}`}
                        disabled={submitting}
                        onClick={() => {
                          haptic(4);
                          setFolder(item.full);
                        }}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="form-field">
                <label className="push-section-label" htmlFor="sp-name-input">
                  {isSpace ? "Space name (optional)" : "Tab name (optional)"}
                </label>
                <input
                  id="sp-name-input"
                  className="sheet-input"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={isSpace ? "Auto from folder" : "Auto number"}
                  autoCorrect="off"
                  disabled={submitting}
                />
              </div>
            </>
          )}

          {showTaskField && (
            <div className="form-field">
              <label className="push-section-label" htmlFor="sp-task-input">
                Initial prompt (optional)
              </label>
              <input
                id="sp-task-input"
                className="sheet-input"
                value={task}
                onChange={(e) => setTask(e.target.value)}
                placeholder="Send a first task once the agent starts…"
                disabled={submitting}
              />
            </div>
          )}

          {error && (
            <div className="notice error" role="alert">
              {error}
            </div>
          )}

          <div className="sheet-footer sheet-submit-row">
            <button type="submit" className="primary sheet-submit-btn" disabled={submitting}>
              {submitting ? (isSpace ? "Creating space…" : "Opening pane…") : isSpace ? "Create Space" : "Add Pane"}
            </button>
            {!isSpace && onRequestCloseSpace && (
              <button
                type="button"
                className="ghost sheet-danger-btn"
                disabled={submitting}
                onClick={() => {
                  haptic(8);
                  onRequestCloseSpace(target.spaceId, target.spaceName, target.paneCount);
                }}
              >
                Close Space
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
}
