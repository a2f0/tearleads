import { expect, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  createDomainScope,
} from "@tearleads/client-sdk";
import { recordAppDomainDownloadCompleted } from "../../providers/sdk/domainDownloadHistory";
import {
  getOrCreatePendingDownloadQueueStore,
  getOrCreatePendingWriteQueueStore,
} from "./syncQueueStores";

// Longer than either queue's coalescing window.
function afterCoalescing() {
  return new Promise((resolve) => setTimeout(resolve, 900));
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

test("a recorded download completion re-reads the download queue", async () => {
  const domainScope = createDomainScope();
  const store = getOrCreatePendingDownloadQueueStore(domainScope);
  const counter = { reads: 0 };
  const stop = store.watch(countingQueries(counter));
  await afterCoalescing();
  expect(counter.reads).toBe(1);

  recordAppDomainDownloadCompleted(domainScope, {
    containerId: null,
    documentId: "remote-note",
    localId: "note",
    objectKind: "document",
    title: "Note",
  });
  await afterCoalescing();
  expect(counter.reads).toBe(2);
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
