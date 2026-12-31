import { describe, expect, test } from "bun:test";
import { ErrorCode, TearleadsCoreError } from "@tearleads/core";
import type {
  EngineWasmSyncStatus,
  EngineWasmWorkerSyncMethods,
} from "@tearleads/core/engine-wasm";
import {
  adaptCoLocatedSqliteDatabase,
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "../coLocatedRustEngineWorker";
import { CoLocatedRustSyncEffectRunner } from "../coLocatedRustSyncRunner";
import type { CoLocatedRustWorkerMessage } from "../coLocatedRustWorkerProtocol";
import { dispatchAsyncSyncCommand } from "../dispatch/coLocatedRustAsyncSyncDispatch";
import type { CoLocatedEngineOpenOptions } from "../protocol";
import { transitionCoLocatedRustEngineWorkerState } from "../protocol/coLocatedRustEngineProtocol";
import { describeWorkerError } from "../protocol/coLocatedRustWorkerResponses";
import {
  buildTrappingEngineWasm,
  createFakeDb,
  createScopeBridge,
  createTrackingBackend,
  dispatchEngineRequest,
} from "./coLocatedRustEngine.testUtils";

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
    const beforeOpen = await dispatchEngineRequest(host, {
      id: 1,
      method: "version",
    });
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
        blobs: createInMemoryEngineBlobStore(),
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

    const malformedReplies: CoLocatedRustWorkerMessage[] = [];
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
      { event: "workerStarted" },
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
    const failedOpen = await dispatchEngineRequest(hostThrow, {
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
    const persistentResp = await dispatchEngineRequest(hostPersistent, {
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
    const firstScope = await dispatchEngineRequest(hostShared, {
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-A" },
    });
    expect(firstScope.ok).toBe(true);
    const secondScope = await dispatchEngineRequest(hostShared, {
      id: 2,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-B" },
    });
    expect(secondScope.ok).toBe(false);
    const deleted = await dispatchEngineRequest(hostShared, {
      id: 3,
      method: "delete",
    });
    expect(deleted.ok).toBe(true);
    expect(deletedScopes).toEqual(["scope-A"]);
    const afterDeleteNewScope = await dispatchEngineRequest(hostShared, {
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
    const failedFirst = await dispatchEngineRequest(hostRetry, {
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-failed" },
    });
    expect(failedFirst.ok).toBe(false);
    const succeededOther = await dispatchEngineRequest(hostRetry, {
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
    const pendingOpen = dispatchEngineRequest(host, {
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
    const opened = await dispatchEngineRequest(host, {
      id: 1,
      method: "open",
      options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-trapped" },
    });
    expect(opened.ok).toBe(true);
    const trapped = await dispatchEngineRequest(host, {
      id: 2,
      method: "migrateSchema",
    });
    expect(trapped.ok).toBe(false);
    expect(host.state.status).toBe("failed");

    const deleted = await dispatchEngineRequest(host, {
      id: 3,
      method: "delete",
    });
    expect(deleted.ok).toBe(true);
    expect(host.state.status).toBe("closed");
    expect(deletedScopes).toEqual(["scope-trapped"]);
    expect(counts.deleted).toBe(1);

    const freshOpen = await dispatchEngineRequest(host, {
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
        await dispatchEngineRequest(host, {
          id: 1,
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-closed" },
        })
      ).ok,
    ).toBe(true);
    expect(
      (await dispatchEngineRequest(host, { id: 2, method: "close" })).ok,
    ).toBe(true);
    expect(host.state.status).toBe("closed");

    // Delete from `closed` still deletes DB, purges caller blobs, and unpins static scope.
    expect(
      (await dispatchEngineRequest(host, { id: 3, method: "delete" })).ok,
    ).toBe(true);
    expect(deletedScopes).toEqual(["scope-closed"]);
    expect(counts.deleted).toBe(1);

    expect(
      (
        await dispatchEngineRequest(host, {
          id: 4,
          method: "open",
          options: { ...TEST_OPEN_OPTIONS, scopeKey: "scope-next" },
        })
      ).ok,
    ).toBe(true);
    host.dispose();
  });

  test("open starts wasmModule and backend.open in parallel and closes DB if wasmModule rejects", async () => {
    let backendEntered = false;
    let releaseWasm!: (err: Error) => void;
    const wasmGate = new Promise<WebAssembly.Module>((_resolve, reject) => {
      releaseWasm = reject;
    });
    const { backend, counts } = createTrackingBackend({
      onOpen: async () => {
        backendEntered = true;
      },
    });
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      wasmModule: () => wasmGate,
    });
    const openPromise = dispatchEngineRequest(host, {
      id: 1,
      method: "open",
      options: TEST_OPEN_OPTIONS,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(backendEntered).toBe(true);
    releaseWasm(new Error("wasm fetch failed"));
    const result = await openPromise;
    expect(result.ok).toBe(false);
    expect(counts).toEqual({ closed: 1, deleted: 0, opened: 1 });
    expect(host.state.status).toBe("closed");
  });

  test("WASM trap during async sync control command transitions worker to failed and closes DB", async () => {
    const { backend, counts } = createTrackingBackend();
    const host = createCoLocatedRustEngineWorkerHost({
      backend,
      wasmModule: trappingModule,
    });
    expect(
      (
        await dispatchEngineRequest(host, {
          id: 1,
          method: "open",
          options: TEST_OPEN_OPTIONS,
        })
      ).ok,
    ).toBe(true);
    const trapped = await dispatchEngineRequest(host, {
      id: 2,
      method: "syncStatus",
    });
    expect(trapped.ok).toBe(false);
    expect(host.state.status).toBe("failed");
    expect(counts).toEqual({ closed: 1, deleted: 0, opened: 1 });
    host.dispose();
  });

  test("dispatchAsyncSyncCommand does not retain config or session token if closed mid-command", async () => {
    const status = {
      authenticated: true,
      effects: [],
      lifecycle: "active",
    } as unknown as EngineWasmSyncStatus;
    const config = {
      apiOrigin: "https://api.example",
      appKind: "documents",
      deviceId: "dev-1",
      userId: "u-1",
    };
    const session = { issuedAtMs: 1, token: "tok-mid-close", userId: "u-1" };
    const runCase = async (
      mode: "setSession" | "startFresh" | "startReuse",
    ) => {
      let closed = false;
      const runner = new CoLocatedRustSyncEffectRunner({
        runSerializedSyncCallback: async () => {},
      });
      if (mode === "startReuse") runner.setActiveSyncConfig(config, "tok-old");
      const close = () => {
        closed = true;
        runner.stop();
        return status;
      };
      const engine = {
        syncInit: mode === "startFresh" ? close : () => status,
        syncRequestCrawl: () => status,
        syncSetSession: mode === "startFresh" ? () => status : close,
        syncStatus: () => status,
        syncStep: () => status,
      } as unknown as EngineWasmWorkerSyncMethods;
      await dispatchAsyncSyncCommand(
        engine,
        mode === "setSession"
          ? { method: "syncSetSession", session }
          : { config, method: "syncStart", session },
        runner,
        () => closed,
      );
      expect(runner.matchesActiveSessionToken(session.token)).toBe(false);
      expect(runner.matchesActiveSyncConfig(config)).toBe(false);
    };
    await runCase("setSession");
    await runCase("startFresh");
    await runCase("startReuse");
  });

  test("describeWorkerError preserves TearleadsCoreError error code alongside message", () => {
    expect(
      describeWorkerError(
        new TearleadsCoreError(ErrorCode.INVALID_ARGUMENT, "bad chunk size"),
      ),
    ).toBe("[INVALID_ARGUMENT] bad chunk size");
    expect(
      describeWorkerError(new TearleadsCoreError(ErrorCode.NOT_FOUND, "")),
    ).toBe("[NOT_FOUND]");
    expect(describeWorkerError(new Error("plain error"))).toBe("plain error");
  });
});
