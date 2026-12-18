import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildPaneMap,
  groupTerminalsByProject,
  parseWhereLabel,
  pathToProjectName,
  projectAvatar,
  projectToneIndex,
  shortenPath,
  terminalMachine,
  visibleLabels,
} from "../src/grouping";
import type { AppSpace, TerminalRecord } from "../src/types";

function makeTerminal(overrides: Partial<TerminalRecord> & { address: string }): TerminalRecord {
  return {
    state: "live",
    ...overrides,
  };
}

describe("grouping utilities", () => {
  it("extracts remote machine prefix from address", () => {
    assert.equal(terminalMachine("t1"), null);
    assert.equal(terminalMachine("mac-mini/t1"), "mac-mini");
    assert.equal(terminalMachine("/t1"), null);
  });

  it("parses where labels into project and optional tab", () => {
    assert.equal(parseWhereLabel(undefined), null);
    assert.equal(parseWhereLabel("   "), null);
    assert.deepEqual(parseWhereLabel("herdr-pwa"), { project: "herdr-pwa" });
    assert.deepEqual(parseWhereLabel("herdr-pwa / 2"), { project: "herdr-pwa", tab: "2" });
    assert.deepEqual(parseWhereLabel("a / b / dev"), { project: "a / b", tab: "dev" });
  });

  it("maps paths to project names and shortens home prefixes", () => {
    assert.equal(pathToProjectName("/Users/alice"), "~");
    assert.equal(pathToProjectName("/home/bob/"), "~");
    assert.equal(pathToProjectName("/Users/alice/code/herdr-pwa/"), "herdr-pwa");
    assert.equal(pathToProjectName("/"), "/");
    assert.equal(pathToProjectName(""), null);

    assert.equal(shortenPath("/Users/alice"), "~");
    assert.equal(shortenPath("/Users/alice/code/app/"), "~/code/app");
    assert.equal(shortenPath("C:\\Users\\alice\\work"), "~/work");
    assert.equal(shortenPath("/var/log/"), "/var/log");
  });

  it("filters internal and redundant labels", () => {
    const t = makeTerminal({
      address: "t1",
      labels: {
        "herdr.space": "s1",
        where: "herdr-pwa / 1",
        project: "herdr-pwa",
        role: "reviewer",
        env: "prod",
      },
    });
    assert.deepEqual(visibleLabels(t, "herdr-pwa"), [
      ["role", "reviewer"],
      ["env", "prod"],
    ]);
    assert.deepEqual(visibleLabels(t, "other-proj"), [
      ["project", "herdr-pwa"],
      ["role", "reviewer"],
      ["env", "prod"],
    ]);
  });

  it("extracts project avatars including leading emoji and deterministic tone index", () => {
    assert.equal(projectAvatar("herdr-pwa"), "H");
    assert.equal(projectAvatar("🚀 deploy"), "🚀");
    assert.equal(projectAvatar("~"), "~");
    assert.equal(projectAvatar("/"), "/");
    assert.equal(projectAvatar("   "), "?");
    assert.equal(projectToneIndex("herdr-pwa"), projectToneIndex("herdr-pwa"));
    const idx = projectToneIndex("herdr-pwa");
    assert.ok(idx >= 0 && idx < 6);
  });

  it("builds pane map from Herdr spaces with isOnlyPaneInSpace flag", () => {
    const spaces: AppSpace[] = [
      {
        id: "s1",
        name: "Alpha",
        folder: "/Users/alice/alpha",
        tabs: [
          {
            id: "tab1",
            name: "Main",
            active: true,
            terminals: [{ terminal: "t1", pane: "p1" }],
          },
        ],
      },
      {
        id: "s2",
        name: "",
        folder: "/Users/alice/beta",
        tabs: [
          {
            id: "tab2",
            name: "1",
            terminals: [
              { terminal: "t2", pane: "p2" },
              { terminal: "t3", pane: "p3" },
            ],
          },
        ],
      },
    ];
    const map = buildPaneMap(spaces);
    assert.equal(map.t1.spaceName, "Alpha");
    assert.equal(map.t1.isOnlyPaneInSpace, true);
    assert.equal(map.t2.spaceName, "beta");
    assert.equal(map.t2.isOnlyPaneInSpace, false);
    assert.equal(map.t3.paneId, "p3");
  });

  it("groups terminals by spaces, inherits parent project safely, and prioritizes blocked/live", () => {
    const spaces: AppSpace[] = [
      {
        id: "s-empty",
        name: "EmptySpace",
        folder: "/Users/alice/empty",
        tabs: [],
      },
      {
        id: "s-main",
        name: "MainSpace",
        folder: "/Users/alice/main",
        tabs: [
          {
            id: "tab1",
            name: "1",
            active: true,
            terminals: [{ terminal: "t-space", pane: "p1" }],
          },
        ],
      },
    ];

    const terminals: Record<string, TerminalRecord> = {
      "t-space": makeTerminal({ address: "t-space", cwd: "/Users/alice/main" }),
      "t-parent": makeTerminal({
        address: "t-parent",
        labels: { where: "AgentProj / 1" },
        cwd: "/Users/alice/agent",
      }),
      "t-child": makeTerminal({
        address: "t-child",
        parent: "t-parent",
        cwd: "/Users/alice/agent/sub",
        status: { state: "blocked", kind: "approval" },
      }),
      "t-cycle": makeTerminal({
        address: "t-cycle",
        parent: "t-cycle",
        cwd: "/Users/alice/cycle",
      }),
      "t-done": makeTerminal({
        address: "t-done",
        state: "finished",
        cwd: "/Users/alice/old",
      }),
    };

    const allGroups = groupTerminalsByProject(terminals, { spaces });
    // Blocked group comes first among live groups
    assert.equal(allGroups[0].name, "AgentProj");
    assert.equal(allGroups[0].blockedCount, 1);
    assert.equal(allGroups[0].terminals.length, 2);
    // Blocked terminal sorted before non-blocked live terminal inside group
    assert.equal(allGroups[0].terminals[0].terminal.address, "t-child");
    assert.equal(allGroups[0].terminals[0].cwdHint, "~/agent/sub");

    // Empty space still appears when unfiltered
    assert.ok(allGroups.some((g) => g.spaceId === "s-empty" && g.terminals.length === 0));
    // Finished-only group appears last
    assert.equal(allGroups[allGroups.length - 1].name, "old");

    // Blocked-only filter excludes empty spaces and non-blocked terminals
    const blockedGroups = groupTerminalsByProject(terminals, { blockedOnly: true, spaces });
    assert.equal(blockedGroups.length, 1);
    assert.equal(blockedGroups[0].terminals.length, 1);
    assert.equal(blockedGroups[0].terminals[0].terminal.address, "t-child");

    // Live-only filter excludes finished terminals
    const liveGroups = groupTerminalsByProject(terminals, { liveOnly: true, spaces });
    assert.ok(!liveGroups.some((g) => g.name === "old"));
  });
});
