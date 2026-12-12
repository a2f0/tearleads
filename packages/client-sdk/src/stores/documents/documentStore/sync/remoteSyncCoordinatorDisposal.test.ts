import { expect, test } from "bun:test";
import { waitFor } from "../../../../../test/helpers/data/waitFor";
import {
  createProbeGate,
  openProbeDatabase,
} from "../../../../../test/helpers/stores/remoteSyncProbe";
import { settleWithin } from "../../../../../test/helpers/workflows/remoteSyncWait";
import {
  disposeDomainSyncCoordinator,
  getDomainSyncCoordinatorSnapshot,
} from "../../../../data/sync/syncCoordinator";
import {
  type DocumentsPersistence,
  defaultDocumentsPersistence,
} from "../../../../workflows/documents";
import { createRemoteHistoryFixture } from "../documentStore.testFixtures";

test("a disposed coordinator cannot land its pass after re-registration", async () => {
  const fixture = await createRemoteHistoryFixture();
  const firstResponse = createProbeGate();
  let syncCalls = 0;
  const { close, createStore, persistedText, runtime } =
    await openProbeDatabase("remote-sync-coordinator-disposal", {
      fixture,
      syncDocument: async () => {
        syncCalls += 1;
        if (syncCalls === 1) {
          await firstResponse.wait();
          return fixture.response;
        }
        return null;
      },
    });
  let commitCalls = 0;
  const persistence: DocumentsPersistence = {
    ...defaultDocumentsPersistence,
    async commitDocumentMutation(execSql, input, saveProjection) {
      commitCalls += 1;
      return defaultDocumentsPersistence.commitDocumentMutation(
        execSql,
        input,
        saveProjection,
      );
    },
  };
  try {
    const store = createStore("disposed-coordinator-profile", persistence);
    expect(await store.ensureInitialized()).toBe(true);
    commitCalls = 0;

    store.requestRemoteSync();
    await settleWithin(firstResponse.entered, "first coordinator pass");
    disposeDomainSyncCoordinator(runtime.state.domainScope);

    expect(await settleWithin(store.requestRemoteSyncAndWait())).toBe(false);
    expect(syncCalls).toBe(2);
    const commitsBeforeDisposedPassReturns = commitCalls;
    firstResponse.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const persisted = await persistedText("disposed-coordinator-profile");
    expect(commitCalls).toBe(commitsBeforeDisposedPassReturns);
    expect(persisted).toBe("");
    expect(store.getSnapshot().text).toBe("");
  } finally {
    firstResponse.release();
    close();
  }
});

test("a disposed pass cannot clear a replacement lane's syncing state", async () => {
  const fixture = await createRemoteHistoryFixture();
  const disposedPass = createProbeGate();
  const replacementPass = createProbeGate();
  let syncCalls = 0;
  const { close, createStore, runtime } = await openProbeDatabase(
    "disposed-pass-syncing-state",
    {
      fixture,
      syncDocument: async () => {
        syncCalls += 1;
        if (syncCalls === 1) {
          await disposedPass.wait();
        } else if (syncCalls === 2) {
          await replacementPass.wait();
        }
        return null;
      },
    },
  );
  try {
    const store = createStore("disposed-pass-syncing-state");
    expect(await store.ensureInitialized()).toBe(true);

    store.requestRemoteSync();
    await settleWithin(disposedPass.entered, "disposed sync pass");
    expect(store.getSnapshot().syncing).toBe(true);

    disposeDomainSyncCoordinator(runtime.state.domainScope);
    store.requestRemoteSync();
    await settleWithin(replacementPass.entered, "replacement sync pass");
    expect(store.getSnapshot().syncing).toBe(true);

    disposedPass.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getSnapshot().syncing).toBe(true);

    replacementPass.release();
    await waitFor(
      () => !store.getSnapshot().syncing,
      "Replacement sync state did not settle",
    );
  } finally {
    disposedPass.release();
    replacementPass.release();
    close();
  }
});

