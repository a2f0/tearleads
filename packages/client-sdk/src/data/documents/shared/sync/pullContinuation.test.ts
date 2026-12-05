import { expect, test } from "bun:test";
import { MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH } from "@tearleads/validators/util";
import {
  deserializeDocumentSyncPullContinuation,
  documentSyncPullContinuationsEqual,
  serializeDocumentSyncPullContinuation,
} from "./pullContinuation";

test("document pull continuations round-trip through durable storage", () => {
  const continuation = {
    commitLsn: "0/2A",
    commitLsnMode: "tracked" as const,
    cursor: "page-2",
  };

  const stored = serializeDocumentSyncPullContinuation(continuation);
  expect(stored).toBe(JSON.stringify([5, "tracked", "0/2A", "page-2"]));
  expect(deserializeDocumentSyncPullContinuation(stored)).toEqual(continuation);
  expect(
    deserializeDocumentSyncPullContinuation(
      serializeDocumentSyncPullContinuation({
        commitLsn: "0/0",
        commitLsnMode: "untracked",
        cursor: "turso-page-2",
      }),
    ),
  ).toEqual({
    commitLsn: "0/0",
    commitLsnMode: "untracked",
    cursor: "turso-page-2",
  });
});

test("documentSyncPullContinuationsEqual compares checkpoints and cursors", () => {
  const base = {
    commitLsn: "0/2A",
    commitLsnMode: "tracked" as const,
    cursor: "page-2",
  };
  expect(documentSyncPullContinuationsEqual(base, { ...base })).toBe(true);
  expect(documentSyncPullContinuationsEqual(null, undefined)).toBe(true);
  expect(documentSyncPullContinuationsEqual(base, null)).toBe(false);
  expect(
    documentSyncPullContinuationsEqual(base, { ...base, cursor: "page-3" }),
  ).toBe(false);
  expect(
    documentSyncPullContinuationsEqual(base, { ...base, commitLsn: "0/2B" }),
  ).toBe(false);
  expect(
    documentSyncPullContinuationsEqual(base, {
      commitLsn: "0/0",
      commitLsnMode: "untracked",
      cursor: "page-2",
    }),
  ).toBe(false);
});

test("malformed and legacy durable pull progress safely restarts from page one", () => {
  for (const value of [
    "not-json",
    // Prior formats restart cleanly from page one.
    JSON.stringify([1, "tracked", "0/2", "page-2"]),
    JSON.stringify([2, "tracked", "0/2", "page-2", null]),
    JSON.stringify([3, "tracked", "0/2", "page-2", null]),
    JSON.stringify([4, "tracked", "0/2", "page-2", null]),
    JSON.stringify([5, "tracked", "0/2", "page-2", null]),
    JSON.stringify([6, "tracked", "0/2", "page-2"]),
    JSON.stringify([5, "tracked", "not-an-lsn", "page-2"]),
    JSON.stringify([5, "tracked", "0/0", "page-2"]),
    JSON.stringify([5, "untracked", "0/2", "page-2"]),
    JSON.stringify([5, "tracked", "0/2", ""]),
    JSON.stringify([
      5,
      "tracked",
      "0/2",
      "x".repeat(MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH + 1),
    ]),
  ]) {
    expect(deserializeDocumentSyncPullContinuation(value)).toBeNull();
  }
});
