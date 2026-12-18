import { useEffect, useState } from "react";
import type { Terminal } from "@xterm/xterm";
import { haptic, prefersReducedMotion, requestScreenWakeLock, type WakeLockSentinelLike } from "../native";

/**
 * Edge-swipe from the left to navigate back, matching iOS navigation.
 */
export function useEdgeSwipeBack(
  screenRef: React.RefObject<HTMLDivElement | null>,
  disabled: boolean,
  onBack: () => void,
) {
  useEffect(() => {
    const screen = screenRef.current;
    if (!screen) return;
    let tracking = false;
    let active = false;
    let touchId: number | null = null;
    let startX = 0;
    let startY = 0;
    let lastX = 0;
    let lastT = 0;
    let vx = 0;

    const resetSnapBack = () => {
      screen.style.transition = prefersReducedMotion()
        ? "none"
        : "transform 260ms cubic-bezier(0.32, 0.72, 0, 1)";
      screen.style.transform = "";
      window.setTimeout(() => {
        screen.style.transition = "";
      }, 280);
    };

    const onStart = (e: TouchEvent) => {
      if (e.touches.length !== 1 || disabled) return;
      const t = e.touches[0];
      const rect = screen.getBoundingClientRect();
      if (t.clientX - rect.left > 26) return;
      if ((e.target as HTMLElement).closest("input, textarea, button")) return;
      tracking = true;
      active = false;
      touchId = t.identifier;
      startX = t.clientX;
      startY = t.clientY;
      lastX = t.clientX;
      lastT = performance.now();
      vx = 0;
    };

    const onMove = (e: TouchEvent) => {
      if (!tracking || touchId == null) return;
      const t = Array.from(e.touches).find((item) => item.identifier === touchId);
      if (!t) return;
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;
      if (!active) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
        if (dx > Math.abs(dy) * 1.2 && dx > 0) {
          active = true;
          screen.style.transition = "none";
        } else {
          tracking = false;
          return;
        }
      }
      if (e.cancelable) e.preventDefault();
      const now = performance.now();
      const dt = Math.max(1, now - lastT);
      vx = vx * 0.4 + ((t.clientX - lastX) / dt) * 0.6;
      lastX = t.clientX;
      lastT = now;
      const width = screen.getBoundingClientRect().width || window.innerWidth;
      const x = Math.max(0, Math.min(dx, width * 0.65));
      screen.style.transform = `translate3d(${x}px, 0, 0)`;
    };

    const finish = (e: TouchEvent) => {
      if (!tracking) return;
      const wasActive = active;
      tracking = false;
      active = false;
      touchId = null;
      if (!wasActive) return;
      const t = e.changedTouches[0];
      const dx = t ? t.clientX - startX : 0;
      const width = screen.getBoundingClientRect().width || window.innerWidth;
      const shouldClose = dx > Math.min(96, width * 0.28) || (vx > 0.45 && dx > 24);
      if (shouldClose) {
        haptic(6);
        onBack();
      } else {
        resetSnapBack();
      }
    };

    screen.addEventListener("touchstart", onStart, { passive: true });
    screen.addEventListener("touchmove", onMove, { passive: false });
    screen.addEventListener("touchend", finish, { passive: true });
    screen.addEventListener("touchcancel", finish, { passive: true });
    return () => {
      screen.removeEventListener("touchstart", onStart);
      screen.removeEventListener("touchmove", onMove);
      screen.removeEventListener("touchend", finish);
      screen.removeEventListener("touchcancel", finish);
    };
  }, [screenRef, disabled, onBack]);
}

/**
 * Track visualViewport height/offset and focused input (composer vs xterm) so
 * mobile soft keyboards never cover the keybar or composer.
 */
