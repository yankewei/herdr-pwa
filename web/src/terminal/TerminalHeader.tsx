import AgentIcon from "../AgentIcon";
import { defaultTerminalFontSize, haptic, MAX_TERM_FONT_SIZE, MIN_TERM_FONT_SIZE } from "../native";
import { terminalTitle, type BadgeTone, type PaneInfo, type TerminalRecord } from "../types";
import type { ConnState } from "./useTerminalAttach";

interface TerminalHeaderProps {
  terminal: TerminalRecord;
  title: string;
  badge: { word: string; tone: BadgeTone };
  isLive: boolean;
  connState: ConnState;
  paneInfo?: PaneInfo;
  nextBlocked?: TerminalRecord;
  otherBlockedCount: number;
  menuOpen: boolean;
  searchOpen: boolean;
  observeOnly: boolean;
  fontSize: number;
  closingPane: boolean;
  keyboardOpen: boolean;
  onBack: () => void;
  onSwitchTerminal?: (address: string) => void;
  onDismissKeyboard: () => void;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  onUpdateFontSize: (next: number) => void;
  onOpenSearch: () => void;
  onCloseSearch: () => void;
  onToggleObserveOnly: (next: boolean) => void;
  onInterrupt: () => void;
  onReconnect: () => void;
  onRequestKill: () => void;
}

