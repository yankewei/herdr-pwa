import { DurableObject } from "cloudflare:workers";
import { renderInstallScript } from "./installer";

export interface Env {
  ASSETS: Fetcher;
  BRIDGE_RELAY: DurableObjectNamespace<BridgeRelay>;
  PAIR_INDEX: DurableObjectNamespace<PairIndex>;
  GITHUB_REPO: string;
}

const MAX_HTTP_BODY_BYTES = 12 * 1024 * 1024; // 12 MiB (supports 8 MB base64 terminal.put)
const MAX_WS_PAYLOAD_BYTES = 512 * 1024; // 512 KiB
const MAX_CLIENT_SOCKETS = 16;
const HTTP_TIMEOUT_MS = 60_000;
const MAX_PAIR_TTL_MS = 10 * 60 * 1000;
const BRIDGE_COOKIE = "hp_bridge";
const BRIDGE_ID_RE = /^[A-Za-z0-9_-]{16,32}$/;
const PING_TEXT = "__herdr_ping__";
const PONG_TEXT = "__herdr_pong__";

const FORWARD_REQUEST_HEADERS = [
  "accept",
  "authorization",
  "content-type",
  "cookie",
  "host",
  "user-agent",
  "x-forwarded-proto",
];

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function apiError(status: number, kind: string, message: string, hint = ""): Response {
  return Response.json({ error: { kind, message, hint } }, { status });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return new Uint8Array(digest);
}

/**
 * Deterministically derives a bridge ID from the bridge's secret.
 * Eliminates registration tables and prevents bridge ID squatting.
 */
async function deriveBridgeId(secret: string): Promise<string> {
  const digest = await sha256Bytes(`herdr-bridge-v1:${secret}`);
  return bytesToBase64Url(digest.subarray(0, 16));
}

function normalizePairCode(input: string): string {
  return input.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

async function hashPairCode(normalizedCode: string): Promise<string> {
  const digest = await sha256Bytes(`herdr-pair-v1:${normalizedCode}`);
  return bytesToHex(digest);
}

function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie");
  if (!raw) return null;
  const prefix = `${name}=`;
  for (const part of raw.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const value = trimmed.slice(prefix.length).trim();
      if (value) return value;
    }
  }
  return null;
}

function readBridgeId(request: Request, url: URL): string | null {
  const candidate =
    request.headers.get("x-herdr-bridge")?.trim() ||
    url.searchParams.get("b")?.trim() ||
    readCookie(request, BRIDGE_COOKIE);
  if (!candidate || !BRIDGE_ID_RE.test(candidate)) return null;
  return candidate;
}

function isValidCloseCode(code: number): boolean {
  return (
    Number.isInteger(code) &&
    ((code >= 1000 && code <= 1003) ||
      (code >= 1007 && code <= 1014) ||
      (code >= 3000 && code <= 4999))
  );
}

function safeClose(ws: WebSocket, code?: number, reason?: string): void {
  try {
    if (code !== undefined && isValidCloseCode(code)) {
      ws.close(code, (reason ?? "").slice(0, 120));
    } else {
      ws.close();
    }
  } catch {
    // Socket already closed.
  }
}

function encodeBinaryFrame(sid: string, payload: Uint8Array): Uint8Array {
  const sidBytes = encoder.encode(sid);
  const frame = new Uint8Array(1 + sidBytes.length + payload.length);
  frame[0] = sidBytes.length;
  frame.set(sidBytes, 1);
  frame.set(payload, 1 + sidBytes.length);
  return frame;
}

function decodeBinaryFrame(buf: ArrayBuffer): { sid: string; payload: Uint8Array } | null {
  const bytes = new Uint8Array(buf);
  if (bytes.length < 2) return null;
  const sidLen = bytes[0];
  if (sidLen === 0 || 1 + sidLen > bytes.length) return null;
  const sid = decoder.decode(bytes.subarray(1, 1 + sidLen));
  const payload = bytes.subarray(1 + sidLen);
  return { sid, payload };
}

// ---------------------------------------------------------------------------
// PairIndex Durable Object: short-lived global lookup from pairing code hash
// to bridgeId so phones (including standalone iOS PWAs) can pair with just
// the 8-character code.
// ---------------------------------------------------------------------------

