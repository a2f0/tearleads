import { expect, test } from "bun:test";
import { ExpectedIncidents } from "./expectedIncidents";

const at = (ms: number) => new Date(ms).toISOString();

function damaged(overrides: Record<string, unknown> = {}) {
  return {
    code: "invalid_shape",
    detectedAt: at(1_500),
    lastDetectedAt: at(1_800),
    objectId: "doc",
    operation: "document.sync",
    ...overrides,
  };
}

test("expects a damaged update's incident only while it was damaged", () => {
  const expected = new ExpectedIncidents();
  expect(expected.includes("bob", damaged())).toBe(false);
  expected.addDamage({ documentId: "doc", from: 1_000, until: 2_000 });
  expect(expected.includes("bob", damaged())).toBe(true);
  for (const other of [
    { detectedAt: at(999) },
    { lastDetectedAt: at(2_001) },
    { lastDetectedAt: undefined },
    { objectId: "another" },
    { code: "hash_mismatch" },
    { operation: "document.link" },
  ]) {
    expect(expected.includes("bob", damaged(other))).toBe(false);
  }
});

test("expects a rewind only on the device and note whose rotation was lost", () => {
  const expected = new ExpectedIncidents();
  expected.addRewind("alice", "doc");
  const rewind = {
    code: "rollback",
    objectId: "doc",
    operation: "document.content_key_rewind",
  };
  expect(expected.includes("alice", rewind)).toBe(true);
  expect(expected.includes("bob", rewind)).toBe(false);
  expect(expected.includes("alice", { ...rewind, objectId: "another" })).toBe(
    false,
  );
  expect(
    expected.includes("alice", { ...rewind, operation: "document.sync" }),
  ).toBe(false);
  expect(expected.includes("alice", null)).toBe(false);
});
