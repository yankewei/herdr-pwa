import { useEffect, useState } from "react";
import { describeError, sendTestPushApi, updatePushPrefsApi } from "./api";
import { detectPushSupport, disableBrowserPush, enableBrowserPush, type PushSupport } from "./push";
import type { PushPrefs, PushStatusResponse } from "./types";

interface Props {
  open: boolean;
  status: PushStatusResponse | null;
  browserSubscribed: boolean;
  publicUrl?: string;
  onClose: () => void;
  onUpdated: (next: PushStatusResponse, browserSubscribed: boolean) => void;
}

const DEFAULT_PREFS: PushPrefs = {
  blocked: true,
  done: true,
  error: true,
  finished: false,
};

const EVENT_ROWS: Array<{ key: keyof PushPrefs; label: string; desc: string }> = [
  { key: "blocked", label: "Needs you (blocked)", desc: "Agent asks for approval, confirmation, or input" },
  { key: "done", label: "Task done", desc: "Agent or command reports completion" },
  { key: "error", label: "Error", desc: "Terminal status transitions to error" },
  { key: "finished", label: "Process exited", desc: "Terminal process exits or is killed" },
];

export default function PushPanel({ open, status, browserSubscribed, publicUrl, onClose, onUpdated }: Props) {
  const [support, setSupport] = useState<PushSupport>(() => detectPushSupport());
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  useEffect(() => {
    if (!open) return;
    setSupport(detectPushSupport());
    setFeedback(null);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const prefs = status?.prefs ?? DEFAULT_PREFS;
  const active = Boolean(status?.subscribed && browserSubscribed);
  const canToggle = support === "ready" && Boolean(status?.public_key);

  const togglePush = async () => {
    if (!status || busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (active) {
        const next = await disableBrowserPush();
        onUpdated(next, false);
        setFeedback({ kind: "info", text: "Push notifications disabled for this device." });
      } else {
        const next = await enableBrowserPush(status.public_key, prefs);
        setSupport(detectPushSupport());
        onUpdated(next, true);
        setFeedback({ kind: "info", text: "Push notifications enabled on this device." });
      }
    } catch (err) {
      setSupport(detectPushSupport());
      setFeedback({ kind: "error", text: describeError(err) });
    } finally {
      setBusy(false);
    }
  };

  const togglePref = async (key: keyof PushPrefs) => {
    if (!status || busy) return;
    const nextPrefs: PushPrefs = { ...prefs, [key]: !prefs[key] };
    // Optimistically update via parent, roll back on error.
    onUpdated({ ...status, prefs: nextPrefs }, browserSubscribed);
    try {
      const res = await updatePushPrefsApi(nextPrefs);
      onUpdated({ ...status, prefs: res.prefs }, browserSubscribed);
    } catch (err) {
      onUpdated(status, browserSubscribed);
      setFeedback({ kind: "error", text: describeError(err) });
    }
  };

  const sendTest = async () => {
    if (testing || !active) return;
    setTesting(true);
    setFeedback(null);
    try {
      const res = await sendTestPushApi();
      if (res.sent > 0) {
        setFeedback({ kind: "info", text: "Test notification sent! Check your notification tray." });
      } else {
        const reason = res.errors?.[0] || "No active subscription received the test push.";
        setFeedback({ kind: "error", text: reason });
      }
    } catch (err) {
      setFeedback({ kind: "error", text: describeError(err) });
    } finally {
      setTesting(false);
    }
  };

  const httpsHintUrl = publicUrl && publicUrl.startsWith("https://") ? publicUrl : null;

  return (
    <div className="sheet-backdrop" role="presentation" onClick={onClose}>
      <div
        className="sheet-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="push-sheet-title"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sheet-header">
          <div>
            <h2 id="push-sheet-title">Notifications</h2>
            <div className="sheet-sub">
              {active
                ? "Active · silenced while this app is in the foreground"
                : "Get alerted when an agent needs input or finishes"}
            </div>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close notifications">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>

        {support === "needs-https" && (
          <div className="notice warn">
            <strong>HTTPS required.</strong> Web Push cannot run over LAN <code>http://</code>. Open Herdr from your
            HTTPS URL{httpsHintUrl ? <> (<code>{httpsHintUrl}</code>)</> : ""} to enable notifications.
          </div>
        )}

        {support === "ios-needs-install" && (
          <div className="notice warn">
            <strong>Add to Home Screen on iOS.</strong> Tap Safari&apos;s <strong>Share</strong> button →{" "}
            <strong>Add to Home Screen</strong>, then open Herdr from the Home Screen icon to enable push notifications.
          </div>
        )}

        {support === "denied" && (
          <div className="notice error">
            <strong>Notifications are blocked.</strong> Re-enable notifications for Herdr in your browser or system
            settings, then reopen this panel.
          </div>
        )}

        {support === "unsupported" && (
          <div className="notice warn">This browser does not support Web Push notifications.</div>
        )}

        <div className="push-main-row">
          <div>
            <div className="push-row-title">Web Push on this device</div>
            <div className="push-row-desc">
              {active ? "Receiving alerts when locked or in background" : "Off for this device"}
            </div>
          </div>
          <button
            type="button"
            className={`push-toggle-btn ${active ? "on" : ""}`}
            disabled={busy || (!active && !canToggle)}
            onClick={() => void togglePush()}
          >
            {busy ? "Saving…" : active ? "Turn off" : "Enable"}
          </button>
        </div>

        <div className="push-section-label">Notify me when</div>
        <div className="push-pref-list">
          {EVENT_ROWS.map((row) => {
            const checked = prefs[row.key];
            return (
              <label key={row.key} className="push-pref-row">
                <span className="push-pref-text">
                  <span className="push-row-title">{row.label}</span>
                  <span className="push-row-desc">{row.desc}</span>
                </span>
                <input
                  type="checkbox"
                  className="push-switch"
                  checked={checked}
                  disabled={!status}
                  onChange={() => void togglePref(row.key)}
                />
              </label>
            );
          })}
        </div>

        {feedback && (
          <div className={`notice ${feedback.kind === "error" ? "error" : "info"}`} role="status">
            {feedback.text}
          </div>
        )}

        <div className="sheet-footer">
          <button
            type="button"
            className="ghost sheet-test-btn"
            disabled={!active || testing}
            onClick={() => void sendTest()}
          >
            {testing ? "Sending…" : "Send test notification"}
          </button>
        </div>
      </div>
    </div>
  );
}
