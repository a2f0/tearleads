import { expect, test } from "bun:test";
import type { PendingDownloadQueueItem } from "@tearleads/client-sdk";
import {
  getQueueItems,
  INITIAL_QUEUE_READ,
  transitionQueueRead,
} from "./queueReadMachine";

const ROW: PendingDownloadQueueItem = {
  documentId: "remote-a",
  lastError: null,
  localId: "a",
  objectKind: "document",
  reason: "initial",
  title: null,
};

// Exhaustive transition edge cases live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_queues.rs`). This test checks the JS payload/identity adapter.
test("queueReadMachine adapter forwards items, preserves reference on no-op, and exposes getQueueItems", () => {
  const started = transitionQueueRead(INITIAL_QUEUE_READ, {
    read: 1,
    type: "read-started",
  });
  const ready = transitionQueueRead(started, {
    items: [ROW],
    read: 1,
    type: "read-finished",
  });
  expect(ready).toEqual({ items: [ROW], read: 1, status: "ready" });
  expect(getQueueItems(ready)).toEqual([ROW]);
  expect(getQueueItems(INITIAL_QUEUE_READ)).toEqual([]);

  // Stale completion preserves exact state reference.
  expect(
    transitionQueueRead(ready, { items: [], read: 0, type: "read-finished" }),
  ).toBe(ready);

  // Failure retains previous JS items reference.
  const failed = transitionQueueRead(ready, {
    message: "Storage unavailable",
    read: 1,
    type: "read-failed",
  });
  expect(failed).toEqual({
    items: [ROW],
    message: "Storage unavailable",
    read: 1,
    status: "failed",
  });
});
