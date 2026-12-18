import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  PAIR_PATH,
  PUSH_PATH,
  buildPaneAddressMap,
  listPath,
  pairPath,
  parseRoute,
  resolveTerminalAddress,
  routeUrl,
  terminalPath,
  terminalRouteKey,
} from "../src/app/router";
import type { PaneInfo, TerminalRecord } from "../src/types";

describe("app router", () => {
  it("parses list, pair, push, and terminal routes", () => {
    assert.deepEqual(parseRoute("/", ""), { kind: "list", filter: "all" });
    assert.deepEqual(parseRoute("/", "?filter=blocked"), { kind: "list", filter: "blocked" });
    assert.deepEqual(parseRoute("/", "?filter=live"), { kind: "list", filter: "live" });
    assert.deepEqual(parseRoute("/", "?filter=bogus"), { kind: "list", filter: "all" });
    assert.deepEqual(parseRoute(PAIR_PATH, ""), { kind: "pair" });
    assert.deepEqual(parseRoute(PAIR_PATH, "?code=ABCD-1234"), { kind: "pair", code: "ABCD-1234" });
    assert.deepEqual(parseRoute(PUSH_PATH, ""), { kind: "push" });
    assert.deepEqual(parseRoute("/terminal/pane-1", ""), { kind: "terminal", key: "pane-1" });
    assert.deepEqual(parseRoute("/terminal/mac%2Ft1", ""), { kind: "terminal", key: "mac/t1" });
    assert.deepEqual(parseRoute("/unknown/path", ""), { kind: "list", filter: "all" });
  });

  it("builds URLs and round-trips encoded terminal keys", () => {
    assert.equal(listPath("all"), "/");
    assert.equal(listPath("live"), "/?filter=live");
    assert.equal(pairPath(), "/pair");
    assert.equal(pairPath("ABCD-1234"), "/pair?code=ABCD-1234");
    assert.equal(routeUrl({ kind: "pair" }), "/pair");
    assert.equal(routeUrl({ kind: "pair", code: "ABCD-1234" }), "/pair?code=ABCD-1234");
    assert.equal(routeUrl({ kind: "push" }), "/push");

    const key = "mac/t1 x";
    const path = terminalPath(key);
    assert.equal(path, "/terminal/mac%2Ft1%20x");
    assert.deepEqual(parseRoute(path, ""), { kind: "terminal", key });
    assert.equal(routeUrl({ kind: "terminal", key }), path);
  });

  it("maps terminal addresses to pane ids with address fallback", () => {
    const paneInfo = (paneId: string, spaceId = "s1"): PaneInfo => ({
      paneId,
      tabId: "tab1",
      spaceId,
      spaceName: "Space",
      isOnlyPaneInSpace: true,
    });
    const paneMap = {
      "local/t1": paneInfo("pane-1"),
      "local/t2": paneInfo("pane-2"),
    };
    assert.equal(terminalRouteKey("local/t1", paneMap), "pane-1");
    assert.equal(terminalRouteKey("headless/t3", paneMap), "headless/t3");

    const reverse = buildPaneAddressMap(paneMap);
    const terminals: Record<string, TerminalRecord> = {
      "local/t1": { address: "local/t1", state: "live" },
      "headless/t3": { address: "headless/t3", state: "live" },
    };
    assert.equal(resolveTerminalAddress("pane-1", terminals, reverse), "local/t1");
    assert.equal(resolveTerminalAddress("pane-2", terminals, reverse), null);
    assert.equal(resolveTerminalAddress("headless/t3", terminals, reverse), "headless/t3");
    assert.equal(resolveTerminalAddress("missing", terminals, reverse), null);
  });
});
