import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { ApiError, describeError, getMe, pairDevice, putTerminalFile, rpc } from "../src/api";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

describe("api client", () => {
  let dispatchedEvents: string[] = [];

  beforeEach(() => {
    dispatchedEvents = [];
    (globalThis as unknown as { window: unknown }).window = {
      dispatchEvent(ev: Event) {
        dispatchedEvents.push(ev.type);
        return true;
      },
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    (globalThis as unknown as { window: unknown }).window = originalWindow;
  });

  it("formats ApiError and generic errors cleanly", () => {
    const withHint = new ApiError({ kind: "invalid_code", message: "bad code", hint: "create a new one" }, 400);
    assert.equal(describeError(withHint), "bad code · create a new one");
    const noHint = new ApiError({ kind: "internal", message: "boom" }, 500);
    assert.equal(describeError(noHint), "boom");
    assert.equal(describeError(new Error("plain")), "plain");
  });

  it("returns null on 401 from getMe and dispatches herdr-unauthorized on rpc 401", async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === "/api/me") {
        return new Response(JSON.stringify({ error: { kind: "unauthorized", message: "pair first" } }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ error: { kind: "unauthorized", message: "revoked" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const me = await getMe();
    assert.equal(me, null);
    assert.deepEqual(dispatchedEvents, []);

    await assert.rejects(() => rpc("terminal.list"), (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 401);
      assert.equal(err.kind, "unauthorized");
      return true;
    });
    assert.deepEqual(dispatchedEvents, ["herdr-unauthorized"]);
  });

  it("sends JSON-RPC payloads and pair requests properly", async () => {
    const calls: { url: string; body: string }[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: String(input), body: String(init?.body ?? "") });
      return new Response(JSON.stringify({ ok: true, terminals: [] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    await pairDevice("ABCD-1234", "iPhone");
    const res = await rpc<{ ok: boolean }>("terminal.list", { all: true });
    assert.equal(res.ok, true);
    assert.equal(calls[0].url, "/api/pair");
    assert.deepEqual(JSON.parse(calls[0].body), { code: "ABCD-1234", name: "iPhone" });
    assert.equal(calls[1].url, "/api/rpc");
    assert.deepEqual(JSON.parse(calls[1].body), { method: "terminal.list", params: { all: true } });
  });

  it("encodes terminal.put uploads as base64 and rejects oversized non-image files", async () => {
    let sentBody: { method: string; params: { terminal: string; name: string; data: string } } | null = null;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body ?? ""));
      return new Response(JSON.stringify({ path: "/tmp/hello.txt", bytes: 5 }), { status: 200 });
    }) as typeof fetch;

    const smallFile = new File(["hello"], "hello.txt", { type: "text/plain" });
    const putRes = await putTerminalFile("t1", smallFile);
    assert.equal(putRes.path, "/tmp/hello.txt");
    assert.equal(sentBody!.method, "terminal.put");
    assert.equal(sentBody!.params.terminal, "t1");
    assert.equal(sentBody!.params.name, "hello.txt");
    assert.equal(sentBody!.params.data, btoa("hello"));

    const hugeFile = new File([new Uint8Array(8 * 1024 * 1024 + 1)], "huge.bin", {
      type: "application/octet-stream",
    });
    await assert.rejects(() => putTerminalFile("t1", hugeFile), /8 MB limit/);
  });
});
