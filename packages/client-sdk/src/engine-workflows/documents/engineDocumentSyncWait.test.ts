import { afterEach, expect, mock, spyOn, test } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
} from "../../engine";
import { getOrCreateEngineDocumentStore } from "./engineDocumentStore";
import { makeDocumentsRuntime } from "./replaceableEngine.testUtils";

const LOCAL_ID = "local-note-1";
const DOC_ID = "doc-note-1";

afterEach(() => {
  mock.restore();
});

function createSyncingEngine(initialText: string) {
  let diskText = initialText;
  let openCount = 0;
  let closeCount = 0;
  let isOpen = false;
  let pendingDocSync = false;
  let stored = { hasPendingLocalWrites: false, versionVector: "v1" };
  const syncStatusListeners = new Set<(status: EngineWasmSyncStatus) => void>();

  const buildStatus = (): EngineWasmSyncStatus => ({
    authenticated: true,
    credentialsInstalled: true,
    effects: [],
    lastLaneErrors: {},
    lastWorkflowResult: null,
    lifecycle: "active",
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: pendingDocSync
      ? [{ documentId: DOC_ID, localId: LOCAL_ID }]
      : [],
    pendingHttpRequestId: pendingDocSync ? 1 : null,
    primaryAttention: null,
    realtimeState: "disconnected",
    treeReady: true,
  });

  const emitSyncStatus = () => {
    const status = buildStatus();
    for (const listener of [...syncStatusListeners]) listener(status);
  };

  let onSyncRequested: (() => void) | null = null;
  const sliceListeners = new Set<() => void>();
  /** Answers the held reads of the open note, oldest first. */
  let heldReads: Array<() => void> | null = null;

  const client: EngineClient = {
    close: async () => undefined,
    deleteDatabase: async () => undefined,
    dispatch: async (
      command: EngineClientCommand,
    ): Promise<EngineClientCommandResult> => {
      await Promise.resolve();
      switch (command.method) {
        case "openDocumentSession":
          openCount += 1;
          isOpen = true;
          if (heldReads) {
            const { promise, resolve } = Promise.withResolvers<void>();
            heldReads.push(resolve);
            await promise;
          }
          return {
            kind: "documentSessionSnapshot",
            snapshot: {
              attachments: [],
              calendarChanged: false,
              canWrite: true,
              contactChanged: false,
              containerId: "ctr-inside",
              deferInitialUpdate: false,
              documentId: DOC_ID,
              documentKind: "note",
              effectiveAccessLevel: "write",
              fieldValidationIssues: [],
              icon: null,
              localId: LOCAL_ID,
              pendingBaseVersion: "{}",
              queuedUpdateId: null,
              relinkedElsewhere: false,
              rows: [],
              seedTag: null,
              structuredFields: {},
              text: diskText,
              title: diskText,
              unsavedLocalEdits: false,
              writeAccess: "writable",
              ...stored,
            },
          };
        case "closeDocumentSession":
          closeCount += 1;
          isOpen = false;
          return {
            kind: "documentSessionClosed",
            result: {
              closed: true,
              discardedUnsavedEdits: false,
              localId: LOCAL_ID,
            },
          };
        case "syncRequestDocumentSync":
          pendingDocSync = true;
          onSyncRequested?.();
          return { kind: "syncStatus", status: buildStatus() };
        case "syncRequestAttachmentSync":
        case "syncStatus":
          return { kind: "syncStatus", status: buildStatus() };
        default:
          throw new Error(`Unexpected command: ${command.method}`);
      }
    },
    getRevisions: async () => [],
    getSnapshot: (slice) => ({
      error: null,
      revision: 1,
      slice,
      // Only whether it names a document counts here.
      state: { document: {} } as never,
      status: "ready",
    }),
    onEngineRestart: () => () => undefined,
    onSyncError: () => () => undefined,
    onSyncStatus: (listener) => {
      syncStatusListeners.add(listener);
      return () => {
        syncStatusListeners.delete(listener);
      };
    },
    refreshSlice: async () => {
      throw new Error("not used");
    },
    subscribe: (_slice, listener) => {
      sliceListeners.add(listener);
      return () => {
        sliceListeners.delete(listener);
      };
    },
    terminateNow: () => undefined,
  };

  return {
    client,
    completeRemoteSync(nextText: string) {
      diskText = nextText;
      pendingDocSync = false;
      emitSyncStatus();
    },
    startRemoteSync() {
      pendingDocSync = true;
      emitSyncStatus();
    },
    changeNote(change: Partial<typeof stored> = {}) {
      stored = { ...stored, ...change };
      for (const listener of [...sliceListeners]) listener();
    },
    holdReads() {
      const reads: Array<() => void> = [];
      heldReads = reads;
      return reads;
    },
    get closeCount() {
      return closeCount;
    },
    get isOpen() {
      return isOpen;
    },
    get openCount() {
      return openCount;
    },
    setOnSyncRequested(fn: () => void) {
      onSyncRequested = fn;
    },
  };
}

