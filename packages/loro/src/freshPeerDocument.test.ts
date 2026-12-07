import { expect, test } from "bun:test";
import { createFreshPeerDocument } from "./freshPeerDocument";

test("createFreshPeerDocument creates a distinct numeric peer and records timestamps", () => {
  const before = Math.floor(Date.now() / 1000) - 1;
  const first = createFreshPeerDocument();
  const second = createFreshPeerDocument();
  try {
    expect(first.peerIdStr).toMatch(/^\d+$/);
    expect(second.peerIdStr).toMatch(/^\d+$/);
    expect(first.peerIdStr).not.toBe("0");
    expect(second.peerIdStr).not.toBe("0");
    expect(first.peerIdStr).not.toBe(second.peerIdStr);

    first.getText("text").insert(0, "edit");
    first.commit();
    const changes = first.getAllChanges().get(first.peerIdStr) ?? [];
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.at(-1)?.timestamp).toBeGreaterThanOrEqual(before);
  } finally {
    first.free();
    second.free();
  }
});
