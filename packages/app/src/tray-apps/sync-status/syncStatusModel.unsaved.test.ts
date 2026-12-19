import { expect, test } from "bun:test";
import { DESCRIBED, SETTLED } from "./syncStatus.testFixtures";
import { describeSyncStatus, resolveSyncStatus } from "./syncStatusModel";

test("changes that are not stored here are never called synced", () => {
  expect(resolveSyncStatus({ ...SETTLED, unsavedDocuments: "failed" })).toBe(
    "error",
  );
  expect(resolveSyncStatus({ ...SETTLED, unsavedDocuments: "waiting" })).toBe(
    "pending",
  );
});

test.each([
  ["failed", "error", "Changes in an open document are not saved"],
  ["waiting", "pending", "Changes in an open document are not saved yet"],
] as const)(
  "%s changes are named, also offline",
  (unsavedDocuments, status, label) => {
    for (const online of [true, false]) {
      expect(
        describeSyncStatus({ ...DESCRIBED, online, status, unsavedDocuments }),
      ).toBe(label);
    }
  },
);

test("without a database there is nothing to say about open documents", () => {
  expect(
    resolveSyncStatus({
      ...SETTLED,
      unavailableReason: "locked",
      unsavedDocuments: "failed",
    }),
  ).toBe("inactive");
});
