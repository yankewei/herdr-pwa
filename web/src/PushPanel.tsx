import { useEffect, useRef, useState } from "react";
import { describeError, sendTestPushApi, updatePushPrefsApi } from "./api";
import { haptic } from "./native";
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
  include_body: false,
};

type EventPrefKey = "blocked" | "done" | "error" | "finished";

const EVENT_ROWS: Array<{ key: EventPrefKey; label: string; desc: string }> = [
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

  useEffect(() => {
    if (!open) return;
    setSupport(detectPushSupport());
    setFeedback(null);
    const timer = window.setTimeout(() => closeRef.current?.focus({ preventScroll: true }), 60);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(
    () => () => {
      if (closeTimer.current != null) window.clearTimeout(closeTimer.current);
    },
    [],
  );

  const onHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if ((e.target as HTMLElement).closest("button")) return;
    const card = cardRef.current;
    if (!card) return;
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
      // Pointer capture can fail if the pointer is already gone.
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

  if (!open) return null;

  const prefs = status?.prefs ?? DEFAULT_PREFS;
  const active = Boolean(status?.subscribed && browserSubscribed);
  const canToggle = support === "ready" && Boolean(status?.public_key);

  const togglePush = async () => {
    if (!status || busy) return;
    haptic(8);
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
    haptic(5);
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
    haptic(6);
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
        ref={cardRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="push-sheet-title"
        onClick={(e) => e.stopPropagation()}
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
            <h2 id="push-sheet-title">Notifications</h2>
            <div className="sheet-sub">
              {active
                ? "Active · silenced while this app is in the foreground"
                : "Get alerted when an agent needs input or finishes"}
            </div>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="icon-button"
            onClick={onClose}
            aria-label="Close notifications"
          >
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

        <div className="push-section-label">Privacy</div>
        <div className="push-pref-list">
          <label className="push-pref-row">
            <span className="push-pref-text">
              <span className="push-row-title">Include terminal preview</span>
              <span className="push-row-desc">
                Show recent terminal text in the notification body, which may appear on the lock screen
              </span>
            </span>
            <input
              type="checkbox"
              className="push-switch"
              checked={prefs.include_body}
              disabled={!status}
              onChange={() => void togglePref("include_body")}
            />
          </label>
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
