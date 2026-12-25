import { afterEach, expect, jest, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
} from "@tearleads/client-sdk";
import {
  getOrCreatePendingDownloadQueueStore,
  getOrCreatePendingWriteQueueStore,
} from "./syncQueueStores";

afterEach(() => {
  jest.useRealTimers();
});

// Longer than either queue's coalescing window. Drain pending microtasks first
// so any read that settles and arms a delayed follow-up is caught by the clock.
async function afterCoalescing() {
  await Promise.resolve();
  await Promise.resolve();
  jest.advanceTimersByTime(900);
  await Promise.resolve();
  await Promise.resolve();
}

function countingQueries(counter: { reads: number }): ContainerDocumentQueries {
  return {
    listPendingDownloads: async () => {
      counter.reads += 1;
      return [];
    },
    listPendingWrites: async () => {
      counter.reads += 1;
      return [];
    },
  } as unknown as ContainerDocumentQueries;
}

test("engine revision advances read the write queue once for every watcher", async () => {
  jest.useFakeTimers();
  const domainScope = createDomainScope();
  const store = getOrCreatePendingWriteQueueStore(domainScope);
  expect(getOrCreatePendingWriteQueueStore(domainScope)).toBe(store);
  const counter = { reads: 0 };
  // The tray, System Monitor, and the Write Queue panel each hold their own
  // query handle for the same database.
  const stops = [
    store.watch(countingQueries(counter)),
    store.watch(countingQueries(counter)),
    store.watch(countingQueries(counter)),
  ];
  store.syncEngineRevision(1);
  await afterCoalescing();
  const settled = counter.reads;

  // Duplicate revision notifications from all 3 mounted views trigger one read.
  store.syncEngineRevision(2);
  store.syncEngineRevision(2);
  store.syncEngineRevision(2);
  await afterCoalescing();
  expect(counter.reads).toBe(settled + 1);

  for (const stop of stops) stop();
  store.syncEngineRevision(3);
  await afterCoalescing();
  expect(counter.reads).toBe(settled + 1);
});

test("engine revision advances re-read the download queue once", async () => {
  jest.useFakeTimers();
  const domainScope = createDomainScope();
  const store = getOrCreatePendingDownloadQueueStore(domainScope);
  const counter = { reads: 0 };
  const stop = store.watch(countingQueries(counter));
  store.syncEngineRevision(1);
  await afterCoalescing();
  const settled = counter.reads;

  store.syncEngineRevision(2);
  store.syncEngineRevision(2);
  await afterCoalescing();
  expect(counter.reads).toBe(settled + 1);
  stop();
});

test("each domain scope has its own queues", () => {
  const first = createDomainScope();
  const second = createDomainScope();
  expect(getOrCreatePendingWriteQueueStore(first)).not.toBe(
    getOrCreatePendingWriteQueueStore(second),
  );
  expect(getOrCreatePendingDownloadQueueStore(first)).not.toBe(
    getOrCreatePendingDownloadQueueStore(second),
  );
});

test("only a detailed write-queue watch asks for folder leavers", async () => {
  const domainScope = createDomainScope();
  const store = getOrCreatePendingWriteQueueStore(domainScope);
  const calls: Array<{ readonly withLeavers?: boolean } | undefined> = [];
  const queries = {
    listPendingWrites: async (options?: { readonly withLeavers?: boolean }) => {
      calls.push(options);
      return [];
    },
  } as unknown as ContainerDocumentQueries;

  const stopTray = store.watch(queries);
  await Promise.resolve();
  expect(calls).toEqual([undefined]);

  const stopWriteQueue = store.watch(queries, { detailed: true });
  await Promise.resolve();
  expect(calls).toEqual([undefined, { withLeavers: true }]);

  store.syncEngineRevision(1);
  store.syncEngineRevision(2);
  await Promise.resolve();
  expect(calls).toEqual([
    undefined,
    { withLeavers: true },
    { withLeavers: true },
  ]);

  stopWriteQueue();
  store.syncEngineRevision(3);
  await Promise.resolve();
  expect(calls).toEqual([
    undefined,
    { withLeavers: true },
    { withLeavers: true },
    undefined,
  ]);
  stopTray();
});
