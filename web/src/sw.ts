/// <reference lib="webworker" />

import { clientsClaim } from "workbox-core";
import { cleanupOutdatedCaches, createHandlerBoundToURL, precacheAndRoute } from "workbox-precaching";
import { NavigationRoute, registerRoute } from "workbox-routing";

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<string | { url: string; revision: string | null }>;
};

self.skipWaiting();
clientsClaim();

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

const navigationHandler = createHandlerBoundToURL("/index.html");
registerRoute(new NavigationRoute(navigationHandler, { denylist: [/^\/api\//] }));

interface PushPayload {
  title?: string;
  body?: string;
  terminal?: string | null;
  kind?: string;
  tag?: string;
  url?: string;
  badge?: number;
}

type BadgingWorkerNavigator = WorkerNavigator & {
  setAppBadge?: (contents?: number) => Promise<void>;
  clearAppBadge?: () => Promise<void>;
};

interface PushSubscriptionChangeEvent extends ExtendableEvent {
  readonly oldSubscription?: PushSubscription | null;
  readonly newSubscription?: PushSubscription | null;
}

async function updateAppBadge(count: number | undefined): Promise<void> {
  if (typeof count !== "number" || !Number.isFinite(count)) return;
  const nav = self.navigator as BadgingWorkerNavigator;
  try {
    if (count > 0) {
      await nav.setAppBadge?.(Math.floor(count));
    } else {
      await nav.clearAppBadge?.();
    }
  } catch {
    // Badging is best-effort and unsupported on some platforms.
  }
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

function extractKeys(sub: PushSubscription): { p256dh: string; auth: string } | null {
  const json = sub.toJSON();
  const p256dh = json.keys?.p256dh || arrayBufferToBase64Url(sub.getKey("p256dh"));
  const auth = json.keys?.auth || arrayBufferToBase64Url(sub.getKey("auth"));
  if (!p256dh || !auth) return null;
  return { p256dh, auth };
}

self.addEventListener("push", (event) => {
  let payload: PushPayload = {};
  if (event.data) {
    try {
      payload = event.data.json() as PushPayload;
    } catch {
      const text = event.data.text();
      if (text) payload = { body: text };
    }
  }

  const title = payload.title?.trim() || "Herdr";
  const body = payload.body?.trim() || "Terminal update";
  const tag = payload.tag?.trim() || (payload.terminal ? `herdr:${payload.terminal}` : "herdr");
  const url = payload.url?.trim() || (payload.terminal ? `/#terminal=${encodeURIComponent(payload.terminal)}` : "/");

  // Always show a visible notification; iOS Safari revokes subscriptions after silent pushes.
  const options: NotificationOptions & { renotify?: boolean } = {
    body,
    icon: "/pwa-192x192.png",
    badge: "/badge-monochrome.png",
    tag,
    renotify: true,
    data: {
      terminal: payload.terminal ?? null,
      kind: payload.kind ?? null,
      url,
    },
  };

  event.waitUntil(Promise.all([self.registration.showNotification(title, options), updateAppBadge(payload.badge)]));
});

self.addEventListener("pushsubscriptionchange", (rawEvent) => {
  const event = rawEvent as PushSubscriptionChangeEvent;
  event.waitUntil(
    (async () => {
      try {
        let nextSub = event.newSubscription ?? null;
        if (!nextSub) {
          let appServerKey: ArrayBuffer | ArrayBufferView | null =
            event.oldSubscription?.options?.applicationServerKey ?? null;
          if (!appServerKey) {
            const res = await fetch("/api/push/status", { credentials: "same-origin" });
            if (!res.ok) return;
            const status = (await res.json()) as { public_key?: string };
            if (!status.public_key) return;
            appServerKey = urlBase64ToUint8Array(status.public_key);
          }
          nextSub = await self.registration.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: appServerKey as BufferSource,
          });
        }
        const keys = extractKeys(nextSub);
        if (!keys) return;
        const subRes = await fetch("/api/push/subscribe", {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ endpoint: nextSub.endpoint, keys }),
        });
        const oldEndpoint = event.oldSubscription?.endpoint;
        if (subRes.ok && oldEndpoint && oldEndpoint !== nextSub.endpoint) {
          await fetch("/api/push/unsubscribe", {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ endpoint: oldEndpoint }),
          }).catch(() => {});
        }
      } catch {
        // Subscription renewal is best-effort; user can re-enable from the Push panel.
      }
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = (event.notification.data ?? {}) as { terminal?: string | null; url?: string };
  const terminal = typeof data.terminal === "string" && data.terminal ? data.terminal : null;
  const targetUrl =
    typeof data.url === "string" && data.url.startsWith("/")
      ? data.url
      : terminal
        ? `/#terminal=${encodeURIComponent(terminal)}`
        : "/";

  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of clients) {
        if ("focus" in client) {
          await client.focus();
          if (terminal) {
            client.postMessage({ type: "herdr-open-terminal", terminal });
          }
          return;
        }
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});
