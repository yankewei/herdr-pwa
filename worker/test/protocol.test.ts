import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  BRIDGE_ID_RE,
  base64ToBytes,
  bytesToBase64,
  decodeBinaryFrame,
  deriveBridgeId,
  encodeBinaryFrame,
  hashPairCode,
  isValidCloseCode,
  normalizePairCode,
  readBridgeId,
  readCookie,
} from "../src/protocol.ts";
import { renderInstallScript } from "../src/installer.ts";

describe("worker protocol utilities", () => {
  it("derives deterministic valid bridge IDs from secrets", async () => {
    const id1 = await deriveBridgeId("a".repeat(64));
    const id2 = await deriveBridgeId("a".repeat(64));
    const id3 = await deriveBridgeId("b".repeat(64));
    assert.equal(id1, id2);
    assert.notEqual(id1, id3);
    assert.match(id1, BRIDGE_ID_RE);
  });

  it("normalizes and hashes pairing codes consistently", async () => {
    assert.equal(normalizePairCode("ab-cd 1234"), "ABCD1234");
    const h1 = await hashPairCode(normalizePairCode("ab-cd-1234"));
    const h2 = await hashPairCode("ABCD1234");
    assert.equal(h1, h2);
    assert.match(h1, /^[0-9a-f]{64}$/);
  });

  it("round-trips base64 and binary multiplexed frames", () => {
    const raw = new Uint8Array([0, 1, 127, 128, 255]);
    assert.deepEqual(Array.from(base64ToBytes(bytesToBase64(raw))), Array.from(raw));
    assert.equal(base64ToBytes("").length, 0);

    const frame = encodeBinaryFrame("sid123456789", raw);
    const decoded = decodeBinaryFrame(frame.buffer);
    assert.ok(decoded);
    assert.equal(decoded.sid, "sid123456789");
    assert.deepEqual(Array.from(decoded.payload), Array.from(raw));

    assert.equal(decodeBinaryFrame(new Uint8Array([]).buffer), null);
    assert.equal(decodeBinaryFrame(new Uint8Array([0, 1]).buffer), null);
    assert.equal(decodeBinaryFrame(new Uint8Array([10, 65]).buffer), null);
  });

  it("reads bridge IDs with header > query > cookie precedence and validates format", () => {
    const valid1 = "AAAAAAAAAAAAAAAAAAAAAA";
    const valid2 = "BBBBBBBBBBBBBBBBBBBBBB";
    const valid3 = "CCCCCCCCCCCCCCCCCCCCCC";

    const req1 = new Request(`https://example.com/api/me?b=${valid2}`, {
      headers: {
        "x-herdr-bridge": valid1,
        cookie: `foo=1; hp_bridge=${valid3}`,
      },
    });
    assert.equal(readBridgeId(req1, new URL(req1.url)), valid1);

    const req2 = new Request(`https://example.com/api/me?b=${valid2}`, {
      headers: { cookie: `hp_bridge=${valid3}` },
    });
    assert.equal(readBridgeId(req2, new URL(req2.url)), valid2);

    const req3 = new Request("https://example.com/api/me", {
      headers: { cookie: `a=b; hp_bridge=${valid3}; c=d` },
    });
    assert.equal(readCookie(req3, "hp_bridge"), valid3);
    assert.equal(readBridgeId(req3, new URL(req3.url)), valid3);

    const invalidReq = new Request("https://example.com/api/me?b=short");
    assert.equal(readBridgeId(invalidReq, new URL(invalidReq.url)), null);
  });

  it("validates RFC 6455 close codes", () => {
    assert.equal(isValidCloseCode(1000), true);
    assert.equal(isValidCloseCode(1012), true);
    assert.equal(isValidCloseCode(4000), true);
    assert.equal(isValidCloseCode(1005), false);
    assert.equal(isValidCloseCode(1006), false);
    assert.equal(isValidCloseCode(999), false);
    assert.equal(isValidCloseCode(5000), false);
  });

  it("installer fails closed when checksums or a hash tool are unavailable", () => {
    const script = renderInstallScript("https://relay.example.com", "alice/herdr-pwa");
    // No silenced download and no "skip verification" branch.
    assert.ok(!script.includes("2>/dev/null"));
    assert.ok(!script.includes('if [ -n "$ACTUAL" ]'));
    assert.ok(script.includes('Failed to download ${BASE_URL}/checksums.txt; refusing to install'));
    assert.ok(script.includes('checksums.txt does not contain ${ARCHIVE}; refusing to install'));
    assert.ok(script.includes('Neither sha256sum nor shasum is available'));
    assert.ok(script.includes('if [ "$ACTUAL" != "$EXPECTED" ]'));
  });

  it("renders install.sh bound to origin and sanitizes unsafe characters", () => {
    const script = renderInstallScript("https://relay.example.com", "alice/herdr-pwa");
    assert.ok(script.startsWith("#!/bin/sh\n"));
    assert.ok(script.includes('RELAY_URL="${HERDR_RELAY_URL:-https://relay.example.com}"'));
    assert.ok(script.includes('REPO="${HERDR_REPO:-alice/herdr-pwa}"'));
    assert.ok(script.includes('setup --relay-url "$RELAY_URL"'));

    const sanitized = renderInstallScript("https://ok.dev/$(rm -rf /)", "owner/repo;evil");
    assert.ok(!sanitized.includes("$(rm"));
    assert.ok(!sanitized.includes("repo;evil"));
    assert.ok(sanitized.includes('RELAY_URL="${HERDR_RELAY_URL:-https://ok.dev/rm-rf/}"'));
    assert.ok(sanitized.includes('REPO="${HERDR_REPO:-owner/repoevil}"'));
  });
});
