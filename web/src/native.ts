import { flushSync } from "react-dom";

export type NavDirection = "forward" | "back";

export function haptic(pattern: number | number[] = 8) {
  if (typeof navigator === "undefined" || !("vibrate" in navigator)) return;
  try {
    navigator.vibrate(pattern);
  } catch {
    // Haptics are best-effort; unsupported platforms ignore them.
  }
}

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia
    ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
    : false;
}

type ViewTransitionDocument = Document & {
  startViewTransition?: (callback: () => void) => { finished: Promise<void> };
};

/**
 * Run a navigation update inside a same-document View Transition when the
 * browser supports it. Falls back to a plain update with a CSS entry animation.
 */
export function runViewTransition(update: () => void, direction: NavDirection) {
  if (typeof document === "undefined") {
    update();
    return;
  }
  const doc = document as ViewTransitionDocument;
  const root = document.documentElement;
  if (!doc.startViewTransition || prefersReducedMotion()) {
    update();
    return;
  }
  root.dataset.nav = direction;
  try {
    const transition = doc.startViewTransition(() => {
      flushSync(update);
    });
    transition.finished.finally(() => {
      if (root.dataset.nav === direction) delete root.dataset.nav;
    });
  } catch {
    delete root.dataset.nav;
    update();
  }
}

if (typeof document !== "undefined") {
  const doc = document as ViewTransitionDocument;
  if (!doc.startViewTransition) document.documentElement.dataset.vt = "off";
}

type BadgingNavigator = Navigator & {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

export function setAppBadge(count: number) {
  if (typeof navigator === "undefined") return;
  const nav = navigator as BadgingNavigator;
  try {
    if (count > 0) {
      void nav.setAppBadge?.(Math.floor(count))?.catch(() => {});
    } else {
      void nav.clearAppBadge?.()?.catch(() => {});
    }
  } catch {
    // App Badging is best-effort; unsupported platforms ignore it.
  }
}

export interface WakeLockSentinelLike extends EventTarget {
  readonly released: boolean;
  release(): Promise<void>;
}

type WakeLockNavigator = Navigator & {
  wakeLock?: {
    request(type: "screen"): Promise<WakeLockSentinelLike>;
  };
};

export function isWakeLockSupported(): boolean {
  return typeof navigator !== "undefined" && Boolean((navigator as WakeLockNavigator).wakeLock?.request);
}

export async function requestScreenWakeLock(): Promise<WakeLockSentinelLike | null> {
  if (!isWakeLockSupported()) return null;
  try {
    return await (navigator as WakeLockNavigator).wakeLock!.request("screen");
  } catch {
    return null;
  }
}

const WAKE_LOCK_STORAGE_KEY = "herdr:wake-lock";
const TERM_FONT_SIZE_STORAGE_KEY = "herdr:term-font-size";
const OBSERVE_ONLY_STORAGE_KEY = "herdr:observe-only";

export const MIN_TERM_FONT_SIZE = 9;
export const MAX_TERM_FONT_SIZE = 18;

export function defaultTerminalFontSize(): number {
  if (typeof window !== "undefined" && window.innerWidth < 390) return 12;
  return 13;
}

export function clampTerminalFontSize(size: number): number {
  return Math.max(MIN_TERM_FONT_SIZE, Math.min(MAX_TERM_FONT_SIZE, Math.round(size)));
}

export function getSavedTerminalFontSize(): number {
  try {
    const raw = window.localStorage.getItem(TERM_FONT_SIZE_STORAGE_KEY);
    if (raw != null) {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed >= MIN_TERM_FONT_SIZE && parsed <= MAX_TERM_FONT_SIZE) {
        return Math.round(parsed);
      }
    }
  } catch {
    // Ignore storage errors in private browsing.
  }
  return defaultTerminalFontSize();
}

export function saveTerminalFontSize(size: number) {
  try {
    window.localStorage.setItem(TERM_FONT_SIZE_STORAGE_KEY, String(clampTerminalFontSize(size)));
  } catch {
    // Ignore storage errors in private browsing.
  }
}

export function getSavedWakeLockPref(): boolean {
  try {
    const raw = window.localStorage.getItem(WAKE_LOCK_STORAGE_KEY);
    if (raw === "0" || raw === "false") return false;
  } catch {
    // Ignore storage errors in private browsing.
  }
  return true;
}

export function saveWakeLockPref(enabled: boolean) {
  try {
    window.localStorage.setItem(WAKE_LOCK_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage errors in private browsing.
  }
}

export function getSavedObserveOnlyPref(): boolean {
  try {
    const raw = window.localStorage.getItem(OBSERVE_ONLY_STORAGE_KEY);
    if (raw === "1" || raw === "true") return true;
  } catch {
    // Ignore storage errors in private browsing.
  }
  return false;
}

export function saveObserveOnlyPref(enabled: boolean) {
  try {
    window.localStorage.setItem(OBSERVE_ONLY_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage errors in private browsing.
  }
}

export interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
  prompt(): Promise<void>;
}