export default function TerminalHeader({
  terminal,
  title,
  badge,
  isLive,
  connState,
  paneInfo,
  nextBlocked,
  otherBlockedCount,
  menuOpen,
  searchOpen,
  observeOnly,
  fontSize,
  closingPane,
  keyboardOpen,
  onBack,
  onSwitchTerminal,
  onDismissKeyboard,
  onToggleMenu,
  onCloseMenu,
  onUpdateFontSize,
  onOpenSearch,
  onCloseSearch,
  onToggleObserveOnly,
  onInterrupt,
  onReconnect,
  onRequestKill,
}: TerminalHeaderProps) {
  const isReconnecting = isLive && (connState === "connecting" || connState === "reconnecting");
  const subtitleTone = isReconnecting ? "tone-sync" : `tone-${badge.tone}`;

  return (
    <header
      className="term-header"
      onClick={(e) => {
        if ((e.target as HTMLElement).closest("button")) return;
        if (menuOpen) onCloseMenu();
        if (keyboardOpen) onDismissKeyboard();
      }}
    >
      <button type="button" className="back-button" onClick={onBack} aria-label="Back to terminals">
        <svg
          viewBox="0 0 24 24"
          width="23"
          height="23"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M15 18l-6-6 6-6" />
        </svg>
      </button>

      <div className="term-identity">
        <AgentIcon terminal={terminal} size="sm" />
        <div className="term-title">
          <div className="term-name">{title}</div>
          <div className={`term-subtitle ${subtitleTone}`}>
            {isReconnecting ? (
              <span className="term-spinner" aria-hidden="true" />
            ) : (
              <span className={`term-status-dot ${badge.tone}`} aria-hidden="true" />
            )}
            <span className="term-status-text">
              {isReconnecting ? (connState === "connecting" ? "Connecting…" : "Reconnecting…") : badge.word}
            </span>
            <span className="term-sep" aria-hidden="true">
              ·
            </span>
            <span className="term-addr">{terminal.address}</span>
          </div>
        </div>
      </div>

      <div className="term-header-actions">
        {nextBlocked && otherBlockedCount > 0 && onSwitchTerminal && (
          <button
            type="button"
            className="term-next-blocked"
            title={`Next waiting agent: ${terminalTitle(nextBlocked)} (${nextBlocked.address})`}
            aria-label={`Switch to next waiting agent (${otherBlockedCount} waiting)`}
            onClick={() => {
              onDismissKeyboard();
              onSwitchTerminal(nextBlocked.address);
            }}
          >
            <span className="term-status-dot blocked" aria-hidden="true" />
            <span>Next{otherBlockedCount > 1 ? ` · ${otherBlockedCount}` : ""}</span>
          </button>
        )}
        {isLive ? (
          <div className="term-menu-anchor">
            <button
              type="button"
              className={`term-more-btn ${menuOpen ? "open" : ""}`}
              aria-label="Terminal actions"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => {
                haptic(5);
                onDismissKeyboard();
                onToggleMenu();
              }}
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
                <circle cx="5.5" cy="12" r="1.75" />
                <circle cx="12" cy="12" r="1.75" />
                <circle cx="18.5" cy="12" r="1.75" />
              </svg>
            </button>

            {menuOpen && (
              <div className="term-menu" role="menu" aria-label="Terminal actions">
                <div className="term-menu-stepper" role="group" aria-label="Text size">
                  <button
                    type="button"
                    className="term-step-btn"
                    disabled={fontSize <= MIN_TERM_FONT_SIZE}
                    aria-label="Decrease text size"
                    onClick={() => {
                      haptic(4);
                      onUpdateFontSize(fontSize - 1);
                    }}
                  >
                    A−
                  </button>
                  <button
                    type="button"
                    className="term-step-value"
                    title="Reset text size"
                    aria-label={`Text size ${fontSize}px, tap to reset`}
                    onClick={() => {
                      haptic(4);
                      onUpdateFontSize(defaultTerminalFontSize());
                    }}
                  >
                    {fontSize}px
                  </button>
                  <button
                    type="button"
                    className="term-step-btn"
                    disabled={fontSize >= MAX_TERM_FONT_SIZE}
                    aria-label="Increase text size"
                    onClick={() => {
                      haptic(4);
                      onUpdateFontSize(fontSize + 1);
                    }}
                  >
                    A+
                  </button>
                </div>
                <div className="term-menu-divider" role="separator" />
                <button type="button" role="menuitem" className="term-menu-item" onClick={onOpenSearch}>
                  <span>Find in terminal</span>
                  <svg
                    viewBox="0 0 24 24"
                    width="17"
                    height="17"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="11" cy="11" r="7" />
                    <path d="M20 20l-3.6-3.6" />
                  </svg>
                </button>
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={observeOnly}
                  className={`term-menu-item ${observeOnly ? "active" : ""}`}
                  onClick={() => {
                    onCloseMenu();
                    onToggleObserveOnly(!observeOnly);
                  }}
                >
                  <span>{observeOnly ? "Observe only (on)" : "Observe only"}</span>
                  <svg
                    viewBox="0 0 24 24"
                    width="17"
                    height="17"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M2 12s3.8-6.5 10-6.5S22 12 22 12s-3.8 6.5-10 6.5S2 12 2 12z" />
                    <circle cx="12" cy="12" r="2.8" />
                  </svg>
                </button>
                <div className="term-menu-divider" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="term-menu-item"
                  onClick={() => {
                    onCloseMenu();
                    onInterrupt();
                  }}
                >
                  <span>Stop</span>
                  <svg
                    viewBox="0 0 24 24"
                    width="17"
                    height="17"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="12" r="9" />
                    <rect x="9" y="9" width="6" height="6" rx="1.2" fill="currentColor" stroke="none" />
                  </svg>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="term-menu-item"
                  onClick={() => {
                    haptic(5);
                    onCloseMenu();
                    onReconnect();
                  }}
                >
                  <span>Reconnect</span>
                  <svg
                    viewBox="0 0 24 24"
                    width="17"
                    height="17"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
                    <path d="M21 3v6h-6" />
                  </svg>
                </button>
                <div className="term-menu-divider" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  className="term-menu-item destructive"
                  disabled={closingPane}
                  onClick={() => {
                    haptic(6);
                    onCloseMenu();
                    onDismissKeyboard();
                    onRequestKill();
                  }}
                >
                  <span>{paneInfo ? "Close Pane" : "Kill Terminal"}</span>
                  <svg
                    viewBox="0 0 24 24"
                    width="17"
                    height="17"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.9"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="12" r="9" />
                    <path d="M9.5 9.5l5 5M14.5 9.5l-5 5" />
                  </svg>
                </button>
              </div>
            )}
          </div>
        ) : (
          <button
            type="button"
            className={`term-more-btn ${searchOpen ? "open" : ""}`}
            aria-label="Find in output"
            title="Find in output"
            onClick={() => (searchOpen ? onCloseSearch() : onOpenSearch())}
          >
            <svg
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-3.6-3.6" />
            </svg>
          </button>
        )}
      </div>
    </header>
  );
}