export function useVisualViewportKeyboard({
  screenRef,
  composerInputRef,
  termRef,
  lastBlurAtRef,
}: {
  screenRef: React.RefObject<HTMLDivElement | null>;
  composerInputRef: React.RefObject<HTMLTextAreaElement | null>;
  termRef: React.RefObject<Terminal | null>;
  lastBlurAtRef: React.RefObject<number>;
}) {
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  const [viewportOffsetTop, setViewportOffsetTop] = useState(0);
  const [viewportKeyboardOpen, setViewportKeyboardOpen] = useState(false);
  const [focusedInput, setFocusedInput] = useState<"composer" | "terminal" | null>(null);

  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const sync = () => {
      setViewportHeight(Math.round(vv.height));
      setViewportOffsetTop(Math.max(0, Math.round(vv.offsetTop)));
      setViewportKeyboardOpen(window.innerHeight - vv.height > 120);
      if (window.scrollY !== 0) window.scrollTo(0, 0);
    };
    sync();
    vv.addEventListener("resize", sync);
    vv.addEventListener("scroll", sync);
    window.addEventListener("resize", sync);
    return () => {
      vv.removeEventListener("resize", sync);
      vv.removeEventListener("scroll", sync);
      window.removeEventListener("resize", sync);
    };
  }, []);

  useEffect(() => {
    const screen = screenRef.current;
    if (!screen) return;
    const syncFocus = () => {
      const active = document.activeElement;
      if (active && composerInputRef.current && active === composerInputRef.current) {
        setFocusedInput("composer");
      } else if (active && termRef.current?.textarea && active === termRef.current.textarea) {
        setFocusedInput("terminal");
      } else if (
        active instanceof HTMLElement &&
        screen.contains(active) &&
        (active.tagName === "INPUT" || active.tagName === "TEXTAREA")
      ) {
        setFocusedInput("composer");
      } else {
        setFocusedInput(null);
      }
    };
    let blurSyncTimer: number | null = null;
    const onFocusIn = () => {
      if (blurSyncTimer != null) {
        window.clearTimeout(blurSyncTimer);
        blurSyncTimer = null;
      }
      syncFocus();
    };
    const onFocusOut = () => {
      lastBlurAtRef.current = performance.now();
      window.setTimeout(syncFocus, 0);
      if (blurSyncTimer != null) window.clearTimeout(blurSyncTimer);
      blurSyncTimer = window.setTimeout(() => {
        blurSyncTimer = null;
        const vv = window.visualViewport;
        if (vv) {
          setViewportHeight(Math.round(vv.height));
          setViewportOffsetTop(Math.max(0, Math.round(vv.offsetTop)));
          setViewportKeyboardOpen(window.innerHeight - vv.height > 120);
        }
        if (window.scrollY !== 0) window.scrollTo(0, 0);
      }, 260);
    };
    syncFocus();
    screen.addEventListener("focusin", onFocusIn);
    screen.addEventListener("focusout", onFocusOut);
    return () => {
      screen.removeEventListener("focusin", onFocusIn);
      screen.removeEventListener("focusout", onFocusOut);
      if (blurSyncTimer != null) window.clearTimeout(blurSyncTimer);
    };
  }, [screenRef, composerInputRef, termRef, lastBlurAtRef]);

  return {
    viewportHeight,
    viewportOffsetTop,
    keyboardOpen: focusedInput !== null || viewportKeyboardOpen,
    setFocusedInput,
  };
}

/**
 * Keep the screen awake while viewing a live terminal, re-acquiring after backgrounding.
 */
export function useScreenWakeLock(enabled: boolean): boolean {
  const [wakeLockActive, setWakeLockActive] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setWakeLockActive(false);
      return;
    }
    let disposed = false;
    let sentinel: WakeLockSentinelLike | null = null;

    const onRelease = () => {
      sentinel = null;
      if (!disposed) setWakeLockActive(false);
    };

    const acquire = async () => {
      if (disposed || document.visibilityState !== "visible") return;
      if (sentinel && !sentinel.released) return;
      const next = await requestScreenWakeLock();
      if (!next) {
        if (!disposed) setWakeLockActive(false);
        return;
      }
      if (disposed) {
        void next.release().catch(() => {});
        return;
      }
      sentinel = next;
      sentinel.addEventListener("release", onRelease, { once: true });
      setWakeLockActive(true);
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void acquire();
      }
    };

    void acquire();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      const current = sentinel;
      sentinel = null;
      setWakeLockActive(false);
      if (current && !current.released) {
        current.removeEventListener("release", onRelease);
        void current.release().catch(() => {});
      }
    };
  }, [enabled]);

  return wakeLockActive;
}
