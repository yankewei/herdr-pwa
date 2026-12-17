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
    badge: "/pwa-192x192.png",
    tag,
    renotify: true,
    data: {
      terminal: payload.terminal ?? null,
      kind: payload.kind ?? null,
      url,
    },
  };

  event.waitUntil(self.registration.showNotification(title, options));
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