export class PairIndex extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS pair_codes (
          code_hash TEXT PRIMARY KEY,
          bridge_id TEXT NOT NULL,
          expires_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_pair_expires ON pair_codes (expires_ms);
        CREATE INDEX IF NOT EXISTS idx_pair_bridge ON pair_codes (bridge_id);
      `);
    });
  }

  async register(codeHash: string, bridgeId: string, expiresMs: number): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(codeHash) || !BRIDGE_ID_RE.test(bridgeId)) return;
    const now = Date.now();
    const cappedExpires = Math.min(expiresMs, now + MAX_PAIR_TTL_MS);
    if (cappedExpires <= now) return;

    this.ctx.storage.sql.exec("DELETE FROM pair_codes WHERE expires_ms <= ? OR bridge_id = ?", now, bridgeId);
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO pair_codes (code_hash, bridge_id, expires_ms) VALUES (?, ?, ?)",
      codeHash,
      bridgeId,
      cappedExpires,
    );
  }

  async lookup(codeHash: string): Promise<string | null> {
    if (!/^[0-9a-f]{64}$/.test(codeHash)) return null;
    const now = Date.now();
    const rows = this.ctx.storage.sql
      .exec<{ bridge_id: string }>(
        "SELECT bridge_id FROM pair_codes WHERE code_hash = ? AND expires_ms > ? LIMIT 1",
        codeHash,
        now,
      )
      .toArray();
    return rows[0]?.bridge_id ?? null;
  }

  async remove(codeHash: string): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(codeHash)) return;
    this.ctx.storage.sql.exec("DELETE FROM pair_codes WHERE code_hash = ?", codeHash);
  }

  async clearForBridge(bridgeId: string): Promise<void> {
    if (!BRIDGE_ID_RE.test(bridgeId)) return;
    this.ctx.storage.sql.exec("DELETE FROM pair_codes WHERE bridge_id = ?", bridgeId);
  }
}

// ---------------------------------------------------------------------------
// BridgeRelay Durable Object: one instance per connected herdr-bridge.
// Uses WebSocket Hibernation API so idle bridges incur zero duration charges.
// ---------------------------------------------------------------------------

interface UpstreamAttachment {
  role: "upstream";
  bridgeId: string;
}

interface ClientAttachment {
  role: "client";
  sid: string;
}

type SocketAttachment = UpstreamAttachment | ClientAttachment;

interface PendingHttp {
  resolve: (res: HttpResMsg) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface HttpResMsg {
  t: "http_res";
  id: string;
  status: number;
  headers: [string, string][];
  body_b64: string;
}

interface WsTxtMsg {
  t: "ws_txt";
  sid: string;
  data: string;
}

interface WsCloseMsg {
  t: "ws_close";
  sid: string;
  code?: number;
  reason?: string;
}

interface PairRegMsg {
  t: "pair_reg";
  code_hash: string;
  expires_ms: number;
}

interface PairClearMsg {
  t: "pair_clear";
}

type UpstreamMsg = HttpResMsg | WsTxtMsg | WsCloseMsg | PairRegMsg | PairClearMsg;

export class BridgeRelay extends DurableObject<Env> {
  private pendingHttp = new Map<string, PendingHttp>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keepalive pings reply without waking the Durable Object from hibernation.
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING_TEXT, PONG_TEXT));
  }

  private getUpstream(): WebSocket | null {
    const sockets = this.ctx.getWebSockets("upstream");
    return sockets.length > 0 ? sockets[sockets.length - 1] : null;
  }

  private getClient(sid: string): WebSocket | null {
    const sockets = this.ctx.getWebSockets(`s:${sid}`);
    return sockets[0] ?? null;
  }

  private rejectAllPending(message: string): void {
    for (const [id, pending] of this.pendingHttp) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
      this.pendingHttp.delete(id);
    }
  }

  async fetch(request: Request): Promise<Response> {
    const role = request.headers.get("x-herdr-role");
    const upgrade = request.headers.get("upgrade")?.toLowerCase();

    if (role === "upstream" && upgrade === "websocket") {
      return this.handleUpstreamUpgrade(request);
    }

    if (role === "client" && upgrade === "websocket") {
      return this.handleClientUpgrade(request);
    }

    return this.handleHttpForward(request);
  }

  private handleUpstreamUpgrade(request: Request): Response {
    const bridgeId = request.headers.get("x-herdr-bridge-id") ?? "";
    if (!BRIDGE_ID_RE.test(bridgeId)) {
      return apiError(400, "invalid_params", "invalid bridge id");
    }

    // Close any previous upstream sockets before registering the replacement.
    const existing = this.ctx.getWebSockets("upstream");
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, ["upstream"]);
    server.serializeAttachment({ role: "upstream", bridgeId } satisfies UpstreamAttachment);

    for (const old of existing) {
      safeClose(old, 4000, "replaced");
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private handleClientUpgrade(request: Request): Response {
    const upstream = this.getUpstream();
    if (!upstream) {
      return apiError(
        503,
        "unavailable",
        "your computer's herdr-bridge is offline",
        "start herdr-bridge on your computer and try again",
      );
    }

    const activeClients = this.ctx.getWebSockets("client");
    if (activeClients.length >= MAX_CLIENT_SOCKETS) {
      return apiError(429, "rate_limited", "too many concurrent terminal streams");
    }

    const url = new URL(request.url);
    const pathWithQuery = url.pathname + url.search;
    const headers: [string, string][] = [];
    for (const name of FORWARD_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.push([name, value]);
    }

    const sid = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    this.ctx.acceptWebSocket(server, ["client", `s:${sid}`]);
    server.serializeAttachment({ role: "client", sid } satisfies ClientAttachment);

    try {
      upstream.send(
        JSON.stringify({
          t: "ws_open",
          sid,
          path: pathWithQuery,
          headers,
        }),
      );
    } catch {
      safeClose(server, 1012, "bridge unavailable");
      return apiError(503, "unavailable", "bridge connection failed");
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleHttpForward(request: Request): Promise<Response> {
    const upstream = this.getUpstream();
    if (!upstream) {
      return apiError(
        503,
        "unavailable",
        "your computer's herdr-bridge is offline",
        "start herdr-bridge on your computer and try again",
      );
    }

    const bodyBuf = await request.arrayBuffer();
    if (bodyBuf.byteLength > MAX_HTTP_BODY_BYTES) {
      return apiError(413, "invalid_params", "request body too large");
    }

    const url = new URL(request.url);
    const headers: [string, string][] = [];
    for (const name of FORWARD_REQUEST_HEADERS) {
      const value = request.headers.get(name);
      if (value !== null) headers.push([name, value]);
    }

    const id = crypto.randomUUID();
    const resPromise = new Promise<HttpResMsg>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingHttp.delete(id);
        reject(new Error("bridge request timed out"));
      }, HTTP_TIMEOUT_MS);
      this.pendingHttp.set(id, { resolve, reject, timer });
    });

    try {
      upstream.send(
        JSON.stringify({
          t: "http_req",
          id,
          method: request.method,
          path: url.pathname + url.search,
          headers,
          body_b64: bodyBuf.byteLength > 0 ? bytesToBase64(new Uint8Array(bodyBuf)) : "",
        }),
      );
    } catch {
      const pending = this.pendingHttp.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingHttp.delete(id);
      }
      return apiError(503, "unavailable", "bridge connection failed");
    }

    try {
      const msg = await resPromise;
      const outHeaders = new Headers();
      for (const [k, v] of msg.headers) {
        const lower = k.toLowerCase();
        if (lower === "content-length" || lower === "transfer-encoding" || lower === "connection") continue;
        outHeaders.append(k, v);
      }
      const body = base64ToBytes(msg.body_b64);
      return new Response(body, { status: msg.status, headers: outHeaders });
    } catch (err) {
      const message = err instanceof Error ? err.message : "bridge request failed";
      return apiError(504, "unavailable", message, "check that herdr-bridge is running");
    }
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    if (!att) return;

    if (att.role === "upstream") {
      await this.onUpstreamMessage(att, message);
    } else {
      this.onClientMessage(att, message);
    }
  }

  private async onUpstreamMessage(att: UpstreamAttachment, message: string | ArrayBuffer): Promise<void> {
    if (message instanceof ArrayBuffer) {
      const decoded = decodeBinaryFrame(message);
      if (!decoded) return;
      const client = this.getClient(decoded.sid);
      if (client) {
        try {
          client.send(decoded.payload);
        } catch {
          safeClose(client, 1011, "send failed");
        }
      }
      return;
    }

    let msg: UpstreamMsg;
    try {
      msg = JSON.parse(message) as UpstreamMsg;
    } catch {
      return;
    }

    switch (msg.t) {
      case "http_res": {
        const pending = this.pendingHttp.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingHttp.delete(msg.id);
          pending.resolve(msg);
        }
        break;
      }
      case "ws_txt": {
        const client = this.getClient(msg.sid);
        if (client) {
          try {
            client.send(msg.data);
          } catch {
            safeClose(client, 1011, "send failed");
          }
        }
        break;
      }
      case "ws_close": {
        const client = this.getClient(msg.sid);
        if (client) {
          safeClose(client, msg.code, msg.reason);
        }
        break;
      }
      case "pair_reg": {
        const index = this.env.PAIR_INDEX.getByName("global");
        await index.register(msg.code_hash, att.bridgeId, msg.expires_ms);
        break;
      }
      case "pair_clear": {
        const index = this.env.PAIR_INDEX.getByName("global");
        await index.clearForBridge(att.bridgeId);
        break;
      }
    }
  }

  private onClientMessage(att: ClientAttachment, message: string | ArrayBuffer): void {
    const upstream = this.getUpstream();
    if (!upstream) {
      safeClose(this.getClient(att.sid)!, 1012, "bridge offline");
      return;
    }

    if (message instanceof ArrayBuffer) {
      if (message.byteLength > MAX_WS_PAYLOAD_BYTES) {
        const client = this.getClient(att.sid);
        if (client) safeClose(client, 1009, "message too large");
        return;
      }
      try {
        upstream.send(encodeBinaryFrame(att.sid, new Uint8Array(message)));
      } catch {
        const client = this.getClient(att.sid);
        if (client) safeClose(client, 1012, "bridge disconnected");
      }
      return;
    }

    if (message.length > MAX_WS_PAYLOAD_BYTES) {
      const client = this.getClient(att.sid);
      if (client) safeClose(client, 1009, "message too large");
      return;
    }

    try {
      upstream.send(JSON.stringify({ t: "ws_txt", sid: att.sid, data: message }));
    } catch {
      const client = this.getClient(att.sid);
      if (client) safeClose(client, 1012, "bridge disconnected");
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    const att = ws.deserializeAttachment() as SocketAttachment | null;
    safeClose(ws, code, reason);
    if (!att) return;

    if (att.role === "upstream") {
      // Only tear down clients if no newer upstream socket has replaced this one.
      const remaining = this.ctx.getWebSockets("upstream").filter((s) => s !== ws);
      if (remaining.length === 0) {
        this.rejectAllPending("bridge disconnected");
        for (const client of this.ctx.getWebSockets("client")) {
          safeClose(client, 1012, "bridge disconnected");
        }
      }
    } else {
      const upstream = this.getUpstream();
      if (upstream) {
        try {
          upstream.send(JSON.stringify({ t: "ws_close", sid: att.sid, code, reason }));
        } catch {
          // Upstream already closed.
        }
      }
    }
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    await this.webSocketClose(ws, 1011, "socket error", false);
  }
}

// ---------------------------------------------------------------------------
// Worker entrypoint
// ---------------------------------------------------------------------------

async function handlePair(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "POST") {
    return apiError(405, "invalid_params", "method not allowed");
  }

  const rawText = await request.text();
  if (rawText.length > 16 * 1024) {
    return apiError(413, "invalid_params", "pairing payload too large");
  }

  let parsed: { code?: unknown; name?: unknown };
  try {
    parsed = JSON.parse(rawText) as { code?: unknown; name?: unknown };
  } catch {
    return apiError(400, "invalid_params", "invalid JSON body");
  }

  const normalized = typeof parsed.code === "string" ? normalizePairCode(parsed.code) : "";
  if (normalized.length < 4 || normalized.length > 32) {
    return apiError(400, "invalid_code", "invalid pairing code", "create a new pairing code in Herdr");
  }

  const codeHash = await hashPairCode(normalized);
  const pairIndex = env.PAIR_INDEX.getByName("global");

  // Prefer explicit header/query, then code lookup in PairIndex, then existing cookie.
  let bridgeId =
    request.headers.get("x-herdr-bridge")?.trim() ||
    url.searchParams.get("b")?.trim() ||
    (await pairIndex.lookup(codeHash)) ||
    readCookie(request, BRIDGE_COOKIE);

  if (!bridgeId || !BRIDGE_ID_RE.test(bridgeId)) {
    return apiError(
      400,
      "invalid_code",
      "invalid or expired pairing code",
      "make sure herdr-bridge is running and create a new pairing code in Herdr",
    );
  }

  const headers = new Headers(request.headers);
  headers.set("x-forwarded-proto", url.protocol === "https:" ? "https" : "http");
  headers.set("host", url.host);

  const forwardReq = new Request(url.toString(), {
    method: "POST",
    headers,
    body: rawText,
  });

  const stub = env.BRIDGE_RELAY.getByName(bridgeId);
  const res = await stub.fetch(forwardReq);

  if (res.status === 200) {
    void pairIndex.remove(codeHash);
    const outHeaders = new Headers(res.headers);
    const secure = url.protocol === "https:" ? "; Secure" : "";
    outHeaders.append(
      "Set-Cookie",
      `${BRIDGE_COOKIE}=${bridgeId}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000${secure}`,
    );
    return new Response(res.body, { status: res.status, headers: outHeaders });
  }

  return res;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // One-line installer bound to this Worker's origin.
    if (url.pathname === "/install.sh") {
      const repo = env.GITHUB_REPO || "yankewei/herdr-pwa";
      return new Response(renderInstallScript(url.origin, repo), {
        status: 200,
        headers: {
          "content-type": "text/x-shellscript; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    }

    // Upstream reverse WebSocket from a user's local herdr-bridge.
    if (url.pathname === "/relay/connect") {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return apiError(426, "invalid_params", "expected WebSocket upgrade");
      }
      const auth = request.headers.get("authorization") ?? "";
      const secret = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (secret.length < 32 || secret.length > 256) {
        return apiError(401, "unauthorized", "missing or invalid relay secret");
      }
      const bridgeId = await deriveBridgeId(secret);
      const stub = env.BRIDGE_RELAY.getByName(bridgeId);
      const headers = new Headers(request.headers);
      headers.set("x-herdr-role", "upstream");
      headers.set("x-herdr-bridge-id", bridgeId);
      return stub.fetch(new Request(request.url, { headers }));
    }

    // Pairing endpoint resolves bridgeId via PairIndex so QR & manual codes both work.
    if (url.pathname === "/api/pair") {
      return handlePair(request, env, url);
    }

    // Relay health check when no bridge cookie is set yet.
    if (url.pathname === "/api/health" && !readBridgeId(request, url)) {
      return Response.json({ ok: true, relay: true });
    }

    // All other /api/* HTTP and WebSocket routes go to the user's BridgeRelay DO.
    if (url.pathname.startsWith("/api/")) {
      const bridgeId = readBridgeId(request, url);
      if (!bridgeId) {
        return apiError(401, "unauthorized", "pair this device first", "scan the QR code from Herdr");
      }

      const stub = env.BRIDGE_RELAY.getByName(bridgeId);
      const headers = new Headers(request.headers);
      headers.set("x-forwarded-proto", url.protocol === "https:" ? "https" : "http");
      headers.set("host", url.host);

      if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
        headers.set("x-herdr-role", "client");
        return stub.fetch(new Request(request.url, { headers }));
      }

      return stub.fetch(
        new Request(request.url, {
          method: request.method,
          headers,
          body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
        }),
      );
    }

    // Static PWA assets fallback (most requests are served directly at the edge).
    return env.ASSETS.fetch(request);
  },
};
