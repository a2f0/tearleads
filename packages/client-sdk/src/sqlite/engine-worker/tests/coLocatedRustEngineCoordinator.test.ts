import { describe, expect, test } from "bun:test";
import { createCoLocatedRustEngineCoordinator } from "../coLocatedRustEngineCoordinator";
import { createInMemoryEngineBlobStore } from "../coLocatedRustEngineWorker";
import { isEngineLostError } from "../engineLostError";
import type { EngineWorkerLeaderState } from "../engineWorkerLeaderMachine";
import type { CoLocatedEngineOpenOptions } from "../protocol";
import {
  LocalBroadcastHub,
  realSqliteWasmBackend,
  TestLockManager,
  waitUntil,
} from "./coLocatedEngine.testUtils";
import {
  compileEngineWasm,
  createSharedDatabaseBackend,
  InProcessRustEngineWorker,
} from "./inProcessRustEngineWorker.testUtils";

/** What the tabs of one browser share, and the engine they start. */
async function browserParts() {
  return {
    blobs: createInMemoryEngineBlobStore(),
    hub: new LocalBroadcastHub(),
    locks: new TestLockManager(),
    wasmModule: await compileEngineWasm(),
  };
}

/** Makes tabs of one browser that open the same database. */
async function tabsOfOneDatabase(dbName: string) {
  const { blobs, hub, locks, wasmModule } = await browserParts();
  const backend = createSharedDatabaseBackend();
  return (
    tabId: string,
    scopeKey: string,
    onStateChange?: (state: EngineWorkerLeaderState) => void,
  ) =>
    createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker: () =>
        new InProcessRustEngineWorker(wasmModule, backend, blobs),
      locks,
      ...(onStateChange ? { onStateChange } : {}),
      openOptions: {
        cipher: "chacha20",
        dbName,
        key: "d".repeat(64),
        persistence: "memory",
        runtimePeerSeed: "coord-peer-seed",
        scopeKey,
      },
      tabId,
    });
}

