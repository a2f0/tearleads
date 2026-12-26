import { expect, test } from "bun:test";
import {
  type CountingImportStore,
  createCountingImportStoreFactory,
  createNumberedTextFiles,
  runDroppedFileImport,
} from "../../../test/helpers/explorer-store/droppedFileImportFixtures";

async function runAbortedCountingImport(fileCount: number) {
  const createdStores: CountingImportStore[] = [];
  const controller = new AbortController();
  const result = await runDroppedFileImport({
    createDocumentStore: createCountingImportStoreFactory(createdStores),
    files: createNumberedTextFiles(fileCount),
    onProgress: (progress) => {
      // Abort mid-run, after the first batch settles: cancellation is a batch
      // boundary check, so the in-flight batch completes and no more start.
      if (progress.completedCount === 8) {
        controller.abort();
      }
    },
    signal: controller.signal,
  });
  return { createdStores, result };
}

test("dropped file import stops scheduling batches once the signal aborts", async () => {
  // 12 files = one full batch of 8 plus a second batch that must never start.
  const { createdStores, result } = await runAbortedCountingImport(12);

  expect(result.aborted).toBe(true);
  expect(result.completedCount).toBe(8);
  expect(result.importedCount).toBe(8);
  expect(result.failedCount).toBe(0);
  expect(result.totalCount).toBe(12);
  expect(createdStores).toHaveLength(8);
});

test("dropped file import resolves un-aborted when no signal is given", async () => {
  const createdStores: CountingImportStore[] = [];

  const result = await runDroppedFileImport({
    createDocumentStore: createCountingImportStoreFactory(createdStores),
    files: [new File(["Alpha"], "a.txt", { type: "text/plain" })],
  });

  expect(result.aborted).toBe(false);
  expect(result.importedCount).toBe(1);
  // Without deferRequestSync every imported file kicks its own sync.
  expect(createdStores.map((store) => store.syncRequests)).toEqual([1]);
});

test("an abort landing during the final batch reports an un-aborted run", async () => {
  // 8 files = exactly one batch: the abort fires after it settles, when no
  // further batch exists to cut — nothing was cancelled, so the run is done.
  const { result } = await runAbortedCountingImport(8);

  expect(result.aborted).toBe(false);
  expect(result.importedCount).toBe(8);
});

test("a failed summary load still hands over the deferred sync kick", async () => {
  const createdStores: CountingImportStore[] = [];
  const deferredKicks: Array<() => void> = [];
  const failedFileIndexes: number[] = [];

  const result = await runDroppedFileImport({
    createDocumentStore: createCountingImportStoreFactory(createdStores),
    deferRequestSync: true,
    files: [new File(["Alpha"], "a.txt", { type: "text/plain" })],
    loadDocumentSummary: async () => {
      throw new Error("summary query exploded");
    },
    onFileFailed: (fileIndex) => {
      failedFileIndexes.push(fileIndex);
    },
    onFileImported: ({ requestSync }) => {
      deferredKicks.push(requestSync);
    },
  });

  // The document is durable even though the file counts as failed, so the
  // deferred kick must survive the summary-load rejection.
  expect(result.failedCount).toBe(1);
  expect(failedFileIndexes).toEqual([0]);
  expect(deferredKicks).toHaveLength(1);
  for (const kick of deferredKicks) {
    kick();
  }
  expect(createdStores.map((store) => store.syncRequests)).toEqual([1]);
});

test("deferRequestSync skips per-file sync and hands back working kicks", async () => {
  const createdStores: CountingImportStore[] = [];
  const deferredKicks: Array<() => void> = [];
  const importedFiles: Array<{ fileIndex: number; localId: string }> = [];
  const startedFileIndexes: number[] = [];

  const result = await runDroppedFileImport({
    createDocumentStore: createCountingImportStoreFactory(createdStores),
    deferRequestSync: true,
    files: [
      new File(["Alpha"], "a.txt", { type: "text/plain" }),
      new File(["Beta"], "b.txt", { type: "text/plain" }),
    ],
    onFileImported: ({ fileIndex, localId, requestSync }) => {
      deferredKicks.push(requestSync);
      importedFiles.push({ fileIndex, localId });
    },
    onFileStart: (fileIndex) => {
      startedFileIndexes.push(fileIndex);
    },
  });

  expect(result.importedCount).toBe(2);
  expect(startedFileIndexes).toEqual([0, 1]);
  expect(importedFiles).toEqual([
    { fileIndex: 0, localId: "local-1" },
    { fileIndex: 1, localId: "local-2" },
  ]);
  // No store synced during ingest; each deferred kick reaches its own store.
  expect(createdStores.map((store) => store.syncRequests)).toEqual([0, 0]);
  for (const kick of deferredKicks) {
    kick();
  }
  expect(createdStores.map((store) => store.syncRequests)).toEqual([1, 1]);
});