async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function openSyncStore(initialText = "in Inside") {
  const fake = createSyncingEngine(initialText);
  const runtime = makeDocumentsRuntime();
  const store = getOrCreateEngineDocumentStore(fake.client, LOCAL_ID, runtime, {
    containerId: "ctr-inside",
    documentId: DOC_ID,
  });
  return { apiClient: runtime.apiClient, fake, store };
}

test("unretained requestRemoteSyncAndWait refreshes snapshot after sync and closes cleanly", async () => {
  const { fake, store } = openSyncStore();

  // Calling ensureInitialized() first mirrors `readDocument`: the unretained
  // microtask close may already be in flight when requestRemoteSyncAndWait starts.
  expect(await store.ensureInitialized()).toBe(true);
  expect(store.getSnapshot().text).toBe("in Inside");

  let syncRequested = false;
  fake.setOnSyncRequested(() => {
    syncRequested = true;
  });
  const syncPromise = store.requestRemoteSyncAndWait(
    new AbortController().signal,
  );
  await flushMicrotasks();
  expect(syncRequested).toBe(true);
  expect(fake.isOpen).toBe(true);
  const closesDuringWait = fake.closeCount;

  // Additional microtasks must NOT close the held session while sync is in flight.
  await flushMicrotasks();
  expect(fake.isOpen).toBe(true);
  expect(fake.closeCount).toBe(closesDuringWait);

  fake.completeRemoteSync("written without Bob");
  expect(await syncPromise).toBe(true);
  expect(store.getSnapshot().text).toBe("written without Bob");

  // Once requestRemoteSyncAndWait finishes, the unretained session closes.
  await flushMicrotasks();
  expect(fake.isOpen).toBe(false);
  expect(fake.closeCount).toBe(closesDuringWait + 1);
});

test("unretained requestRemoteSyncAndWait from idle never closes mid-wait and refreshes snapshot", async () => {
  const { fake, store } = openSyncStore();

  const syncPromise = store.requestRemoteSyncAndWait(
    new AbortController().signal,
  );
  await flushMicrotasks();
  expect(fake.isOpen).toBe(true);
  expect(fake.closeCount).toBe(0);

  fake.completeRemoteSync("written without Bob");
  expect(await syncPromise).toBe(true);
  expect(store.getSnapshot().text).toBe("written without Bob");

  await flushMicrotasks();
  expect(fake.isOpen).toBe(false);
  expect(fake.closeCount).toBe(1);
});

test("unretained requestRemoteSyncAndWait releases and closes cleanly when aborted mid-wait", async () => {
  const { fake, store } = openSyncStore();

  const controller = new AbortController();
  const syncPromise = store.requestRemoteSyncAndWait(controller.signal);
  await flushMicrotasks();
  expect(fake.isOpen).toBe(true);

  controller.abort();
  expect(await syncPromise).toBe(false);

  await flushMicrotasks();
  expect(fake.isOpen).toBe(false);
  expect(fake.closeCount).toBe(1);
});

