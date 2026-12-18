import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  clampTerminalFontSize,
  getSavedObserveOnlyPref,
  getSavedTerminalFontSize,
  getSavedWakeLockPref,
  MAX_TERM_FONT_SIZE,
  MIN_TERM_FONT_SIZE,
  saveObserveOnlyPref,
  saveTerminalFontSize,
  saveWakeLockPref,
} from "../src/native";

const originalWindow = globalThis.window;

describe("native preferences and clamping", () => {
  const store = new Map<string, string>();

  beforeEach(() => {
    store.clear();
    (globalThis as unknown as { window: unknown }).window = {
      innerWidth: 430,
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    };
  });

  afterEach(() => {
    (globalThis as unknown as { window: unknown }).window = originalWindow;
  });

  it("clamps and persists terminal font size", () => {
    assert.equal(clampTerminalFontSize(3), MIN_TERM_FONT_SIZE);
    assert.equal(clampTerminalFontSize(40), MAX_TERM_FONT_SIZE);
    assert.equal(clampTerminalFontSize(14.6), 15);

    assert.equal(getSavedTerminalFontSize(), 13);
    saveTerminalFontSize(16);
    assert.equal(getSavedTerminalFontSize(), 16);

    store.set("herdr:term-font-size", "999");
    assert.equal(getSavedTerminalFontSize(), 13);
  });

  it("persists wake-lock and observe-only preferences with safe defaults", () => {
    assert.equal(getSavedWakeLockPref(), true);
    saveWakeLockPref(false);
    assert.equal(getSavedWakeLockPref(), false);
    saveWakeLockPref(true);
    assert.equal(getSavedWakeLockPref(), true);

    assert.equal(getSavedObserveOnlyPref(), false);
    saveObserveOnlyPref(true);
    assert.equal(getSavedObserveOnlyPref(), true);
    saveObserveOnlyPref(false);
    assert.equal(getSavedObserveOnlyPref(), false);
  });
});
