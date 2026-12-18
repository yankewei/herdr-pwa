import { haptic } from "../native";
import type { MeResponse } from "../types";
import { bridgeHost } from "./events";

interface AppHeaderProps {
  connected: boolean;
  me: MeResponse | null;
  canInstall: boolean;
  pushActive: boolean;
  refreshing: boolean;
  appAvailable: boolean;
  onInstall: () => void;
  onOpenPush: () => void;
  onRefresh: () => void;
  onNewTarget: () => void;
}

export default function AppHeader({
  connected,
  me,
  canInstall,
  pushActive,
  refreshing,
  appAvailable,
  onInstall,
  onOpenPush,
  onRefresh,
  onNewTarget,
}: AppHeaderProps) {
  return (
    <header className="app-header">
      <div className="brand-glass">
        <span className="brand-glyph" aria-hidden="true">
          ›_
        </span>
        <div className="brand-text">
          <div className="brand-title-row">
            <span className="brand-title">Herdr</span>
            <span
              className={`live-dot ${connected ? "on" : "off"}`}
              title={connected ? "Live updates connected" : "Reconnecting"}
              aria-label={connected ? "Live" : "Offline"}
            />
          </div>
          <div className="brand-sub">
            {connected
              ? location.host || (me?.bridge.base_url ? bridgeHost(me.bridge.base_url) : me?.device.name || "Live")
              : "Reconnecting…"}
          </div>
        </div>
      </div>
      <div className="header-actions">
        <div className="glass-group">
          {canInstall && (
            <button
              type="button"
              className="glass-group-btn accent"
              onClick={onInstall}
              aria-label="Install Herdr app"
              title="Install Herdr app"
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
              >
                <path d="M12 3v12" />
                <path d="M7 11l5 5 5-5" />
                <path d="M5 20h14" />
              </svg>
            </button>
          )}
          <button
            type="button"
            className={`glass-group-btn ${pushActive ? "accent" : ""}`}
            onClick={onOpenPush}
            aria-label="Push notifications"
            title={pushActive ? "Notifications enabled" : "Configure push notifications"}
          >
            <svg
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
              <path d="M13.73 21a2 2 0 0 1-3.46 0" />
            </svg>
          </button>
          <button
            type="button"
            className="glass-group-btn"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label="Refresh terminals"
            title="Refresh terminals"
          >
            <svg
              viewBox="0 0 24 24"
              width="18"
              height="18"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className={refreshing ? "spin" : ""}
            >
              <path d="M21 12a9 9 0 1 1-2.64-6.36" />
              <path d="M21 3v6h-6" />
            </svg>
          </button>
        </div>
        <button
          type="button"
          className="icon-button add-space-btn"
          onClick={() => {
            haptic(6);
            onNewTarget();
          }}
          aria-label={appAvailable ? "New space or terminal" : "New terminal"}
          title={appAvailable ? "New space or terminal" : "New terminal"}
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round">
            <path d="M12 5v14M5 12h14" />
          </svg>
        </button>
      </div>
    </header>
  );
}
