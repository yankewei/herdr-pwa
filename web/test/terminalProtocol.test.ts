import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DATA,
  RESIZE,
  closeMessage,
  decodeFrame,
  encodeFrame,
  encodeResizePayload,
  findTextMatches,
  isProcessExit,
  isRecoverableCloseReason,
  u16le,
  u32le,
} from "../src/terminal/protocol";

describe("terminal binary protocol and helpers", () => {
  it("encodes and decodes binary frames and little-endian integers", () => {
    const payload = new Uint8Array([104, 105]);
    const frame = encodeFrame(DATA, payload);
    assert.deepEqual(Array.from(frame), [DATA, 104, 105]);
    const decoded = decodeFrame(frame);
    assert.ok(decoded);
    assert.equal(decoded.kind, DATA);
    assert.deepEqual(Array.from(decoded.payload), [104, 105]);
    assert.equal(decodeFrame(new Uint8Array(0)), null);

    const resize = encodeResizePayload(132, 43);
    assert.equal(resize.length, 4);
    assert.equal(u16le(resize, 0), 132);
    assert.equal(u16le(resize, 2), 43);
    const resizeFrame = encodeFrame(RESIZE, resize);
    assert.equal(resizeFrame[0], RESIZE);

    const credit = u32le(65536);
    assert.deepEqual(Array.from(credit), [0, 0, 1, 0]);
  });

  it("classifies exit and recoverable close reasons and formats messages", () => {
    assert.equal(isProcessExit("exited", 0, null), true);
    assert.equal(isProcessExit(null, 1, null), true);
    assert.equal(isProcessExit("killed", null, 9), false);

    assert.equal(isRecoverableCloseReason("size_control_lost"), true);
    assert.equal(isRecoverableCloseReason("holder_lost"), true);
    assert.equal(isRecoverableCloseReason("exited"), false);
    assert.equal(isRecoverableCloseReason("killed"), false);

    assert.equal(closeMessage({ reason: "exited", exit_code: 0 }), "Program exited with code 0");
    assert.equal(closeMessage({ reason: "exited", signal: 9 }), "Program ended by signal 9");
    assert.equal(closeMessage({ reason: "killed" }), "Terminal was killed");
    assert.equal(closeMessage({ reason: "server_stop" }), "Core stopped");
    assert.equal(closeMessage({ reason: "custom_reason" }), "custom_reason");
  });

  it("finds case-insensitive non-overlapping matches with a safety cap", () => {
    assert.deepEqual(findTextMatches("", "abc"), []);
    assert.deepEqual(findTextMatches("Hello hello HELLO", "hello"), [
      { start: 0, end: 5 },
      { start: 6, end: 11 },
      { start: 12, end: 17 },
    ]);
    assert.deepEqual(findTextMatches("aaaa", "aa"), [
      { start: 0, end: 2 },
      { start: 2, end: 4 },
    ]);
    const capped = findTextMatches("a".repeat(20), "a", 5);
    assert.equal(capped.length, 5);
  });
});
