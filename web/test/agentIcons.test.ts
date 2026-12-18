import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveAgentIcon, resolveAgentIconByKey } from "../src/agentIcons";
import type { TerminalRecord } from "../src/types";

describe("agentIcons resolution", () => {
  it("resolves by status.app, template, foreground, argv, and title in priority order", () => {
    const byApp: TerminalRecord = {
      address: "t1",
      state: "live",
      status: { state: "working", app: "Claude Code" },
      template: "codex",
    };
    assert.equal(resolveAgentIcon(byApp).key, "claude");

    const byTemplate: TerminalRecord = {
      address: "t2",
      state: "live",
      template: "agy",
    };
    assert.equal(resolveAgentIcon(byTemplate).key, "antigravity");

    const byFgArgv: TerminalRecord = {
      address: "t3",
      state: "live",
      foreground: { pid: 42, name: "node", argv: ["node", "--max-old-space-size=4096", "/usr/local/bin/codex.mjs"] },
    };
    assert.equal(resolveAgentIcon(byFgArgv).key, "codex");

    const byWinExe: TerminalRecord = {
      address: "t4",
      state: "live",
      argv: ["C:\\Program Files\\gemini.exe"],
    };
    assert.equal(resolveAgentIcon(byWinExe).key, "gemini");

    const byOcTitle: TerminalRecord = {
      address: "t5",
      state: "live",
      title: "OC | refactor",
    };
    assert.equal(resolveAgentIcon(byOcTitle).key, "opencode");
  });

  it("falls back to generic agent when OSC status is present, or shell otherwise", () => {
    assert.equal(
      resolveAgentIcon({ address: "t1", state: "live", status: { state: "working" } }).key,
      "agent",
    );
    assert.equal(resolveAgentIcon({ address: "t2", state: "live", title: "Agent session" }).key, "shell");
    assert.equal(resolveAgentIcon({ address: "t3", state: "live" }).isAgent, false);
    assert.equal(resolveAgentIconByKey("unknown").isAgent, false);
  });
});
