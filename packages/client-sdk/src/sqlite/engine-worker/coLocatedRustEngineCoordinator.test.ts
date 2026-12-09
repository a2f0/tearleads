import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  realSqliteWasmBackend,
  TestLockManager,
  waitUntil,
} from "./coLocatedEngine.testUtils";
import type { CoLocatedDatabaseBackend } from "./coLocatedEngineWorker";
import type {
  CoLocatedRustBroadcastChannel,
  CoLocatedRustCrossTabMessage,
} from "./coLocatedRustCrossTab";
import {
  type CoLocatedRustDedicatedWorker,
  createCoLocatedRustEngineCoordinator,
} from "./coLocatedRustEngineCoordinator";
import type {
  CoLocatedRustEngineRequest,
  CoLocatedRustEngineWorkerMessage,
} from "./coLocatedRustEngineProtocol";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "./coLocatedRustEngineWorker";
import type { CoLocatedSqliteDatabase } from "./coLocatedStorageBridge";
import type { CoLocatedEngineOpenOptions } from "./protocol";

const ENGINE_WASM_PATH = resolve(
  import.meta.dir,
  "../../../../core/pkg/engine/tearleads_engine_wasm.wasm",
);

class TestRustBroadcastHub {
  private readonly channelsByName = new Map<
    string,
    Set<TestRustChannelEndpoint>
  >();

  create(name: string): TestRustChannelEndpoint {
    const endpoint = new TestRustChannelEndpoint(name, this);
    const group = this.channelsByName.get(name) ?? new Set();
    group.add(endpoint);
    this.channelsByName.set(name, group);
    return endpoint;
  }

  broadcast(
    name: string,
    sender: TestRustChannelEndpoint,
    message: CoLocatedRustCrossTabMessage,
  ): void {
    for (const target of this.channelsByName.get(name) ?? []) {
      if (target !== sender) {
        target.deliver(message);
      }
    }
  }

  remove(name: string, endpoint: TestRustChannelEndpoint): void {
    this.channelsByName.get(name)?.delete(endpoint);
  }
}

class TestRustChannelEndpoint implements CoLocatedRustBroadcastChannel {
  closed = false;
  private readonly messageListeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();

  constructor(
    private readonly name: string,
    private readonly hub: TestRustBroadcastHub,
  ) {}

  addEventListener(
    _type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    this.messageListeners.add(listener);
  }

  removeEventListener(
    _type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    this.messageListeners.delete(listener);
  }

  postMessage(message: CoLocatedRustCrossTabMessage): void {
    if (!this.closed) {
      this.hub.broadcast(this.name, this, message);
    }
  }

  deliver(message: CoLocatedRustCrossTabMessage): void {
    if (this.closed) {
      return;
    }
    queueMicrotask(() => {
      if (!this.closed) {
        const event = new MessageEvent("message", { data: message });
        for (const fn of this.messageListeners) {
          fn(event);
        }
      }
    });
  }

  close(): void {
    this.closed = true;
    this.messageListeners.clear();
    this.hub.remove(this.name, this);
  }
}

class InProcessRustEngineWorker implements CoLocatedRustDedicatedWorker {
  terminated = false;
  private readonly host;
  private readonly detach: () => void;
  private readonly workerListeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();
  private readonly hostMessageListeners = new Set<
    (event: MessageEvent<unknown>) => void
  >();

  constructor(
    wasmModule: WebAssembly.Module,
    backend: CoLocatedDatabaseBackend,
    blobs: ReturnType<typeof createInMemoryEngineBlobStore>,
  ) {
    this.host = createCoLocatedRustEngineWorkerHost({
      backend,
      blobs,
      runtimePeerSeed: "coordinator-test-peer-seed",
      wasmModule,
    });
    this.detach = this.host.attach({
      addEventListener: (_type, listener) => {
        this.workerListeners.add(listener);
      },
      postMessage: (message: CoLocatedRustEngineWorkerMessage) => {
        if (this.terminated) {
          return;
        }
        queueMicrotask(() => {
          if (!this.terminated) {
            const event = new MessageEvent("message", { data: message });
            for (const fn of this.hostMessageListeners) {
              fn(event);
            }
          }
        });
      },
      removeEventListener: (_type, listener) => {
        this.workerListeners.delete(listener);
      },
    });
  }

