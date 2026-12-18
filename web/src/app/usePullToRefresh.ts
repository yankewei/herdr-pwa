import { useEffect } from "react";
import { haptic } from "../native";

interface UsePullToRefreshOptions {
  active: boolean;
  listRef: React.RefObject<HTMLElement | null>;
  pullContentRef: React.RefObject<HTMLDivElement | null>;
  pullIndicatorRef: React.RefObject<HTMLDivElement | null>;
  refreshRef: React.RefObject<() => Promise<void>>;
}

/**
 * Native rubberband pull-to-refresh gesture on the terminal list container.
 */
export function usePullToRefresh({
  active,
  listRef,
  pullContentRef,
  pullIndicatorRef,
  refreshRef,
}: UsePullToRefreshOptions) {
  useEffect(() => {
    if (!active) return;
    const list = listRef.current;
    const content = pullContentRef.current;
    const indicator = pullIndicatorRef.current;
    if (!list || !content || !indicator) return;

    const maxPull = 120;
    const threshold = 60;
    const holdHeight = 52;
    let tracking = false;
    let pulling = false;
    let busy = false;
    let startY = 0;
    let dist = 0;
    let touchId: number | null = null;

    const reduced = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    const rubberband = (overshoot: number) => (overshoot * maxPull * 0.55) / (maxPull + 0.55 * Math.abs(overshoot));

    const applyPull = (value: number) => {
      content.style.transform = value > 0 ? `translate3d(0, ${value}px, 0)` : "";
      indicator.style.opacity = String(Math.min(1, value / 36));
      indicator.style.transform = value > 0 ? `scale(${Math.min(1, 0.6 + value / 150)})` : "";
      indicator.style.setProperty("--pull-rot", `${value * 2.6}deg`);
      indicator.classList.toggle("ready", value >= threshold);
    };

    const collapse = (ms: number) => {
      const duration = reduced() ? 0 : ms;
      content.style.transition = duration ? `transform ${duration}ms cubic-bezier(0.32, 0.72, 0, 1)` : "none";
      indicator.style.transition = duration ? `opacity ${duration}ms ease, transform ${duration}ms ease` : "none";
      content.style.transform = "";
      indicator.style.opacity = "0";
      indicator.style.transform = "";
      indicator.classList.remove("ready", "spinning");
    };

    const onStart = (e: TouchEvent) => {
      if (busy || e.touches.length !== 1 || list.scrollTop > 0) return;
      touchId = e.touches[0].identifier;
      startY = e.touches[0].clientY;
      dist = 0;
      tracking = true;
      pulling = false;
    };

    const onMove = (e: TouchEvent) => {
      if (!tracking || touchId == null) return;
      const t = Array.from(e.touches).find((item) => item.identifier === touchId);
      if (!t) return;
      if (list.scrollTop > 0) {
        tracking = false;
        if (pulling) {
          pulling = false;
          collapse(200);
        }
        return;
      }
      const dy = t.clientY - startY;
      if (dy <= 0) {
        if (pulling) {
          pulling = false;
          dist = 0;
          collapse(180);
        }
        return;
      }
      if (!pulling) {
        if (dy < 6) return;
        pulling = true;
        content.style.transition = "none";
        indicator.style.transition = "none";
      }
      if (e.cancelable) e.preventDefault();
      dist = rubberband(dy);
      applyPull(dist);
    };

    const onEnd = () => {
      if (!tracking) return;
      tracking = false;
      touchId = null;
      if (!pulling) return;
      pulling = false;
      if (dist >= threshold) {
        busy = true;
        dist = 0;
        haptic(12);
        indicator.classList.remove("ready");
        indicator.classList.add("spinning");
        indicator.style.opacity = "1";
        indicator.style.transform = "";
        content.style.transition = reduced() ? "none" : "transform 220ms cubic-bezier(0.32, 0.72, 0, 1)";
        content.style.transform = `translate3d(0, ${holdHeight}px, 0)`;
        void Promise.resolve(refreshRef.current()).finally(() => {
          busy = false;
          collapse(220);
        });
      } else {
        dist = 0;
        collapse(200);
      }
    };

    list.addEventListener("touchstart", onStart, { passive: true });
    list.addEventListener("touchmove", onMove, { passive: false });
    list.addEventListener("touchend", onEnd, { passive: true });
    list.addEventListener("touchcancel", onEnd, { passive: true });
    return () => {
      list.removeEventListener("touchstart", onStart);
      list.removeEventListener("touchmove", onMove);
      list.removeEventListener("touchend", onEnd);
      list.removeEventListener("touchcancel", onEnd);
      content.style.transform = "";
      content.style.transition = "";
      indicator.style.opacity = "0";
      indicator.classList.remove("ready", "spinning");
    };
  }, [active, listRef, pullContentRef, pullIndicatorRef, refreshRef]);
}
