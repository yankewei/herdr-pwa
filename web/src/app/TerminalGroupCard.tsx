import AgentIcon from "../AgentIcon";
import { projectAvatar, projectToneIndex, visibleLabels, type ProjectGroup } from "../grouping";
import { haptic } from "../native";
import type { SheetTarget } from "../SpacePaneSheet";
import { statusBadge, terminalSubtitle, terminalTitle, type PaneInfo } from "../types";
import type { DeleteTarget } from "./DeleteConfirmDialog";
import type { TerminalFilter } from "./events";

interface TerminalGroupCardProps {
  group: ProjectGroup;
  filter: TerminalFilter;
  liveCount: number;
  collapsedOverride?: boolean;
  appAvailable: boolean;
  onToggleGroup: (key: string, currentlyCollapsed: boolean) => void;
  onOpenTerminal: (address: string) => void;
  onOpenSheet: (target: SheetTarget) => void;
  onRequestDelete: (target: DeleteTarget) => void;
}

export default function TerminalGroupCard({
  group,
  filter,
  liveCount,
  collapsedOverride,
  appAvailable,
  onToggleGroup,
  onOpenTerminal,
  onOpenSheet,
  onRequestDelete,
}: TerminalGroupCardProps) {
  const isFinishedOnly = group.liveCount === 0 && !group.spaceId;
  const defaultCollapsed = isFinishedOnly && liveCount > 0;
  const collapsed = collapsedOverride ?? defaultCollapsed;
  const toneIndex = projectToneIndex(group.name);
  const countLabel =
    group.liveCount > 0
      ? group.finishedCount > 0 && filter === "all"
        ? `${group.liveCount} live · ${group.finishedCount} done`
        : `${group.liveCount} live`
      : group.finishedCount > 0
        ? `${group.finishedCount} finished`
        : "empty";

  const openAddPane = () => {
    if (!group.spaceId) return;
    haptic(6);
    onOpenSheet({
      kind: "pane",
      spaceId: group.spaceId,
      spaceName: group.name,
      spaceFolder: group.spaceFolder,
      spaceMachine: group.machine,
      primaryPaneId: group.primaryPaneId,
      paneCount: group.paneCount,
    });
  };

  return (
    <section
      className={`project-group ${isFinishedOnly ? "finished-only" : ""} ${collapsed ? "collapsed" : ""}`}
    >
      <div className="project-header-bar">
        <button
          type="button"
          className="project-header"
          aria-expanded={!collapsed}
          onClick={() => {
            haptic(5);
            onToggleGroup(group.key, collapsed);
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
        {group.spaceId && appAvailable && (
          <button
            type="button"
            className="group-add-btn"
            aria-label={`Add pane to ${group.name}`}
            title={`Add pane to ${group.name}`}
            onClick={openAddPane}
          >
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
              <path d="M12 5v14M5 12h14" />
            </svg>
          </button>
        )}
        {group.spaceId && appAvailable && (
          <button
            type="button"
            className="group-add-btn group-close-btn"
            aria-label={`Close space ${group.name}`}
            title={`Close space ${group.name}`}
            onClick={() => {
              haptic(8);
              onRequestDelete({
                kind: "space",
                spaceId: group.spaceId!,
                spaceName: group.name,
                paneCount: group.paneCount,
              });
            }}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        )}
      </div>

      {!collapsed && (
        <div className="project-terminals">
          {group.terminals.length === 0 && group.spaceId && (
            <div className="empty-space-row">
              <span className="muted small">No panes in this space</span>
              {appAvailable && (
                <button type="button" className="filter-pill" onClick={openAddPane}>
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
            const canRemoveRow = Boolean(paneInfo && appAvailable) || t.state === "finished";

            return (
              <div key={t.address} className="terminal-row-wrap">
                <button
                  type="button"
                  className={`terminal-row ${t.state === "finished" ? "finished" : ""}`}
                  onClick={() => onOpenTerminal(t.address)}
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
                      if (paneInfo && appAvailable) {
                        onRequestDelete({
                          kind: "pane",
                          title: terminalTitle(t),
                          address: t.address,
                          paneInfo: paneInfo as PaneInfo,
                        });
                      } else {
                        onRequestDelete({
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
}
