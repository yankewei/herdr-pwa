import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import {
  PING_TEXT,
  PONG_TEXT,
  bytesToBase64,
  decodeBinaryFrame,
  encodeBinaryFrame,
  hashPairCode,
  normalizePairCode,
} from "../src/protocol.ts";

const BUNDLE_PATH = resolve(import.meta.dirname, "../.cloudflare/output/v1/workers/default/bundle/index.js");

function waitForMessage(ws: WebSocket, label: string, timeoutMs = 5000): Promise<string | ArrayBuffer | Uint8Array> {
  return new Promise((resolveMsg, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for WebSocket message (${label})`)), timeoutMs);
    ws.addEventListener(
      "message",
      (ev) => {
        clearTimeout(timer);
        resolveMsg(ev.data as string | ArrayBuffer | Uint8Array);
      },
      { once: true },
    );
  });
}

describe("Cloudflare Worker integration (Miniflare)", () => {
  let mf: Miniflare;

  before(async () => {
    mf = new Miniflare(
      convertV4MiniflareOptions({
        workers: [
          {
            name: "herdr-pwa",
            modules: true,
            scriptPath: BUNDLE_PATH,
            compatibilityDate: "2025-12-01",
            bindings: {
              GITHUB_REPO: "yankewei/herdr-pwa",
            },
            durableObjects: {
              BRIDGE_RELAY: { className: "BridgeRelay", useSQLite: true },
              PAIR_INDEX: { className: "PairIndex", useSQLite: true },
            },
            serviceBindings: {
              ASSETS: () => new Response("<html>pwa</html>", { headers: { "content-type": "text/html" } }),
            },
          },
        ],
      }),
    );
    await mf.ready;
  });

  after(async () => {
    await mf.dispose();
  });

  it("serves /install.sh, relay /api/health, and rejects unauthenticated /api/me", async () => {
    const installRes = await mf.dispatchFetch("https://relay.test/install.sh");
    assert.equal(installRes.status, 200);
    assert.equal(installRes.headers.get("cache-control"), "no-cache");
    const script = await installRes.text();
    assert.ok(script.includes("https://relay.test"));

    const healthRes = await mf.dispatchFetch("https://relay.test/api/health");
    assert.equal(healthRes.status, 200);
    assert.deepEqual(await healthRes.json(), { ok: true, relay: true });

    const meRes = await mf.dispatchFetch("https://relay.test/api/me");
    assert.equal(meRes.status, 401);

    const staticRes = await mf.dispatchFetch("https://relay.test/");
    assert.equal(staticRes.status, 200);
    assert.equal(await staticRes.text(), "<html>pwa</html>");
  });

  it("validates /relay/connect upgrades and secret length", async () => {
    const nonWs = await mf.dispatchFetch("https://relay.test/relay/connect");
    assert.equal(nonWs.status, 426);

    const shortSecret = await mf.dispatchFetch("https://relay.test/relay/connect", {
      headers: { upgrade: "websocket", authorization: "Bearer short" },
    });
    assert.equal(shortSecret.status, 401);
  });

  it("runs full pair_reg -> /api/pair -> HTTP forward -> WS text/binary multiplexing flow", async () => {
    const secret = "s".repeat(64);
    const upRes = await mf.dispatchFetch("https://relay.test/relay/connect", {
      headers: { upgrade: "websocket", authorization: `Bearer ${secret}` },
    });
    assert.equal(upRes.status, 101);
    const upstream = upRes.webSocket as unknown as WebSocket & { accept(): void };
    assert.ok(upstream);
    upstream.accept();

    // Auto-response keepalive ping/pong
    const pongPromise = waitForMessage(upstream, "pong");
    upstream.send(PING_TEXT);
    assert.equal(await pongPromise, PONG_TEXT);

    // Register a pairing code via PairIndex DO
    const pairCode = "WXYZ-2345";
    const codeHash = await hashPairCode(normalizePairCode(pairCode));
    upstream.send(
      JSON.stringify({
        t: "pair_reg",
        code_hash: codeHash,
        expires_ms: Date.now() + 60_000,
      }),
    );

    // Give PairIndex DO a brief moment to commit the SQL row
    await new Promise((r) => setTimeout(r, 50));

    // Start /api/pair from a phone without a bridge cookie (uses PairIndex lookup)
    const pairReqPromise = mf.dispatchFetch("https://relay.test/api/pair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: pairCode, name: "Test iPhone" }),
    });

    // Upstream receives http_req and replies with http_res + hp_token cookie
    const httpReqRaw = await waitForMessage(upstream, "http_req");
    const httpReq = JSON.parse(String(httpReqRaw)) as { t: string; id: string; method: string; path: string };
    assert.equal(httpReq.t, "http_req");
    assert.equal(httpReq.method, "POST");
    assert.equal(httpReq.path, "/api/pair");

    upstream.send(
      JSON.stringify({
        t: "http_res",
        id: httpReq.id,
        status: 200,
        headers: [
          ["content-type", "application/json"],
          ["set-cookie", "hp_token=tok123; Path=/; HttpOnly; SameSite=Strict; Secure"],
        ],
        body_b64: bytesToBase64(new TextEncoder().encode(JSON.stringify({ device: { id: "dev1", name: "Test iPhone" } }))),
      }),
    );

    const pairRes = await pairReqPromise;
    assert.equal(pairRes.status, 200);
    const setCookies = pairRes.headers.getSetCookie();
    const bridgeCookie = setCookies.find((c) => c.startsWith("hp_bridge="));
    assert.ok(bridgeCookie, "expected hp_bridge cookie");
    const bridgeId = bridgeCookie.split(";")[0].slice("hp_bridge=".length);
    assert.ok(bridgeId.length >= 16);

    // Open a client WebSocket using the hp_bridge cookie.
    // ws_open is sent upstream before the 101 response is returned, so listen first.
    const wsOpenPromise = waitForMessage(upstream, "ws_open");
    const clientWsRes = await mf.dispatchFetch("https://relay.test/api/attach?terminal=t1", {
      headers: {
        upgrade: "websocket",
        cookie: `hp_bridge=${bridgeId}; hp_token=tok123`,
      },
    });
    assert.equal(clientWsRes.status, 101);
    const clientWs = clientWsRes.webSocket as unknown as WebSocket & { accept(): void };
    assert.ok(clientWs);
    clientWs.accept();

    const wsOpenRaw = await wsOpenPromise;
    const wsOpen = JSON.parse(String(wsOpenRaw)) as { t: string; sid: string; path: string };
    assert.equal(wsOpen.t, "ws_open");
    assert.equal(wsOpen.path, "/api/attach?terminal=t1");
    const { sid } = wsOpen;

    // Upstream -> Client text frame
    const clientTextPromise = waitForMessage(clientWs, "client_txt");
    upstream.send(JSON.stringify({ t: "ws_txt", sid, data: '{"type":"ready"}' }));
    assert.equal(await clientTextPromise, '{"type":"ready"}');

    // Client -> Upstream binary frame (multiplexed with sid header)
    const upBinPromise = waitForMessage(upstream, "upstream_bin");
    clientWs.send(new Uint8Array([0, 65, 66, 67]));
    const upBin = await upBinPromise;
    const upBytes = upBin instanceof ArrayBuffer ? upBin : (upBin as Uint8Array).buffer.slice((upBin as Uint8Array).byteOffset, (upBin as Uint8Array).byteOffset + (upBin as Uint8Array).byteLength);
    const decoded = decodeBinaryFrame(upBytes as ArrayBuffer);
    assert.ok(decoded);
    assert.equal(decoded.sid, sid);
    assert.deepEqual(Array.from(decoded.payload), [0, 65, 66, 67]);

    // Upstream -> Client binary frame
    const clientBinPromise = waitForMessage(clientWs, "client_bin");
    upstream.send(encodeBinaryFrame(sid, new Uint8Array([0, 88, 89])));
    const clientBin = await clientBinPromise;
    const clientBytes = clientBin instanceof ArrayBuffer ? new Uint8Array(clientBin) : new Uint8Array(clientBin as Uint8Array);
    assert.deepEqual(Array.from(clientBytes), [0, 88, 89]);

    // Closing upstream causes subsequent HTTP requests to return 503 offline
    upstream.close(1000, "bye");
    await new Promise((r) => setTimeout(r, 50));
    const offlineRes = await mf.dispatchFetch("https://relay.test/api/me", {
      headers: { cookie: `hp_bridge=${bridgeId}` },
    });
    assert.equal(offlineRes.status, 503);
  });
});
