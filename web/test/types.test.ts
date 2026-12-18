import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { effectiveStatus, statusBadge, terminalSubtitle, terminalTitle, type TerminalRecord } from "../src/types";

describe("types status and title helpers", () => {
  it("resolves effectiveStatus from status or blocked record fallback", () => {
    const direct: TerminalRecord = {
      address: "t1",
      state: "live",
      status: { state: "working", progress: 40 },
    };
    assert.deepEqual(effectiveStatus(direct), { state: "working", progress: 40 });

    const fromRecords: TerminalRecord = {
      address: "t2",
      state: "live",
      status: null,
      records: {
        a: { state: "idle" },
        b: { state: "blocked", kind: "input", msg: "Confirm?" },
      },
    };
    assert.equal(effectiveStatus(fromRecords)?.state, "blocked");
    assert.equal(effectiveStatus({ address: "t3", state: "live" }), null);
  });

  it("formats statusBadge for live and finished states", () => {
    assert.deepEqual(statusBadge({ address: "t1", state: "live" }), { word: "live", tone: "live" });
    assert.deepEqual(
      statusBadge({ address: "t1", state: "live", status: { state: "working", progress: 75 } }),
      { word: "working 75%", tone: "working" },
    );
    assert.deepEqual(
      statusBadge({ address: "t1", state: "live", status: { state: "blocked", kind: "permission" } }),
      { word: "blocked · permission", tone: "blocked" },
    );
    assert.deepEqual(
      statusBadge({ address: "t1", state: "live", status: { state: "done" } }),
      { word: "done", tone: "done" },
    );
    assert.deepEqual(
      statusBadge({ address: "t1", state: "live", status: { state: "error" } }),
      { word: "error", tone: "error" },
    );
    assert.deepEqual(
      statusBadge({ address: "t1", state: "finished", exit_code: 0 }),
      { word: "exited", tone: "done" },
    );
    assert.deepEqual(
      statusBadge({ address: "t1", state: "finished", exit_code: 1 }),
      { word: "exit 1", tone: "error" },
    );
    assert.deepEqual(
      statusBadge({ address: "t1", state: "finished", reason: "killed" }),
      { word: "killed", tone: "error" },
    );
    assert.deepEqual(
      statusBadge({ address: "t1", state: "finished", signal: 15 }),
      { word: "signal 15", tone: "error" },
    );
  });

  it("computes terminalTitle and terminalSubtitle priority order", () => {
    assert.equal(terminalTitle({ address: "t1", state: "live", name: "dev", title: "zsh", cwd: "/a/b" }), "dev");
    assert.equal(terminalTitle({ address: "t1", state: "live", title: "vim", cwd: "/a/b" }), "vim");
    assert.equal(terminalTitle({ address: "t1", state: "live", cwd: "/Users/me/proj" }), "proj");
    assert.equal(terminalTitle({ address: "t1", state: "live" }), "t1");

    assert.equal(
      terminalSubtitle({
        address: "t1",
        state: "live",
        status: { state: "blocked", msg: "Waiting for approval" },
        name: "dev",
        title: "ignored",
      }),
      "Waiting for approval",
    );
    assert.equal(
      terminalSubtitle({ address: "t1", state: "live", name: "dev", title: "Build logs" }),
      "Build logs",
    );
    assert.equal(
      terminalSubtitle({ address: "t1", state: "live", foreground: { pid: 1, name: "cargo", argv: ["cargo"] } }),
      "cargo",
    );
    assert.equal(terminalSubtitle({ address: "t1", state: "live", argv: ["npm", "run", "dev"] }), "npm run dev");
  });
});