  addEventListener(
    type: "message" | "error",
    listener:
      | ((event: MessageEvent<unknown>) => void)
      | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.hostMessageListeners.add(
        listener as (event: MessageEvent<unknown>) => void,
      );
    }
  }

  removeEventListener(
    type: "message" | "error",
    listener:
      | ((event: MessageEvent<unknown>) => void)
      | ((event: Event) => void),
  ): void {
    if (type === "message") {
      this.hostMessageListeners.delete(
        listener as (event: MessageEvent<unknown>) => void,
      );
    }
  }

  postMessage(request: CoLocatedRustEngineRequest): void {
    if (this.terminated) {
      return;
    }
    queueMicrotask(() => {
      if (!this.terminated) {
        const event = new MessageEvent("message", { data: request });
        for (const fn of this.workerListeners) {
          fn(event);
        }
      }
    });
  }

  emitPushEvent(event: CoLocatedRustEngineWorkerMessage): void {
    if (this.terminated) {
      return;
    }
    const msg = new MessageEvent("message", { data: event });
    for (const fn of this.hostMessageListeners) {
      fn(msg);
    }
  }

  terminate(): void {
    this.terminated = true;
    this.detach();
    this.hostMessageListeners.clear();
    this.host.dispose();
  }
}

describe("createCoLocatedRustEngineCoordinator (multi-tab Rust engine worker)", () => {
  test("elects one leader, forwards follower commands, fans out invalidations, and fails over cleanly", async () => {
    const wasmBytes = new Uint8Array(await readFile(ENGINE_WASM_PATH));
    const wasmModule = await WebAssembly.compile(wasmBytes);
    const locks = new TestLockManager();
    const hub = new TestRustBroadcastHub();
    const sharedBlobs = createInMemoryEngineBlobStore();

    // Reuse one ChaCha20 SQLite handle across leader handover to simulate persistent OPFS storage.
    let sharedDb: CoLocatedSqliteDatabase | null = null;
    const sharedPersistentBackend: CoLocatedDatabaseBackend = {
      async open(options) {
        if (!sharedDb) {
          sharedDb = await realSqliteWasmBackend.open({
            ...options,
            persistence: "memory",
          });
        }
        return sharedDb;
      },
      async close() {},
      async delete() {
        if (sharedDb) {
          await realSqliteWasmBackend.delete(sharedDb);
          sharedDb = null;
        }
      },
    };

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

      // Both tabs received invalidations for containers & documents.
      await waitUntil(() => tabBInvalidations.length >= 2);
      expect(tabAInvalidations.flat()).toContain("containers");
      expect(tabAInvalidations.flat()).toContain("documents");
      expect(tabBInvalidations.flat()).toContain("containers");
      expect(tabBInvalidations.flat()).toContain("documents");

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

  test("rejects forged cross-tab lifecycle commands, fans out push events, and handles deleteDatabase", async () => {
    const wasmModule = await WebAssembly.compile(
      new Uint8Array(await readFile(ENGINE_WASM_PATH)),
    );
    const locks = new TestLockManager();
    const hub = new TestRustBroadcastHub();
    const blobs = createInMemoryEngineBlobStore();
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
    const leaderErrors: string[] = [];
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
      onSyncError: (m) => leaderErrors.push(m),
      openOptions,
      tabId: "sec-leader",
    });
    const tabB = createCoLocatedRustEngineCoordinator({
      createBroadcastChannel: (n) => hub.create(n),
      createWorker: makeWorker,
      locks,
      onInvalidateSlices: (s) => followerSlices.push([...s]),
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
          effects: [],
          lifecycle: "active",
          pendingAttachmentSyncs: [],
          pendingDocumentSyncs: [],
          pendingHttpRequestId: null,
          primaryAttention: null,
          realtimeState: "acknowledged",
          treeReady: true,
        },
      });
      workers[0]?.emitPushEvent({ event: "syncError", message: "test-err" });
      await waitUntil(
        () =>
          followerSlices.flat().includes("sync-pushed") &&
          followerStatuses.includes("active"),
      );
      expect(leaderErrors).toEqual(["test-err"]);

      await tabA.execute({
        bytes: new Uint8Array([7, 8, 9]),
        method: "writeBlob",
        storageKey: "ephemeral-blob",
      });
      await tabA.deleteDatabase();
      expect(tabA.getState().status).toBe("closed");
      await waitUntil(() => tabB.getState().status === "leader");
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
