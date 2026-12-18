import type { Terminal } from "@xterm/xterm";
import { clampTerminalFontSize, haptic } from "../native";

export interface TerminalTouchOptions {
  host: HTMLElement;
  term: Terminal;
  readyRef: React.RefObject<boolean>;
  observeOnlyRef: React.RefObject<boolean>;
  keyboardOpenRef: React.RefObject<boolean>;
  fontSizeRef: React.RefObject<number>;
  sendBytes: (data: string | Uint8Array) => void;
  dismissKeyboard: () => void;
  updateFontSize: (next: number) => void;
}

/**
 * Attach mobile touch scrolling, momentum physics, pinch-to-zoom font sizing,
 * and touch-synthesized focus suppression onto an xterm host element.
 */
export function attachTerminalTouchHandlers({
  host,
  term,
  readyRef,
  observeOnlyRef,
  keyboardOpenRef,
  fontSizeRef,
  sendBytes,
  dismissKeyboard,
  updateFontSize,
}: TerminalTouchOptions): () => void {
  let touchId: number | null = null;
  let startX = 0;
  let startY = 0;
  let lastY = 0;
  let lastTime = 0;
  let velocityY = 0;
  let accumY = 0;
  let axis: "none" | "x" | "y" = "none";
  let momentumRaf: number | null = null;
  let touchCol = 1;
  let touchRow = 1;
  let lastTouchTime = -Infinity;
  let touchMoved = false;
  let touchStartedWithKeyboard = false;
  let pinchStartDist: number | null = null;
  let pinchStartSize = fontSizeRef.current;
  let pinchLastSize = fontSizeRef.current;

  const stopMomentum = () => {
    if (momentumRaf != null) {
      window.cancelAnimationFrame(momentumRaf);
      momentumRaf = null;
    }
  };

  const lineHeightPx = () => {
    const screen = host.querySelector(".xterm-screen");
    if (screen && term.rows > 0) {
      const h = screen.getBoundingClientRect().height;
      if (h > 0) return Math.max(10, h / term.rows);
    }
    const fs = term.options.fontSize ?? 13;
    const lh = term.options.lineHeight ?? 1.12;
    return Math.max(12, fs * lh);
  };

  const applyScrollLines = (lines: number) => {
    if (lines === 0) return;
    if (term.modes.mouseTrackingMode !== "none") {
      if (!readyRef.current) return;
      const btn = lines > 0 ? 65 : 64;
      const count = Math.min(Math.abs(lines), 5);
      const seq = `\x1b[<${btn};${touchCol};${touchRow}M`;
      sendBytes(seq.repeat(count));
      return;
    }
    if (term.buffer.active.type === "alternate") {
      if (!readyRef.current) return;
      const appKeys = term.modes.applicationCursorKeysMode;
      const key = lines > 0 ? (appKeys ? "\x1bOB" : "\x1b[B") : appKeys ? "\x1bOA" : "\x1b[A";
      const count = Math.min(Math.abs(lines), 5);
      sendBytes(key.repeat(count));
      return;
    }
    term.scrollLines(lines);
  };

  const updateTouchCell = (touch: Touch) => {
    const rect = host.getBoundingClientRect();
    const relX = Math.max(0, Math.min(rect.width - 1, touch.clientX - rect.left));
    const relY = Math.max(0, Math.min(rect.height - 1, touch.clientY - rect.top));
    touchCol = Math.max(1, Math.min(term.cols || 80, Math.floor((relX / Math.max(1, rect.width)) * (term.cols || 80)) + 1));
    touchRow = Math.max(1, Math.min(term.rows || 24, Math.floor((relY / Math.max(1, rect.height)) * (term.rows || 24)) + 1));
  };

  const touchDistance = (a: Touch, b: Touch) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);

  const onTouchStart = (e: TouchEvent) => {
    stopMomentum();
    lastTouchTime = performance.now();
    touchMoved = false;
    touchStartedWithKeyboard = keyboardOpenRef.current;
    if (e.touches.length === 2) {
      touchId = null;
      axis = "none";
      touchMoved = true;
      pinchStartDist = Math.max(10, touchDistance(e.touches[0], e.touches[1]));
      pinchStartSize = fontSizeRef.current;
      pinchLastSize = fontSizeRef.current;
      return;
    }
    pinchStartDist = null;
    if (e.touches.length !== 1) {
      touchId = null;
      axis = "none";
      return;
    }
    const t = e.touches[0];
    touchId = t.identifier;
    startX = t.clientX;
    startY = t.clientY;
    lastY = t.clientY;
    lastTime = performance.now();
    velocityY = 0;
    accumY = 0;
    axis = "none";
    updateTouchCell(t);
  };

  const onTouchMove = (e: TouchEvent) => {
    if (pinchStartDist != null && e.touches.length === 2) {
      e.preventDefault();
      const dist = touchDistance(e.touches[0], e.touches[1]);
      const nextSize = clampTerminalFontSize(pinchStartSize * (dist / pinchStartDist));
      if (nextSize !== pinchLastSize) {
        pinchLastSize = nextSize;
        haptic(4);
        updateFontSize(nextSize);
      }
      return;
    }
    if (touchId == null || e.touches.length !== 1) return;
    const t = Array.from(e.touches).find((item) => item.identifier === touchId);
    if (!t) return;
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;
    if (axis === "none") {
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) return;
      touchMoved = true;
      const canPanX = host.scrollWidth > host.clientWidth + 1;
      axis = canPanX && Math.abs(dx) > Math.abs(dy) * 1.2 ? "x" : "y";
    }
    if (axis !== "y") return;
    e.preventDefault();
    updateTouchCell(t);
    const now = performance.now();
    const stepY = lastY - t.clientY;
    const dt = Math.max(1, now - lastTime);
    velocityY = velocityY * 0.4 + (stepY / dt) * 0.6;
    lastY = t.clientY;
    lastTime = now;
    accumY += stepY;
    const lh = lineHeightPx();
    const lines = Math.trunc(accumY / lh);
    if (lines !== 0) {
      accumY -= lines * lh;
      applyScrollLines(lines);
    }
  };

  const finishTouch = (cancelled: boolean) => {
    lastTouchTime = performance.now();
    pinchStartDist = null;
    const wasTap = !cancelled && !touchMoved && touchId != null;
    const wasVertical = axis === "y";
    touchId = null;
    axis = "none";
    if (wasTap && (touchStartedWithKeyboard || keyboardOpenRef.current)) {
      dismissKeyboard();
      return;
    }
    if (!wasVertical || Math.abs(velocityY) < 0.25) return;
    let v = Math.max(-2.5, Math.min(2.5, velocityY));
    let carry = 0;
    let prev = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(32, Math.max(1, now - prev));
      prev = now;
      carry += v * dt;
      const lh = lineHeightPx();
      const lines = Math.trunc(carry / lh);
      if (lines !== 0) {
        carry -= lines * lh;
        applyScrollLines(lines);
      }
      v *= Math.pow(0.92, dt / 16);
      if (Math.abs(v) > 0.08) {
        momentumRaf = window.requestAnimationFrame(tick);
      } else {
        momentumRaf = null;
      }
    };
    momentumRaf = window.requestAnimationFrame(tick);
  };

  const onTouchEnd = () => finishTouch(false);
  const onTouchCancel = () => finishTouch(true);

  const onMouseDownCapture = () => {
    if ((observeOnlyRef.current || performance.now() - lastTouchTime < 800) && term.textarea && !term.textarea.disabled) {
      const ta = term.textarea;
      ta.disabled = true;
      queueMicrotask(() => {
        ta.disabled = false;
      });
    }
  };

  host.addEventListener("touchstart", onTouchStart, { passive: true });
  host.addEventListener("touchmove", onTouchMove, { passive: false });
  host.addEventListener("touchend", onTouchEnd, { passive: true });
  host.addEventListener("touchcancel", onTouchCancel, { passive: true });
  host.addEventListener("mousedown", onMouseDownCapture, { capture: true });

  return () => {
    stopMomentum();
    host.removeEventListener("touchstart", onTouchStart);
    host.removeEventListener("touchmove", onTouchMove);
    host.removeEventListener("touchend", onTouchEnd);
    host.removeEventListener("touchcancel", onTouchCancel);
    host.removeEventListener("mousedown", onMouseDownCapture, { capture: true });
  };
}
