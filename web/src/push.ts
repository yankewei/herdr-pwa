import { subscribePushApi, unsubscribePushApi } from "./api";
import type { PushPrefs, PushStatusResponse } from "./types";

export type PushSupport =
  | "ready"
  | "needs-https"
  | "ios-needs-install"
  | "denied"
  | "unsupported";

export function isIosDevice(): boolean {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(ua)) return true;
  // iPadOS 13+ reports Macintosh with multi-touch.
  return navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
}

export function isStandalonePwa(): boolean {
  const nav = navigator as Navigator & { standalone?: boolean };
  return (
    nav.standalone === true ||
    window.matchMedia?.("(display-mode: standalone)")?.matches === true ||
    window.matchMedia?.("(display-mode: fullscreen)")?.matches === true
  );
}

export function detectPushSupport(): PushSupport {
  if (!window.isSecureContext) {
    return "needs-https";
  }
  if (isIosDevice() && !isStandalonePwa()) {
    return "ios-needs-install";
  }
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) {
    return "unsupported";
  }
  if (Notification.permission === "denied") {
    return "denied";
  }
  return "ready";
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const buf = new ArrayBuffer(raw.length);
  const output = new Uint8Array(buf);
  for (let i = 0; i < raw.length; i++) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

function arrayBufferToBase64Url(buf: ArrayBuffer | null): string {
  if (!buf) return "";
  const bytes = new Uint8Array(buf);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function keysEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function getBrowserSubscription(): Promise<PushSubscription | null> {
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

function extractSubscriptionKeys(sub: PushSubscription): { p256dh: string; auth: string } {
  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh || arrayBufferToBase64Url(sub.getKey("p256dh"));
  const auth = json.keys?.auth || arrayBufferToBase64Url(sub.getKey("auth"));
  if (!p256dh || !auth) {
    throw new Error("Browser returned a push subscription without encryption keys.");
  }
  return { p256dh, auth };
}

export async function enableBrowserPush(publicKey: string, prefs?: PushPrefs): Promise<PushStatusResponse> {
  const support = detectPushSupport();
  if (support === "needs-https") {
    throw new Error("Web Push requires HTTPS. Open Herdr via your HTTPS / Cloudflare Tunnel URL.");
  }
  if (support === "ios-needs-install") {
    throw new Error("On iOS, tap Share → Add to Home Screen first, then open Herdr from the Home Screen.");
  }
  if (support === "unsupported") {
    throw new Error("This browser does not support Web Push notifications.");
  }

  let permission = Notification.permission;
  if (permission === "default") {
    permission = await Notification.requestPermission();
  }
  if (permission !== "granted") {
    throw new Error("Notification permission was not granted.");
  }

  const reg = await navigator.serviceWorker.ready;
  const appServerKey = urlBase64ToUint8Array(publicKey);
  let sub = await reg.pushManager.getSubscription();

  // If the bridge rotated its VAPID key, replace the old browser subscription cleanly.
  if (sub && sub.options?.applicationServerKey) {
    const existingKey = new Uint8Array(sub.options.applicationServerKey);
    if (!keysEqual(existingKey, appServerKey)) {
      await sub.unsubscribe();
      sub = null;
    }
  }

  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: appServerKey,
    });
  }

  const keys = extractSubscriptionKeys(sub);
  return subscribePushApi(sub.endpoint, keys, prefs);
}

export async function disableBrowserPush(): Promise<PushStatusResponse> {
  let endpoint: string | undefined;
  try {
    const sub = await getBrowserSubscription();
    if (sub) {
      endpoint = sub.endpoint;
      await sub.unsubscribe();
    }
  } catch {
    // Even if browser unsubscribe fails, still remove server-side subscription for this device.
  }
  return unsubscribePushApi(endpoint);
}
