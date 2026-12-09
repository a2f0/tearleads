import { describe, expect, test } from "bun:test";
import {
  buildTrappingEngineWasm,
  createFakeDb,
  createScopeBridge,
  createTrackingBackend,
} from "./coLocatedRustEngine.testUtils";
import {
  type CoLocatedRustEngineResponse,
  transitionCoLocatedRustEngineWorkerState,
} from "./coLocatedRustEngineProtocol";
import {
  adaptCoLocatedSqliteDatabase,
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "./coLocatedRustEngineWorker";
import type { CoLocatedEngineOpenOptions } from "./protocol";

const TEST_OPEN_OPTIONS: CoLocatedEngineOpenOptions = {
  cipher: "chacha20",
  dbName: "rust-engine-lifecycle-test",
  key: "a".repeat(64),
  persistence: "memory",
  scopeKey: "scope-rust-lifecycle",
};

const trappingModule = buildTrappingEngineWasm();

describe("coLocatedRustEngineWorker lifecycle and failure handling", () => {
  test("rejects commands before open, replies to malformed requests, recovers from WASM trap, and closes DB on dispose", async () => {
    const { backend, counts } = createTrackingBackend();
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      wasmModule: trappingModule,
    });
    const beforeOpen = await host.dispatch({ id: 1, method: "version" });
    expect(beforeOpen.ok).toBe(false);
    expect(host.state.status).toBe("closed");
    // ENGINE_FAILED is ignored when not in `open` state.
    expect(
      transitionCoLocatedRustEngineWorkerState(host.state, {
        openOptions: TEST_OPEN_OPTIONS,
        reason: "spurious",
        scopeKey: TEST_OPEN_OPTIONS.scopeKey,
        type: "ENGINE_FAILED",
      }),
    ).toBe(host.state);

    const worker = createScopeBridge(host);
    const opened = await worker.send({
      method: "open",
      options: TEST_OPEN_OPTIONS,
    });
    expect(opened.ok).toBe(true);
    expect(host.state.status).toBe("open");
    if (host.state.status === "open") {
      const unchanged = transitionCoLocatedRustEngineWorkerState(host.state, {
        db: createFakeDb(),
        engine: host.state.engine,
        openOptions: TEST_OPEN_OPTIONS,
        ownedBlobs: null,
        pinStaticScope: false,
        scopeKey: "other-scope",
        type: "OPENED",
      });
      expect(unchanged).toBe(host.state);
    }

    const malformedReplies: CoLocatedRustEngineResponse[] = [];
    const replyWorkerSide = new EventTarget();
    const detachMalformed = host.attach({
      addEventListener(type, listener) {
        replyWorkerSide.addEventListener(type, (event) => {
          if (event instanceof MessageEvent) {
            listener(event);
          }
        });
      },
      postMessage(response) {
        malformedReplies.push(response);
      },
    });
    replyWorkerSide.dispatchEvent(
      new MessageEvent("message", {
        data: { id: 998, method: "exportBackup" },
      }),
    );
    replyWorkerSide.dispatchEvent(
      new MessageEvent("message", { data: { id: 999, method: "open" } }),
    );
    detachMalformed();
    expect(malformedReplies).toEqual([
      {
        error: "Invalid co-located Rust engine request payload.",
        id: 998,
        ok: false,
      },
      {
        error: "Invalid co-located Rust engine request payload.",
        id: 999,
        ok: false,
      },
    ]);
    expect(host.state.status).toBe("open");
    expect(counts.closed).toBe(0);

    const trapped = await worker.send({ method: "migrateSchema" });
    expect(trapped.ok).toBe(false);
    expect(host.state.status).toBe("failed");
    expect(counts.closed).toBe(1);

    const whileFailed = await worker.send({ method: "version" });
    expect(whileFailed.ok).toBe(false);

    const reopened = await worker.send({
      method: "open",
      options: TEST_OPEN_OPTIONS,
    });
    expect(reopened.ok).toBe(true);
    expect(host.state.status).toBe("open");

    worker.detach();
    host.dispose();
    await Promise.resolve();
    expect(host.state.status).toBe("disposed");
    expect(counts.opened).toBe(2);
    expect(counts.closed).toBe(2);
  });

  test("closes DB on open failure, enforces persistent/static blob policies, and unpins static scope on delete", async () => {
    const throwingTrack = createTrackingBackend();
    const hostThrow = createCoLocatedRustEngineWorkerHost({
      backend: throwingTrack.backend,
      blobs: () => {
        throw new Error("blob init failed");
      },
      wasmModule: trappingModule,
    });
    const failedOpen = await hostThrow.dispatch({
      id: 1,
      method: "open",
      options: TEST_OPEN_OPTIONS,
    });
    expect(failedOpen.ok).toBe(false);
    expect(hostThrow.state.status).toBe("closed");
    expect(throwingTrack.counts).toEqual({ closed: 1, deleted: 0, opened: 1 });

    // Persistent `opfs-sahpool` open without explicit blobs fails BEFORE opening DB.
    const persistentTrack = createTrackingBackend();
    const hostPersistent = createCoLocatedRustEngineWorkerHost({
      backend: persistentTrack.backend,
      wasmModule: trappingModule,
    });
    const persistentResp = await hostPersistent.dispatch({
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, persistence: "opfs-sahpool" },
    });
    expect(persistentResp.ok).toBe(false);
    expect(persistentTrack.counts).toEqual({
      closed: 0,
      deleted: 0,
      opened: 0,
    });

    // Static EngineWasmBlobStore refuses cross-scope reuse, and delete invokes deleteBlobs
    // and clears the pin so a new scope can be opened afterwards.
    const sharedTrack = createTrackingBackend();
    const deletedScopes: string[] = [];
    const hostShared = createCoLocatedRustEngineWorkerHost({
      backend: sharedTrack.backend,
      blobs: createInMemoryEngineBlobStore(),
      deleteBlobs(scopeKey) {
        deletedScopes.push(scopeKey);
      },
      wasmModule: trappingModule,
    });
    const firstScope = await hostShared.dispatch({
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-A" },
    });
    expect(firstScope.ok).toBe(true);
    const secondScope = await hostShared.dispatch({
      id: 2,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-B" },
    });
    expect(secondScope.ok).toBe(false);
    const deleted = await hostShared.dispatch({ id: 3, method: "delete" });
    expect(deleted.ok).toBe(true);
    expect(deletedScopes).toEqual(["scope-A"]);
    const afterDeleteNewScope = await hostShared.dispatch({
      id: 4,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-B" },
    });
    expect(afterDeleteNewScope.ok).toBe(true);
    hostShared.dispose();
    await Promise.resolve();
    expect(sharedTrack.counts).toEqual({ closed: 2, deleted: 1, opened: 2 });

    // Failed open on static blobs does NOT pin staticBlobsScopeKey to the failed scope.
    let failFirstOpen = true;
    const retryTrack = createTrackingBackend({
      onOpen: async () => {
        if (failFirstOpen) {
          failFirstOpen = false;
          throw new Error("transient open failure");
        }
      },
    });
    const hostRetry = createCoLocatedRustEngineWorkerHost({
      backend: retryTrack.backend,
      blobs: createInMemoryEngineBlobStore(),
      wasmModule: trappingModule,
    });
    const failedFirst = await hostRetry.dispatch({
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-failed" },
    });
    expect(failedFirst.ok).toBe(false);
    const succeededOther = await hostRetry.dispatch({
      id: 2,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-other" },
    });
    expect(succeededOther.ok).toBe(true);
    hostRetry.dispose();
  });

  test("dispose() during pending backend.open closes the late-arriving DB and never enters open", async () => {
    const openGate: {
      release: (() => void) | null;
      notifyEntered: (() => void) | null;
    } = { notifyEntered: null, release: null };
    const enteredOpen = new Promise<void>((resolve) => {
      openGate.notifyEntered = resolve;
    });
    const { backend, counts } = createTrackingBackend({
      onOpen: async () => {
        openGate.notifyEntered?.();
        await new Promise<void>((resolve) => {
          openGate.release = resolve;
        });
      },
    });
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      wasmModule: trappingModule,
    });
    const pendingOpen = host.dispatch({
      id: 1,
      method: "open",
      options: TEST_OPEN_OPTIONS,
    });
    await enteredOpen;
    host.dispose();
    expect(host.state.status).toBe("disposed");
    openGate.release?.();
    const pendingResult = await pendingOpen;
    expect(pendingResult.ok).toBe(false);
    expect(host.state.status).toBe("disposed");
    expect(counts).toEqual({ closed: 1, deleted: 0, opened: 1 });
  });

  test("delete after WASM trap still deletes DB and invokes deleteBlobs for the trapped scope", async () => {
    const { backend, counts } = createTrackingBackend();
    const deletedScopes: string[] = [];
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      blobs: createInMemoryEngineBlobStore(),
      deleteBlobs(scopeKey) {
        deletedScopes.push(scopeKey);
      },
      wasmModule: trappingModule,
    });
    const opened = await host.dispatch({
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-trapped" },
    });
    expect(opened.ok).toBe(true);
    const trapped = await host.dispatch({ id: 2, method: "migrateSchema" });
    expect(trapped.ok).toBe(false);
    expect(host.state.status).toBe("failed");

    const deleted = await host.dispatch({ id: 3, method: "delete" });
    expect(deleted.ok).toBe(true);
    expect(host.state.status).toBe("closed");
    expect(deletedScopes).toEqual(["scope-trapped"]);
    expect(counts.deleted).toBe(1);

    const freshOpen = await host.dispatch({
      id: 4,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-fresh" },
    });
    expect(freshOpen.ok).toBe(true);
    host.dispose();
  });

  test("delete after close still purges DB, invokes deleteBlobs, and unpins static scope; adapt throws without changes()", async () => {
    expect(() =>
      adaptCoLocatedSqliteDatabase({
        close: () => {},
        exec: () => [],
        prepare: () => ({
          bind: () => {},
          finalize: () => {},
          reset: () => {},
          step: () => false,
        }),
      }),
    ).toThrow("must implement changes(total)");

    const { backend, counts } = createTrackingBackend();
    const deletedScopes: string[] = [];
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      blobs: createInMemoryEngineBlobStore(),
      deleteBlobs(scopeKey) {
        deletedScopes.push(scopeKey);
      },
      wasmModule: trappingModule,
    });
    expect(
      (
        await host.dispatch({
          id: 1,
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-closed" },
        })
      ).ok,
    ).toBe(true);
    expect((await host.dispatch({ id: 2, method: "close" })).ok).toBe(true);
    expect(host.state.status).toBe("closed");

    // Delete from `closed` still deletes DB, purges caller blobs, and unpins static scope.
    expect((await host.dispatch({ id: 3, method: "delete" })).ok).toBe(true);
    expect(deletedScopes).toEqual(["scope-closed"]);
    expect(counts.deleted).toBe(1);

    expect(
      (
        await host.dispatch({
          id: 4,
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-next" },
        })
      ).ok,
    ).toBe(true);
    host.dispose();
  });

  test("open A -> open B fails never deletes A; explicit delete(B) purges B only; opaque static blobs stay pinned", async () => {
    const openedNames: string[] = [];
    const deletedNames: string[] = [];
    const deletedBlobScopes: string[] = [];
    const dbNames = new WeakMap<object, string>();
    const backend = {
      async open(opts: CoLocatedEngineOpenOptions) {
        openedNames.push(opts.dbName);
        if (
          opts.dbName === "db-B" &&
          openedNames.filter((n) => n === "db-B").length === 1
        ) {
          throw new Error("corrupt db-B");
        }
        const db = createFakeDb();
        dbNames.set(db, opts.dbName);
        return db;
      },
      async close() {},
      async delete(db: object | null) {
        deletedNames.push(db ? (dbNames.get(db) ?? "unknown") : "null");
      },
    };
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      blobs: () => createInMemoryEngineBlobStore(),
      deleteBlobs(scopeKey) {
        deletedBlobScopes.push(scopeKey);
      },
      wasmModule: trappingModule,
    });
    expect(
      (
        await host.dispatch({
          id: 1,
          method: "open",
          options: {
            ...TEST_OPEN_OPTIONS,
            dbName: "db-A",
            scopeKey: "scope-A",
          },
        })
      ).ok,
    ).toBe(true);
    const failedB = await host.dispatch({
      id: 2,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, dbName: "db-B", scopeKey: "scope-B" },
    });
    expect(failedB.ok).toBe(false);

    // Bare delete after failed open B MUST refuse rather than deleting A.
    const bareDelete = await host.dispatch({ id: 3, method: "delete" });
    expect(bareDelete.ok).toBe(false);
    expect(deletedNames).toEqual([]);
    expect(deletedBlobScopes).toEqual([]);

    // Explicit delete(B) deletes B only and leaves A completely untouched.
    const explicitDeleteB = await host.dispatch({
      id: 4,
      method: "delete",
      options: { ...TEST_OPEN_OPTIONS, dbName: "db-B", scopeKey: "scope-B" },
    });
    expect(explicitDeleteB.ok).toBe(true);
    expect(deletedNames).toEqual(["db-B"]);
    expect(deletedBlobScopes).toEqual(["scope-B"]);
    host.dispose();

    // Opaque static blob store without deleteBlobs or clear() stays pinned after delete.
    const opaqueBlobs = {
      deleteBlob() {},
      readBlob: () => null,
      writeBlob() {},
    };
    const opaqueTrack = createTrackingBackend();
    const hostOpaque = createCoLocatedRustEngineWorkerHost({
      backend: opaqueTrack.backend,
      blobs: opaqueBlobs,
      wasmModule: trappingModule,
    });
    expect(
      (
        await hostOpaque.dispatch({
          id: 1,
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-opaque-A" },
        })
      ).ok,
    ).toBe(true);
    expect((await hostOpaque.dispatch({ id: 2, method: "delete" })).ok).toBe(
      true,
    );
    const crossScope = await hostOpaque.dispatch({
      id: 3,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-opaque-B" },
    });
    expect(crossScope.ok).toBe(false);
    hostOpaque.dispose();

    // Persistent open with blobs but without runtimePeerSeed must fail before backend.open.
    const seedTrack = createTrackingBackend();
    const hostNoSeed = createCoLocatedRustEngineWorkerHost({
      backend: seedTrack.backend,
      blobs: opaqueBlobs,
      wasmModule: trappingModule,
    });
    const noSeedResp = await hostNoSeed.dispatch({
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, persistence: "opfs-sahpool" },
    });
    expect(noSeedResp.ok).toBe(false);
    expect(seedTrack.counts.opened).toBe(0);
    hostNoSeed.dispose();
  });
});