test("coordinator disposal does not cancel an in-flight local persist", async () => {
  const fixture = await createRemoteHistoryFixture();
  const persist = createProbeGate();
  let blockMutationPersist = false;
  const persistence: DocumentsPersistence = {
    ...defaultDocumentsPersistence,
    async commitDocumentMutation(execSql, input, saveProjection) {
      if (blockMutationPersist) {
        await persist.wait();
      }
      return defaultDocumentsPersistence.commitDocumentMutation(
        execSql,
        input,
        saveProjection,
      );
    },
  };
  const { close, createStore, persistedText, runtime } =
    await openProbeDatabase("coordinator-disposal-local-persist", {
      fixture,
      syncDocument: async () => null,
    });
  try {
    const store = createStore(
      "coordinator-disposal-local-persist",
      persistence,
    );
    expect(await store.ensureInitialized()).toBe(true);

    blockMutationPersist = true;
    const edit = store.setText("survives coordinator disposal");
    await settleWithin(persist.entered, "local persistence");
    disposeDomainSyncCoordinator(runtime.state.domainScope);
    persist.release();
    await settleWithin(edit, "local edit");

    expect(await persistedText("coordinator-disposal-local-persist")).toBe(
      "survives coordinator disposal",
    );
  } finally {
    persist.release();
    close();
  }
});

test("an ordinary remote request re-registers a disposed sync lane", async () => {
  const fixture = await createRemoteHistoryFixture();
  let syncCalls = 0;
  const postDisposalSync = Promise.withResolvers<void>();
  let callsBeforeDisposal = Number.POSITIVE_INFINITY;
  const { close, createStore, runtime } = await openProbeDatabase(
    "disposed-lane-remote-request",
    {
      fixture,
      syncDocument: async () => {
        syncCalls += 1;
        if (syncCalls > callsBeforeDisposal) {
          postDisposalSync.resolve();
        }
        return null;
      },
    },
  );
  try {
    const store = createStore("disposed-lane-remote-request");
    expect(await store.ensureInitialized()).toBe(true);
    expect(await settleWithin(store.requestRemoteSyncAndWait())).toBe(false);
    callsBeforeDisposal = syncCalls;

    disposeDomainSyncCoordinator(runtime.state.domainScope);
    store.requestRemoteSync();
    await settleWithin(postDisposalSync.promise, "post-disposal remote sync");
    expect(syncCalls).toBeGreaterThan(callsBeforeDisposal);
  } finally {
    close();
  }
});

test("a stale pass cannot recreate its coordinator after disposal", async () => {
  const fixture = await createRemoteHistoryFixture();
  const response = createProbeGate();
  let syncCalls = 0;
  const { close, createStore, runtime } = await openProbeDatabase(
    "disposed-lane-no-follow-up",
    {
      fixture,
      syncDocument: async () => {
        syncCalls += 1;
        await response.wait();
        return fixture.response;
      },
    },
  );
  try {
    const store = createStore("disposed-lane-no-follow-up");
    expect(await store.ensureInitialized()).toBe(true);
    store.requestRemoteSync();
    await settleWithin(response.entered, "sync before coordinator disposal");

    disposeDomainSyncCoordinator(runtime.state.domainScope);
    response.release();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(syncCalls).toBe(1);
  } finally {
    response.release();
    close();
  }
});

test("a pass disposed during initialization cannot adopt a replacement lane", async () => {
  const fixture = await createRemoteHistoryFixture();
  const load = createProbeGate();
  const sync = createProbeGate();
  let syncCalls = 0;
  const persistence: DocumentsPersistence = {
    ...defaultDocumentsPersistence,
    async loadDocumentStoreState(execSql, localId) {
      await load.wait();
      return defaultDocumentsPersistence.loadDocumentStoreState(
        execSql,
        localId,
      );
    },
  };
  const { close, createStore, runtime } = await openProbeDatabase(
    "disposed-lane-initialization",
    {
      fixture,
      syncDocument: async () => {
        syncCalls += 1;
        if (syncCalls === 1) {
          await sync.wait();
        }
        return null;
      },
    },
  );
  try {
    const store = createStore("disposed-lane-initialization", persistence);
    const initialization = store.ensureInitialized();
    await settleWithin(load.entered, "document initialization");
    store.requestRemoteSync();
    await waitFor(
      () =>
        getDomainSyncCoordinatorSnapshot(runtime.state.domainScope).lanes.some(
          (lane) => lane.running,
        ),
      "Initial sync lane did not start",
    );

    disposeDomainSyncCoordinator(runtime.state.domainScope);
    store.requestRemoteSync();
    load.release();
    expect(await initialization).toBe(true);
    await settleWithin(sync.entered, "replacement sync pass");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(syncCalls).toBe(1);
    sync.release();
    await waitFor(
      () =>
        syncCalls >= 1 &&
        getDomainSyncCoordinatorSnapshot(runtime.state.domainScope).lanes.every(
          (lane) => !lane.running && !lane.requested,
        ),
      "Replacement sync lane did not settle",
    );
  } finally {
    load.release();
    sync.release();
    close();
  }
});