test("retained requestRemoteSyncAndWait refreshes snapshot without closing the retained session", async () => {
  const { fake, store } = openSyncStore();
  const release = store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);

  const syncPromise = store.requestRemoteSyncAndWait(
    new AbortController().signal,
  );
  await flushMicrotasks();
  fake.completeRemoteSync("written without Bob");
  expect(await syncPromise).toBe(true);
  expect(store.getSnapshot().text).toBe("written without Bob");

  await flushMicrotasks();
  expect(fake.isOpen).toBe(true);
  expect(fake.closeCount).toBe(0);

  release();
  await flushMicrotasks();
  expect(fake.isOpen).toBe(false);
  expect(fake.closeCount).toBe(1);
});

/** Has a change event read the note again while the forced read is under way. */
async function forceSyncWithOvertakingRead() {
  const { fake, store } = openSyncStore();
  const release = store.retainSession();
  expect(await store.ensureInitialized()).toBe(true);
  const syncPromise = store.requestRemoteSyncAndWait(
    new AbortController().signal,
  );
  await flushMicrotasks();
  const reads = fake.holdReads();
  fake.completeRemoteSync("written without Bob");
  await flushMicrotasks();
  expect(reads).toHaveLength(1);
  // The change event of the same sync comes after the status.
  fake.changeNote();
  await flushMicrotasks();
  expect(reads).toHaveLength(2);
  const shownWhenDone = syncPromise.then(() => store.getSnapshot().text);
  return { fake, reads, release, shownWhenDone, store };
}

test("requestRemoteSyncAndWait shows the synced text although a change event reads the note again", async () => {
  const { reads, release, shownWhenDone } = await forceSyncWithOvertakingRead();
  // The second read is never answered, and the wait does not depend on it.
  reads[0]?.();
  expect(await shownWhenDone).toBe("written without Bob");
  release();
});

test("a newer read is shown after an older one", async () => {
  const { fake, reads, release, shownWhenDone, store } =
    await forceSyncWithOvertakingRead();
  reads[0]?.();
  expect(await shownWhenDone).toBe("written without Bob");
  fake.completeRemoteSync("written by Bob");
  reads[1]?.();
  await flushMicrotasks();
  expect(store.getSnapshot().text).toBe("written by Bob");
  release();
});

test("an older read does not replace what a newer one has shown", async () => {
  const { fake, reads, release, shownWhenDone, store } =
    await forceSyncWithOvertakingRead();
  reads[1]?.();
  await flushMicrotasks();
  expect(store.getSnapshot().text).toBe("written without Bob");
  fake.completeRemoteSync("text of a read that comes too late");
  reads[0]?.();
  expect(await shownWhenDone).toBe("written without Bob");
  release();
});

type SyncingEngine = ReturnType<typeof createSyncingEngine>;

test.each([
  {
    news: "the end of a sync",
    reads: 2,
    tell: (fake: SyncingEngine) => fake.completeRemoteSync("in Inside"),
  },
  {
    news: "the upload of an edit",
    reads: 2,
    tell: (fake: SyncingEngine) =>
      fake.changeNote({ hasPendingLocalWrites: false }),
  },
  {
    news: "an edit of somebody else",
    reads: 2,
    tell: (fake: SyncingEngine) => fake.changeNote({ versionVector: "v2" }),
  },
  {
    news: "nothing new",
    reads: 1,
    tell: (fake: SyncingEngine) => fake.changeNote(),
  },
])(
  "after $news, all readers of the signatures share $reads reads",
  async ({ reads, tell }) => {
    // No read is ever answered, so each is still under way for the next one.
    const requests = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(() => new Promise<never>(() => undefined), {
        preconnect: () => undefined,
      }),
    );
    const { apiClient, fake, store } = openSyncStore();
    const release = store.retainSession();
    fake.changeNote({ hasPendingLocalWrites: true });
    fake.startRemoteSync();
    expect(await store.ensureInitialized()).toBe(true);
    const read = () => void apiClient.getDocumentEditAttribution(DOC_ID);
    read();
    await flushMicrotasks();
    expect(requests).toHaveBeenCalledTimes(1);
    // Two parts of a page, which each read as soon as they hear of a change.
    store.subscribe(read);
    store.subscribe(read);
    tell(fake);
    await flushMicrotasks();
    expect(requests).toHaveBeenCalledTimes(reads);
    release();
  },
);
