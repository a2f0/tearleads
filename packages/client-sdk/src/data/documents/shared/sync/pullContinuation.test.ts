import { expect, test } from "bun:test";
import { MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH } from "@tearleads/validators/util";
import {
  deserializeDocumentSyncPullContinuation,
  documentSyncPullContinuationsEqual,
  pullPageRequest,
  serializeDocumentSyncPullContinuation,
} from "./pullContinuation";

test("document pull continuations round-trip through durable storage", () => {
  const continuation = {
    commitLsn: "0/2A",
    commitLsnMode: "tracked" as const,
    cursor: "page-2",
  };

  const serialized = serializeDocumentSyncPullContinuation(continuation);
  expect(serialized).toBe(JSON.stringify([5, "tracked", "0/2A", "page-2"]));
  expect(deserializeDocumentSyncPullContinuation(serialized)).toEqual(
    continuation,
  );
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

test("continuations reject older formats, malformed tuples, and oversized cursors", () => {
  const oversized = "x".repeat(MAX_DOCUMENT_SYNC_PULL_CURSOR_LENGTH + 1);
  for (const invalid of [
    null,
    "",
    "not-json",
    JSON.stringify([4, "tracked", "0/2A", "page-2", null]),
    JSON.stringify([5, "tracked", "0/0", "page-2"]),
    JSON.stringify([5, "untracked", "0/2A", "page-2"]),
    JSON.stringify([5, "tracked", "0/2A", ""]),
    JSON.stringify([5, "tracked", "0/2A", oversized]),
  ]) {
    expect(deserializeDocumentSyncPullContinuation(invalid)).toBeNull();
  }
});

test("pullPageRequest preserves localVersionVector and continuation cursor", () => {
  const continuation = {
    commitLsn: "0/2A",
    commitLsnMode: "tracked" as const,
    cursor: "page-2",
  };
  expect(pullPageRequest("vv-1", continuation)).toEqual({
    localVersionVector: "vv-1",
    pullCursor: "page-2",
  });
  expect(pullPageRequest(null, null)).toEqual({
    localVersionVector: null,
    pullCursor: undefined,
  });
  expect(
    documentSyncPullContinuationsEqual(continuation, { ...continuation }),
  ).toBe(true);
  expect(
    documentSyncPullContinuationsEqual(continuation, {
      ...continuation,
      cursor: "page-3",
    }),
  ).toBe(false);
});
