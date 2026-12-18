import { useEffect } from "react";
import { getMe, wsUrl } from "../api";
import type { EventParams, TerminalRecord } from "../types";
import { applyEvent, eventAffectsSpaces, terminalsToMap } from "./events";

interface UseEventStreamOptions {
  active: boolean;
  setTerminals: React.Dispatch<React.SetStateAction<Record<string, TerminalRecord>>>;
  setConnected: (connected: boolean) => void;
  setListError: (error: string | null) => void;
  scheduleLoadAppSpaces: () => void;
  onSnapshot?: () => void;
}

/**
 * Maintains the `/api/events` WebSocket stream, reports page visibility for push
 * suppression, and reconnects with exponential backoff.
 */
export function useEventStream({
  active,
  setTerminals,
  setConnected,
  setListError,
  scheduleLoadAppSpaces,
  onSnapshot,
}: UseEventStreamOptions) {
  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let timer: number | null = null;
    let attempt = 0;

    const sendVisibility = (ws: WebSocket | null, visible: boolean) => {
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "visibility", visible }));
        } catch {
          // Ignore transient send errors while closing.
        }
      }
    };

    const reconnectNow = () => {
      if (disposed) return;
      if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
        return;
      }
      if (timer != null) {
        window.clearTimeout(timer);
        timer = null;
      }
      attempt = 0;
      connect();
    };

    const onVisibility = () => {
      const visible = document.visibilityState === "visible";
      sendVisibility(socket, visible);
      if (visible) reconnectNow();
    };
    const onPageHide = () => sendVisibility(socket, false);
    const onPageShow = () => {
      const visible = document.visibilityState === "visible";
      sendVisibility(socket, visible);
      if (visible) reconnectNow();
    };
    const onOnline = () => reconnectNow();
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", onOnline);

    const connect = () => {
      if (disposed) return;
      let opened = false;
      const ws = new WebSocket(wsUrl("/api/events"));
      socket = ws;
      ws.onopen = () => {
        opened = true;
        sendVisibility(ws, document.visibilityState === "visible");
      };
      ws.onmessage = (ev) => {
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(String(ev.data));
        } catch {
          return;
        }
        if (msg.type === "snapshot") {
          const list = (msg.terminals as TerminalRecord[]) ?? [];
          setTerminals(terminalsToMap(list));
          setConnected(true);
          setListError(null);
          attempt = 0;
          scheduleLoadAppSpaces();
          onSnapshot?.();
          return;
        }
        if (msg.type === "error") {
          const err = msg.error as { kind?: string; message?: string; hint?: string } | undefined;
          if (err?.kind === "unauthorized") {
            ws.close();
            window.dispatchEvent(new Event("herdr-unauthorized"));
            return;
          }
          setListError([err?.message, err?.hint].filter(Boolean).join(" · ") || "event stream error");
          setConnected(false);
          ws.close();
          return;
        }
        if (msg.method === "event") {
          const params = msg.params as EventParams;
          setTerminals((prev) => applyEvent(prev, params));
          if (eventAffectsSpaces(params.type)) {
            scheduleLoadAppSpaces();
          }
        } else if (msg.method === "missed") {
          const params = msg.params as { terminals?: TerminalRecord[] };
          setTerminals(terminalsToMap(params.terminals ?? []));
          scheduleLoadAppSpaces();
          onSnapshot?.();
        }
      };
      ws.onclose = () => {
        setConnected(false);
        if (disposed) return;
        const schedule = () => {
          if (disposed) return;
          const delay = Math.min(5000, 500 * 2 ** attempt++);
          timer = window.setTimeout(connect, delay);
        };
        if (!opened) {
          void getMe()
            .then((info) => {
              if (disposed) return;
              if (!info) {
                window.dispatchEvent(new Event("herdr-unauthorized"));
              } else {
                schedule();
              }
            })
            .catch(() => schedule());
          return;
        }
        schedule();
      };
      ws.onerror = () => ws.close();
    };
    connect();
    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", onOnline);
      if (timer != null) window.clearTimeout(timer);
      socket?.close();
    };
  }, [active, setTerminals, setConnected, setListError, scheduleLoadAppSpaces, onSnapshot]);
}
