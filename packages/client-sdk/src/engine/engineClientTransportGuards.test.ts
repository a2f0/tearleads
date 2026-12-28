import { describe, expect, test } from "bun:test";
import type {
  AsyncEngineHost,
  EngineWasmSyncStatus,
  EngineWasmWorkerSyncMethods,
} from "@tearleads/core/engine-wasm";
import { EngineWasmTrappedError } from "@tearleads/core/engine-wasm";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import {
  dispatchAsyncSyncCommand,
  wrapSyncMethodsAsAsync,
} from "../sqlite/engine-worker/coLocatedRustAsyncSyncDispatch";
import { createRunnerDispatchSync } from "../sqlite/engine-worker/coLocatedRustDispatchSync";
import {
  MAX_SYNC_HTTP_BLOB_BODY_BYTES,
  MAX_SYNC_HTTP_BODY_BYTES,
  maxSyncHttpBodyBytesForRequest,
} from "../sqlite/engine-worker/coLocatedRustSyncHttp";
import { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { wrapDirectEngineHostAsAsync } from "./directEngineTransport";
import type { DirectEngineHost } from "./engineClientTypes";
import {
  createDirectEngineTransport,
  createEngineClient,
  createRemoteEngineTransport,
} from "./index";

function activeSyncStatus(): EngineWasmSyncStatus {
  return {
    authenticated: true,
    credentialsInstalled: true,
    effects: [],
    lastWorkflowResult: null,
    lifecycle: "active",
    pendingAttachmentSyncs: [],
    pendingDocumentSyncs: [],
    pendingHttpRequestId: null,
    primaryAttention: null,
    realtimeState: "acknowledged",
    treeReady: true,
  };
}

describe("EngineClient transport guards, post-write kick error isolation, and blob body caps", () => {
  test("selects 64 MiB response cap for binary GETs and 16 MiB for JSON or non-GET requests", () => {
    expect(maxSyncHttpBodyBytesForRequest("GET", [])).toBe(
      MAX_SYNC_HTTP_BLOB_BODY_BYTES,
    );
    expect(
      maxSyncHttpBodyBytesForRequest("GET", [
        { name: "Authorization", value: "Bearer tok" },
      ]),
    ).toBe(MAX_SYNC_HTTP_BLOB_BODY_BYTES);
    expect(
      maxSyncHttpBodyBytesForRequest("GET", [
        { name: "Accept", value: "application/json" },
      ]),
    ).toBe(MAX_SYNC_HTTP_BODY_BYTES);
    expect(maxSyncHttpBodyBytesForRequest("POST", [])).toBe(
      MAX_SYNC_HTTP_BODY_BYTES,
    );
    expect(maxSyncHttpBodyBytesForRequest("PUT", [])).toBe(
      MAX_SYNC_HTTP_BODY_BYTES,
    );
  });

  test("post-write sync kick catches syncStep errors and routes them to onSyncError without rejecting writes", async () => {
    const reported: string[] = [];
    const runner = new CoLocatedRustSyncEffectRunner(
      { runSerializedSyncCallback: async () => {} },
      {
        onSyncError: (err) => {
          reported.push(err.message);
        },
      },
    );
    runner.applyStatus(activeSyncStatus());

    const failingSyncEngine = wrapDirectEngineHostAsAsync({
      syncStep() {
        throw new Error("syncStep transient failure");
      },
    } as unknown as DirectEngineHost);
    await expect(
      createRunnerDispatchSync(
        failingSyncEngine,
        runner,
        () => false,
      ).kickAfterWrite(),
    ).resolves.toBeUndefined();

    const failingAsyncEngine = {
      async syncStep() {
        throw new Error("async syncStep transient failure");
      },
    } as unknown as AsyncEngineHost;
    await expect(
      createRunnerDispatchSync(
        failingAsyncEngine,
        runner,
        () => false,
      ).kickAfterWrite(),
    ).resolves.toBeUndefined();

    expect(reported).toEqual([
      "syncStep transient failure",
      "async syncStep transient failure",
    ]);

    // Unconditional status delivery even when `effects` is empty (e.g. buffered pendingDocumentSyncs).
    const observedStatuses: EngineWasmSyncStatus[] = [];
    const statusRunner = new CoLocatedRustSyncEffectRunner(
      { runSerializedSyncCallback: async () => {} },
      {
        onSyncStatus: (status) => {
          observedStatuses.push(status);
        },
      },
    );
    statusRunner.applyStatus(activeSyncStatus());
    const bufferedStatus: EngineWasmSyncStatus = {
      ...activeSyncStatus(),
      credentialsInstalled: false,
      pendingDocumentSyncs: [{ documentId: "doc-1", localId: "loc-1" }],
    };
    const bufferedSyncEngine = wrapDirectEngineHostAsAsync({
      syncStep: () => bufferedStatus,
    } as unknown as DirectEngineHost);
    await createRunnerDispatchSync(
      bufferedSyncEngine,
      statusRunner,
    ).kickAfterWrite();
    expect(observedStatuses.at(-1)?.pendingDocumentSyncs).toEqual([
      { documentId: "doc-1", localId: "loc-1" },
    ]);
  });

  test("wrapDirectEngineHostAsAsync and wrapSyncMethodsAsAsync preserve receiver binding, protoTransport, and errors", async () => {
    class ClassDirectHost {
      readonly #prefix = "bound";
      version() {
        return {
          registeredKinds: [this.#prefix],
          schemaVersion: 1,
          tableCount: 1,
          version: "1",
        };
      }
      syncStep(): never {
        throw new EngineWasmTrappedError("wasm trap");
      }
    }
    const instance = new ClassDirectHost();
    const wrapped = wrapDirectEngineHostAsAsync(
      instance as unknown as DirectEngineHost,
    );
    expect(await wrapped.version()).toEqual({
      registeredKinds: ["bound"],
      schemaVersion: 1,
      tableCount: 1,
      version: "1",
    });
    expect(Reflect.get(wrapped, "then")).toBeUndefined();
    expect(() => wrapped.protoTransport()).toThrow(
      /must provide protoTransport/i,
    );
    await expect(wrapped.syncStep()).rejects.toBeInstanceOf(
      EngineWasmTrappedError,
    );

    const dispatched: Uint8Array[] = [];
    const withTransport = wrapDirectEngineHostAsAsync({
      protoTransport: () => ({
        dispatch(bytes: Uint8Array) {
          dispatched.push(bytes);
          return new Uint8Array([9, 8]);
        },
      }),
    } as unknown as DirectEngineHost);
    expect(
      await withTransport.protoTransport().dispatch(new Uint8Array([1, 2])),
    ).toEqual(new Uint8Array([9, 8]));
    expect(dispatched).toEqual([new Uint8Array([1, 2])]);

    const wrappedSync = wrapSyncMethodsAsAsync(
      instance as unknown as EngineWasmWorkerSyncMethods,
    );
    await expect(wrappedSync.syncStep()).rejects.toBeInstanceOf(
      EngineWasmTrappedError,
    );
  });

  test("EngineClient.deleteDatabase coalesces concurrent calls so purge callback runs once", async () => {
    let purgeCalls = 0;
    let releasePurge: (() => void) | undefined;
    const client = createEngineClient(
      createRemoteEngineTransport(
        {
          callRawProto: async () => new Uint8Array([0x0a, 0x00]),
        },
        {
          deleteDatabase: () =>
            new Promise<void>((resolve) => {
              purgeCalls += 1;
              releasePurge = resolve;
            }),
        },
      ),
    );
    const p1 = client.deleteDatabase?.();
    const p2 = client.deleteDatabase?.();
    // Dispatch during in-flight deleteDatabase must fail explicitly.
    await expect(client.dispatch({ method: "version" })).rejects.toThrow(
      /EngineClient is deleting database/,
    );
    // Wait one tick so closeTransportAndDrain completes and enters deleteDatabase callback.
    await new Promise((r) => setTimeout(r, 10));
    expect(purgeCalls).toBe(1);
    releasePurge?.();
    await Promise.all([p1, p2]);
    expect(purgeCalls).toBe(1);
    await expect(client.deleteDatabase?.()).rejects.toThrow(
      /EngineClient is closed/,
    );
  });

  test("EngineClient stays closed if transport.close throws after deleteDatabase succeeds (without isClosed)", async () => {
    let deleteDone = false;
    const client = createEngineClient({
      async close() {
        throw new Error("close cleanup error");
      },
      async deleteDatabase() {
        deleteDone = true;
      },
      async execute() {
        return { kind: "sliceRevisions", revisions: [] };
      },
    });
    await expect(client.deleteDatabase?.()).rejects.toThrow(
      /close cleanup error/,
    );
    expect(deleteDone).toBe(true);
    await expect(client.dispatch({ method: "version" })).rejects.toThrow(
      /EngineClient is closed/,
    );
  });

  test("EngineClient recovers cleanly on DELETE_ABORTED with in-flight slice fetch and sync deleteDatabase throw", async () => {
    let fetchCount = 0;
    let releaseFirstFetch: (() => void) | undefined;
    let releaseDelete: (() => void) | undefined;
    let syncThrow = false;
    const client = createEngineClient({
      deleteDatabase() {
        if (syncThrow) {
          throw new Error("sync delete guard error");
        }
        return new Promise<void>((_, reject) => {
          releaseDelete = () =>
            reject(new Error("transient worker delete fail"));
        });
      },
      execute(command) {
        if (command.method === "getSliceSnapshot") {
          fetchCount += 1;
          const rev = fetchCount;
          if (rev === 1) {
            return new Promise((resolve) => {
              releaseFirstFetch = () =>
                resolve({
                  kind: "sliceSnapshot",
                  snapshot: {
                    revision: rev,
                    slice: "favorites",
                    state: { containers: [], documents: [] },
                  },
                });
            });
          }
          return Promise.resolve({
            kind: "sliceSnapshot",
            snapshot: {
              revision: rev,
              slice: "favorites",
              state: { containers: [], documents: [] },
            },
          });
        }
        return Promise.resolve({ kind: "sliceRevisions", revisions: [] });
      },
    });

    const unsub = client.subscribe("favorites", () => {});
    expect(fetchCount).toBe(1);
    const delPromise = client.deleteDatabase?.();
    await expect(
      client.dispatch({ method: "listSliceRevisions" }),
    ).rejects.toThrow(/deleting database/);
    // First fetch resolves during deleting; must settle instead of sticking in fetching.
    releaseFirstFetch?.();
    await new Promise((r) => setTimeout(r, 5));
    expect(client.getSnapshot("favorites").status).toBe("ready");
    // Abort delete -> DELETE_ABORTED restores open and triggers fresh re-invalidation.
    releaseDelete?.();
    await expect(delPromise).rejects.toThrow(/transient worker delete fail/);
    await new Promise((r) => setTimeout(r, 5));
    expect(fetchCount).toBeGreaterThanOrEqual(2);
    expect(client.getSnapshot("favorites").revision).toBe(fetchCount);

    // Synchronous throw in deleteDatabase must revert deleting -> open cleanly.
    syncThrow = true;
    await expect(client.deleteDatabase?.()).rejects.toThrow(
      /sync delete guard error/,
    );
    await expect(
      client.dispatch({ method: "listSliceRevisions" }),
    ).resolves.toEqual({ kind: "sliceRevisions", revisions: [] });
    unsub();
    await client.close();
  });

  test("directEngineTransport.deleteDatabase waits for an in-flight close() drain before purging", async () => {
    const order: string[] = [];
    const fakeHost = {
      close() {
        order.push("hostClose");
      },
      listSliceRevisions() {
        return [];
      },
    } as unknown as Parameters<typeof createDirectEngineTransport>[0];
    const transport = createDirectEngineTransport(fakeHost, {
      closeHostOnClose: true,
      deleteDatabase: () => {
        order.push("purge");
      },
    });
    const inflight = transport.execute({ method: "listSliceRevisions" });
    const closePromise = transport.close?.();
    const deletePromise = transport.deleteDatabase?.();
    await expect(inflight).rejects.toThrow(/closed/);
    await Promise.all([closePromise, deletePromise]);
    expect(order).toEqual(["hostClose", "purge"]);
  });

  test("directEngineTransport suppresses post-close status, invalidation, and token retention when closed mid-command", async () => {
    const events: string[] = [];
    let closePromise: Promise<void> | undefined;
    const status = activeSyncStatus();
    const fakeHost = {
      close: () => events.push("hostClose"),
      listSliceRevisions: () => {
        events.push("listSliceRevisions");
        return [{ revision: 1, slice: "explorer" }];
      },
      syncSetSession: () => {
        events.push("syncSetSession");
        closePromise = transport.close?.() ?? Promise.resolve();
        return status;
      },
      syncStep: () => {
        events.push("syncStep");
        return status;
      },
    } as unknown as DirectEngineHost;
    const transport = createDirectEngineTransport(fakeHost, {
      closeHostOnClose: true,
      syncNetwork: { onSyncStatus: () => events.push("onSyncStatus") },
    });
    transport.subscribePushEvents?.({
      onInvalidateSlices: () => events.push("onInvalidateSlices"),
      onSyncStatus: () => events.push("pushSyncStatus"),
    });

    const session = { issuedAtMs: 1, token: "tok-mid-close", userId: "u-1" };
    const result = await transport.execute({
      method: "syncSetSession",
      session,
    });
    await closePromise;
    expect(result).toEqual({ kind: "syncStatus", status });
    expect(events).toEqual([
      "listSliceRevisions",
      "syncSetSession",
      "syncStep",
      "hostClose",
    ]);

    let closed = false;
    const runner = new CoLocatedRustSyncEffectRunner({
      runSerializedSyncCallback: async () => {},
    });
    const syncHost = wrapSyncMethodsAsAsync({
      syncSetSession: () => {
        closed = true;
        runner.stop();
        return status;
      },
      syncStep: () => status,
    } as unknown as EngineWasmWorkerSyncMethods);
    await dispatchAsyncSyncCommand(
      syncHost,
      { method: "syncSetSession", session },
      runner,
      () => closed,
    );
    expect(runner.matchesActiveSessionToken("tok-mid-close")).toBe(false);
  });

  test("remoteEngineTransport.deleteDatabase aborts purge when drain times out and closes EngineClient", async () => {
    let releaseRpc: (() => void) | undefined;
    let markRpcStarted: (() => void) | undefined;
    const rpcStarted = new Promise<void>((resolve) => {
      markRpcStarted = resolve;
    });
    let purgeCalled = false;
    let channelClosed = false;
    const client = createEngineClient(
      createRemoteEngineTransport(
        {
          callRawProto: () =>
            new Promise<Uint8Array>((resolve) => {
              markRpcStarted?.();
              releaseRpc = () => resolve(new Uint8Array([0x0a, 0x00]));
            }),
          close: () => {
            channelClosed = true;
          },
        },
        {
          closeTimeoutMs: 15,
          deleteDatabase: () => {
            purgeCalled = true;
          },
        },
      ),
    );

    const inflight = client.dispatch({ method: "listSliceRevisions" });
    await rpcStarted;
    await expect(client.deleteDatabase?.()).rejects.toThrow(/Timed out/);
    expect(purgeCalled).toBe(false);
    expect(channelClosed).toBe(true);
    await expect(client.dispatch({ method: "version" })).rejects.toThrow(
      /EngineClient is closed/,
    );
    releaseRpc?.();
    await inflight;
  });

  test("remoteEngineTransport.deleteDatabase closes EngineClient even if purge callback throws", async () => {
    const client = createEngineClient(
      createRemoteEngineTransport(
        {
          callRawProto: async () => new Uint8Array([0x0a, 0x00]),
        },
        {
          deleteDatabase: () => {
            throw new Error("remote disk unlink failed");
          },
        },
      ),
    );
    await expect(client.deleteDatabase?.()).rejects.toThrow(
      /remote disk unlink failed/,
    );
    await expect(client.dispatch({ method: "version" })).rejects.toThrow(
      /EngineClient is closed/,
    );
  });

  test.if(isNativeLibraryAvailable())(
    "directEngineTransport.deleteDatabase closes EngineClient even if purge callback throws",
    async () => {
      const directEngine = openNativeMemoryEngine();
      const client = createEngineClient(
        createDirectEngineTransport(directEngine, {
          closeHostOnClose: true,
          deleteDatabase: () => {
            throw new Error("direct disk unlink failed");
          },
        }),
      );
      await expect(client.deleteDatabase?.()).rejects.toThrow(
        /direct disk unlink failed/,
      );
      await expect(client.dispatch({ method: "version" })).rejects.toThrow(
        /EngineClient is closed/,
      );
    },
  );
});
