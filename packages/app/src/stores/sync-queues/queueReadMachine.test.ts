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
// (`slices/tests_queues.rs`). This test exercises every status and event variant
// end-to-end through the TS ↔ proto ↔ Rust ViewModel adapter.
test("queueReadMachine adapter covers every status/event variant, identity, and getQueueItems", () => {
  const started = transitionQueueRead(INITIAL_QUEUE_READ, {
    read: 1,
    type: "read-started",
  });
  expect(started).toEqual({ read: 1, status: "loading" });
  expect(getQueueItems(started)).toEqual([]);

  // Failure from loading yields empty items.
  const failedFromLoading = transitionQueueRead(started, {
    message: "Timeout",
    read: 1,
    type: "read-failed",
  });
  expect(failedFromLoading).toEqual({
    items: [],
    message: "Timeout",
    read: 1,
    status: "failed",
  });
  expect(getQueueItems(failedFromLoading)).toEqual([]);

  // Retry from failed retags read while keeping failed state until settled -> ready.
  const retry = transitionQueueRead(failedFromLoading, {
    read: 2,
    type: "read-started",
  });
  expect(retry).toEqual({
    items: [],
    message: "Timeout",
    read: 2,
    status: "failed",
  });
  const ready = transitionQueueRead(retry, {
    items: [ROW],
    read: 2,
    type: "read-finished",
  });
  expect(ready).toEqual({ items: [ROW], read: 2, status: "ready" });
  expect(getQueueItems(ready)).toEqual([ROW]);

  // Stale completion preserves exact state reference.
  expect(
    transitionQueueRead(ready, { items: [], read: 1, type: "read-finished" }),
  ).toBe(ready);

  // New read from ready preserves ready items until settled or failed.
  const refreshing = transitionQueueRead(ready, {
    read: 3,
    type: "read-started",
  });
  expect(refreshing).toEqual({ items: [ROW], read: 3, status: "ready" });
  const failed = transitionQueueRead(refreshing, {
    message: "Storage unavailable",
    read: 3,
    type: "read-failed",
  });
  expect(failed).toEqual({
    items: [ROW],
    message: "Storage unavailable",
    read: 3,
    status: "failed",
  });
  expect(getQueueItems(failed)).toEqual([ROW]);
});