describe("createCoLocatedRustEngineCoordinator (multi-tab Rust engine worker)", () => {
  test("elects one leader, forwards follower commands, fans out invalidations, and fails over cleanly", async () => {
    const { blobs: sharedBlobs, hub, locks, wasmModule } = await browserParts();
    const sharedPersistentBackend = createSharedDatabaseBackend();

    const openOptions: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName: "rust-coord-multi-tab",
      key: "d".repeat(64),
      persistence: "memory",
      runtimePeerSeed: "coord-peer-seed",
      scopeKey: "scope-rust-coord",
    };

    const tabAInvalidations: string[][] = [];
    const tabBInvalidations: string[][] = [];
    let workerCreates = 0;

    const createWorker = () => {
      workerCreates += 1;
      return new InProcessRustEngineWorker(
        wasmModule,
        sharedPersistentBackend,
        sharedBlobs,
      );
    };

    const tabA = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker,
      locks,
      onInvalidateSlices: (slices) => tabAInvalidations.push([...slices]),
      openOptions,
      tabId: "tab-A",
    });
    const tabB = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (name) => hub.create(name),
      createWorker,
      locks,
      onInvalidateSlices: (slices) => tabBInvalidations.push([...slices]),
      openOptions,
      tabId: "tab-B",
    });

    try {
      tabA.start();
      await waitUntil(() => tabA.getState().status === "leader");
      tabB.start();
      await waitUntil(() => {
        const s = tabB.getState();
        return s.status === "follower" && s.leaderId === "tab-A";
      });
      expect(workerCreates).toBe(1);

      // Follower tab B forwards container + document + encrypted blob commands to leader tab A.
      const upsert = await tabB.execute({
        method: "upsertContainer",
        params: {
          displayName: "Shared Folder",
          id: "ctr-coord-1",
          organizationId: "org-1",
        },
      });
      expect(upsert.kind).toBe("containerUpserted");

      const saved = await tabB.execute({
        method: "saveDocument",
        params: {
          containerId: "ctr-coord-1",
          documentKind: "note",
          fields: { title: "Multi-Tab Rust Note" },
          localId: "doc-coord-1",
          organizationId: "org-1",
          text: "Written by follower tab B over BroadcastChannel",
        },
      });
      expect(saved.kind).toBe("documentSaved");

      const secretBytes = new TextEncoder().encode("OPFS_ENCRYPTED_BLOB_DATA");
      const written = await tabB.execute({
        bytes: secretBytes,
        method: "writeBlob",
        storageKey: "blob-coord-1",
      });
      expect(written.kind).toBe("blobWritten");

      // Both tabs received canonical slice invalidations for container & document writes.
      await waitUntil(() => tabBInvalidations.length >= 2);
      expect(tabAInvalidations.flat()).toContain("explorer");
      expect(tabAInvalidations.flat()).toContain("document-session");
      expect(tabBInvalidations.flat()).toContain("explorer");
      expect(tabBInvalidations.flat()).toContain("document-session");

      // Leader tab A closes -> follower tab B acquires Web Lock and promotes to leader!
      await tabA.close();
      await waitUntil(() => tabB.getState().status === "leader");
      expect(workerCreates).toBe(2);

      // Tab B (now leader) reads back FTS5 search hit + encrypted blob from persisted storage!
      const search = await tabB.execute({
        method: "searchDocuments",
        query: "BroadcastChannel",
      });
      expect(search.kind).toBe("searchResults");
      if (search.kind !== "searchResults") {
        throw new Error("expected searchResults");
      }
      expect(search.localIds).toEqual(["doc-coord-1"]);

      const readBlob = await tabB.execute({
        method: "readBlob",
        storageKey: "blob-coord-1",
      });
      expect(readBlob.kind).toBe("blobRead");
      if (readBlob.kind !== "blobRead") {
        throw new Error("expected blobRead");
      }
      expect(readBlob.bytes).toEqual(secretBytes);
    } finally {
      await tabA.close();
      await tabB.close();
      await sharedPersistentBackend.delete(null);
    }
  });

  test("a tab whose database another account has open does not wait for an engine", async () => {
    const makeTab = await tabsOfOneDatabase("rust-coord-two-scopes");
    const tabA = makeTab("tab-A", "scope-a");
    const tabB = makeTab("tab-B", "scope-b");
    try {
      tabA.start();
      await waitUntil(() => tabA.getState().status === "leader");
      const search = (): Promise<unknown> =>
        tabB
          .execute({ method: "searchDocuments", query: "milk" })
          .catch((error: unknown) => error);
      tabB.start();
      const askedBefore = search();
      expect(tabB.getState().status).not.toBe("failed");
      await waitUntil(() => tabB.getState().status === "failed");
      for (const failure of [await askedBefore, await search()]) {
        expect(String(failure)).toContain("different scopeKey");
        expect(isEngineLostError(failure)).toBe(false);
      }
    } finally {
      await tabB.close();
      await tabA.close();
    }
  });

  // They were made for what the engine before held. The next one can have the
  // note open already, for another tab, and would take the old text for the new.
  // A note it opened for a view that has closed since would stay open.
  test("what waits for an open note while the engine is replaced is not sent to the next one", async () => {
    const makeTab = await tabsOfOneDatabase("rust-coord-waiting-edit");
    const localId = "doc-waiting-edit";
    const open = {
      method: "openDocumentSession",
      params: { localId },
    } as const;
    const olderEdit = {
      method: "applyDocumentSessionEdit",
      params: { edit: { kind: "setText", text: "Older text" }, localId },
    } as const;
    const close = { localId, method: "closeDocumentSession" } as const;
    let isFollowing = false;
    let waiting: Promise<unknown[]> | undefined;
    const tabA = makeTab("tab-A", "scope-a");
    const tabB = makeTab("tab-B", "scope-a", (state) => {
      const hasLeader = state.status === "follower" && state.leaderId !== null;
      if (hasLeader) isFollowing = true;
      if (hasLeader || !isFollowing || waiting) return;
      waiting = Promise.all(
        [open, olderEdit, close].map((command) =>
          tabB.execute(command).catch((error: unknown) => error),
        ),
      );
    });
    try {
      tabA.start();
      await waitUntil(() => tabA.getState().status === "leader");
      tabB.start();
      await waitUntil(() => isFollowing);
      await tabB.execute({
        method: "saveDocument",
        params: { documentKind: "note", localId, text: "Newer text" },
      });

      await tabA.close();
      await waitUntil(() => waiting !== undefined);
      const answers = (await waiting) ?? [];
      expect(answers.map(isEngineLostError)).toEqual([true, true, true]);
      await expect(tabB.execute(olderEdit)).rejects.toThrow("session_not_open");
      expect(await tabB.execute(open)).toMatchObject({
        snapshot: { text: "Newer text" },
      });
    } finally {
      await tabA.close();
      await tabB.close();
    }
  });

  test("rejects forged cross-tab lifecycle and worker-only commands, fans out push events, and handles deleteDatabase", async () => {
    const { blobs, hub, locks, wasmModule } = await browserParts();
    const openOptions: CoLocatedEngineOpenOptions = {
      cipher: "chacha20",
      dbName: "rust-coord-sec",
      key: "e".repeat(64),
      persistence: "memory",
      runtimePeerSeed: "sec-seed",
      scopeKey: "scope-rust-sec",
    };
    const makeWorker = () =>
      new InProcessRustEngineWorker(wasmModule, realSqliteWasmBackend, blobs);

    expect(() =>
      createCoLocatedRustEngineCoordinator({
        createBroadcastChannel: (n) => hub.create(n),
        createWorker: makeWorker,
        locks,
        openOptions: {
          cipher: "chacha20",
          dbName: "bad-persist",
          key: "e".repeat(64),
          persistence: "opfs-sahpool",
          scopeKey: "scope-bad-persist",
        },
      }),
    ).toThrow(/runtimePeerSeed/);

    const workers: InProcessRustEngineWorker[] = [];
    const blocked: string[] = [];
    const leaderErrors: string[] = [];
    const leaderTraces: string[] = [];
    const followerStatuses: string[] = [];
    const followerSlices: string[][] = [];
    const tabA = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (n) => hub.create(n),
      createWorker: () => {
        const w = makeWorker();
        workers.push(w);
        return w;
      },
      locks,
      onPaymentRequired: (id) => blocked.push(`leader:${id}`),
      onSyncError: (m) => leaderErrors.push(m),
      onSyncTrace: (m) => leaderTraces.push(m),
      openOptions,
      tabId: "sec-leader",
    });
    let followerRestarts = 0;
    const tabB = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (n) => hub.create(n),
      createWorker: makeWorker,
      locks,
      onEngineRestart: () => {
        followerRestarts += 1;
      },
      onInvalidateSlices: (s) => followerSlices.push([...s]),
      onPaymentRequired: (id) => blocked.push(`follower:${id}`),
      onSyncStatus: (st) => followerStatuses.push(st.lifecycle),
      openOptions,
      tabId: "sec-follower",
    });
    try {
      tabA.start();
      await waitUntil(() => tabA.getState().status === "leader");
      tabB.start();
      await waitUntil(() => tabB.getState().status === "follower");

      const attacker = hub.create(
        `tearleads-rust-engine:${openOptions.dbName}`,
      );
      const replies: unknown[] = [];
      attacker.addEventListener("message", (ev) => replies.push(ev.data));
      for (const forged of [
        { method: "delete" },
        { method: "close" },
        { method: "open", options: openOptions },
        // Frames and the sync kick exist only between a leader and its worker.
        { bytes: new Uint8Array([0x0a, 1, 0x41]), method: "rawProto" },
        { method: "syncKick" },
      ]) {
        attacker.postMessage({
          command: forged as unknown as Parameters<typeof tabA.execute>[0],
          requestId: `forged-${forged.method}`,
          senderId: "attacker",
          type: "command",
        });
      }
      await new Promise((r) => setTimeout(r, 30));
      attacker.close();
      expect(replies).toEqual([]);
      expect((await tabA.execute({ method: "version" })).kind).toBe("version");

      workers[0]?.emitPushEvent({
        event: "invalidateSlices",
        sliceKeys: ["sync-pushed"],
      });
      workers[0]?.emitPushEvent({
        event: "syncStatus",
        status: {
          authenticated: true,
          credentialsInstalled: false,
          effects: [],
          lastWorkflowResult: null,
          lifecycle: "active",
          pendingAttachmentSyncs: [],
          pendingDocumentSyncs: [],
          pendingHttpRequestId: null,
          primaryAttention: null,
          realtimeState: "acknowledged",
          treeReady: true,
        },
      });
      workers[0]?.emitPushEvent({
        event: "paymentRequired",
        organizationId: "org-1",
      });
      workers[0]?.emitPushEvent({ event: "syncError", message: "test-err" });
      workers[0]?.emitPushEvent({
        event: "syncTrace",
        message: "WebSocket: disconnected reason=closed code=1006 clean=false",
      });
      await waitUntil(
        () =>
          followerSlices.flat().includes("sync-pushed") &&
          followerStatuses.includes("active") &&
          blocked.length === 2,
      );
      expect(blocked.sort()).toEqual(["follower:org-1", "leader:org-1"]);
      expect(leaderErrors).toEqual(["test-err"]);
      expect(leaderTraces).toEqual([
        "WebSocket: disconnected reason=closed code=1006 clean=false",
      ]);

      await tabA.execute({
        bytes: new Uint8Array([7, 8, 9]),
        method: "writeBlob",
        storageKey: "ephemeral-blob",
      });
      await tabA.deleteDatabase();
      expect(tabA.getState().status).toBe("closed");
      await waitUntil(() => tabB.getState().status === "leader");
      expect(followerRestarts).toBeGreaterThanOrEqual(1);
      const afterDel = await tabB.execute({
        method: "readBlob",
        storageKey: "ephemeral-blob",
      });
      expect(afterDel).toEqual({ bytes: null, kind: "blobRead" });
    } finally {
      await tabA.close();
      await tabB.close();
    }
  });
});
