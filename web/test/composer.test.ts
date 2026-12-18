import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { composeTerminalMessage } from "../src/terminal/composer";

describe("terminal composer attachments", () => {
  it("sends only the composer text when there are no attachments", () => {
    assert.equal(composeTerminalMessage("hello world", []), "hello world");
  });

  it("includes attached file paths in the sent message", () => {
    assert.equal(
      composeTerminalMessage("look at this", [{ path: "/tmp/photo.jpg", name: "photo.jpg" }]),
      "look at this /tmp/photo.jpg",
    );
    assert.equal(
      composeTerminalMessage("", [
        { path: "/tmp/photo.jpg", name: "photo.jpg" },
        { path: "/tmp/shot.png", name: "shot.png" },
      ]),
      "/tmp/photo.jpg /tmp/shot.png",
    );
    assert.equal(composeTerminalMessage("  ", [{ path: "/tmp/a.png", name: "a.png" }]), "/tmp/a.png");
  });
});
