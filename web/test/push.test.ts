import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { detectPushSupport, isIosDevice, isStandalonePwa } from "../src/push";

const originalWindow = globalThis.window;
const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const originalNotification = (globalThis as Record<string, unknown>).Notification;

function setEnv(opts: {
  ua?: string;
  platform?: string;
  maxTouchPoints?: number;
  standalone?: boolean;
  isSecureContext?: boolean;
  hasSW?: boolean;
  hasPush?: boolean;
  hasNotification?: boolean;
  permission?: NotificationPermission;
  displayStandalone?: boolean;
}) {
  const nav: Record<string, unknown> = {
    userAgent: opts.ua ?? "Mozilla/5.0 (Macintosh; Intel Mac OS X)",
    platform: opts.platform ?? "MacIntel",
    maxTouchPoints: opts.maxTouchPoints ?? 0,
    standalone: opts.standalone ?? false,
  };
  if (opts.hasSW ?? true) nav.serviceWorker = {};

  Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true });

  const win: Record<string, unknown> = {
    isSecureContext: opts.isSecureContext ?? true,
    matchMedia: (q: string) => ({ matches: Boolean(opts.displayStandalone) && q.includes("standalone") }),
  };
  if (opts.hasPush ?? true) win.PushManager = function PushManager() {};
  if (opts.hasNotification ?? true) {
    win.Notification = { permission: opts.permission ?? "default" };
    (globalThis as Record<string, unknown>).Notification = win.Notification;
  } else {
    delete (globalThis as Record<string, unknown>).Notification;
  }
  (globalThis as Record<string, unknown>).window = win;
}

describe("push support detection", () => {
  afterEach(() => {
    (globalThis as Record<string, unknown>).window = originalWindow;
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    if (originalNotification === undefined) delete (globalThis as Record<string, unknown>).Notification;
    else (globalThis as Record<string, unknown>).Notification = originalNotification;
  });

  it("detects iOS devices including iPadOS desktop-class UA", () => {
    setEnv({ ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)" });
    assert.equal(isIosDevice(), true);

    setEnv({ ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", platform: "MacIntel", maxTouchPoints: 5 });
    assert.equal(isIosDevice(), true);

    setEnv({ ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", platform: "MacIntel", maxTouchPoints: 0 });
    assert.equal(isIosDevice(), false);
  });

  it("detects standalone PWA mode and all 5 push support states", () => {
    setEnv({ isSecureContext: false });
    assert.equal(detectPushSupport(), "needs-https");

    setEnv({ ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", standalone: false, displayStandalone: false });
    assert.equal(isStandalonePwa(), false);
    assert.equal(detectPushSupport(), "ios-needs-install");

    setEnv({ ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)", standalone: true });
    assert.equal(isStandalonePwa(), true);
    assert.equal(detectPushSupport(), "ready");

    setEnv({ hasPush: false });
    assert.equal(detectPushSupport(), "unsupported");

    setEnv({ permission: "denied" });
    assert.equal(detectPushSupport(), "denied");

    setEnv({ permission: "granted" });
    assert.equal(detectPushSupport(), "ready");
  });
});
