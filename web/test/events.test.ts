import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyEvent,
  bridgeHost,
  detectDeviceName,
  eventAffectsSpaces,
  sortBlockedTerminals,
  terminalsToMap,
} from "../src/app/events";
import type { TerminalRecord } from "../src/types";

describe("app events and state helpers", () => {
  it("applies created, status, title, labels, size, foreground, finished, and removed events", () => {
    let state: Record<string, TerminalRecord> = {};

    state = applyEvent(state, {
      seq: 1,
      type: "created",
      data: { address: "t1", state: "live", name: "dev" },
    });
    assert.equal(state.t1.name, "dev");

    state = applyEvent(state, {
      seq: 2,
      type: "status",
      terminal: "t1",
      data: { status: { state: "blocked", kind: "approval" }, reported: true, status_ms: 1000 },
    });
    assert.equal(state.t1.status?.state, "blocked");
    assert.equal(state.t1.reported, true);
    assert.equal(state.t1.status_ms, 1000);

    state = applyEvent(state, {
      seq: 3,
      type: "title",
      terminal: "t1",
      data: { title: "Claude Code" },
    });
    assert.equal(state.t1.title, "Claude Code");

    state = applyEvent(state, {
      seq: 4,
      type: "size",
      terminal: "t1",
      data: { cols: 120, rows: 40 },
    });
    assert.equal(state.t1.cols, 120);
    assert.equal(state.t1.rows, 40);

    state = applyEvent(state, {
      seq: 5,
      type: "foreground",
      terminal: "t1",
      data: { pid: 99, name: "cargo", argv: ["cargo", "test"] },
    });
    assert.equal(state.t1.foreground?.name, "cargo");

    state = applyEvent(state, {
      seq: 6,
      type: "keep",
      terminal: "t1",
      data: { keep: true },
    });
    assert.equal(state.t1.keep, true);

    state = applyEvent(state, {
      seq: 7,
      type: "labels",
      terminal: "t1",
      data: { labels: { env: "dev" } },
    });
    assert.deepEqual(state.t1.labels, { env: "dev" });

    state = applyEvent(state, {
      seq: 8,
      type: "finished",
      terminal: "t1",
      data: { reason: "exited", exit_code: 0, finished_ms: 2000 },
    });
    assert.equal(state.t1.state, "finished");
    assert.equal(state.t1.exit_code, 0);
    assert.equal(state.t1.foreground, null);

    // Ignored event types return the exact same reference
    const beforeDoc = state;
    state = applyEvent(state, { seq: 9, type: "doc", terminal: "t1", data: {} });
    assert.equal(state, beforeDoc);

    state = applyEvent(state, { seq: 10, type: "removed", terminal: "t1", data: {} });
    assert.equal(state.t1, undefined);
  });

  it("detects device names, bridge hosts, and sorts blocked terminals oldest first", () => {
    assert.equal(detectDeviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)"), "iPhone");
    assert.equal(detectDeviceName("Mozilla/5.0 (Linux; Android 15)"), "Android");
    assert.equal(detectDeviceName("Mozilla/5.0 (Macintosh; Intel Mac OS X)"), "Mac");
    assert.equal(detectDeviceName("CustomAgent/1.0"), "Phone");

    assert.equal(bridgeHost("https://herdr-pwa.example.com/path"), "herdr-pwa.example.com");
    assert.equal(bridgeHost("not-a-url"), "not-a-url");

    const map = terminalsToMap([
      { address: "t2", state: "live", status: { state: "blocked" }, status_ms: 200 },
      { address: "t1", state: "live", status: { state: "blocked" }, status_ms: 100 },
      { address: "t3", state: "live", status: { state: "working" }, status_ms: 50 },
      { address: "t4", state: "finished", status: { state: "blocked" }, status_ms: 10 },
    ]);
    assert.deepEqual(
      sortBlockedTerminals(Object.values(map)).map((t) => t.address),
      ["t1", "t2"],
    );

    assert.equal(eventAffectsSpaces("created"), true);
    assert.equal(eventAffectsSpaces("finished"), true);
    assert.equal(eventAffectsSpaces("status"), false);
  });
});
