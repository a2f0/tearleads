import { describe, expect, test } from "bun:test";
import type {
  AsyncEngineHost,
  EngineWasmSyncMethods,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import {
  isNativeLibraryAvailable,
  openNativeMemoryEngine,
} from "@tearleads/core/native";
import { kickActiveSyncAfterWrite } from "../sqlite/engine-worker/coLocatedRustSyncDispatch";
import {
  MAX_SYNC_HTTP_BLOB_BODY_BYTES,
  MAX_SYNC_HTTP_BODY_BYTES,
  maxSyncHttpBodyBytesForRequest,
} from "../sqlite/engine-worker/coLocatedRustSyncHttp";
import { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import {
  createDirectEngineTransport,
  createEngineClient,
  createRemoteEngineTransport,
} from "./index";
import { kickActiveAsyncSyncAfterWrite } from "./remoteEngineSessionDispatch";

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

    const failingSyncEngine = {
      syncStep() {
        throw new Error("syncStep transient failure");
      },
    } as unknown as EngineWasmSyncMethods;
    expect(() =>
      kickActiveSyncAfterWrite(failingSyncEngine, runner),
    ).not.toThrow();

    const failingAsyncEngine = {
      async syncStep() {
        throw new Error("async syncStep transient failure");
      },
    } as unknown as AsyncEngineHost;
    await expect(
      kickActiveAsyncSyncAfterWrite(failingAsyncEngine, runner, () => false),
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
    const bufferedSyncEngine = {
      syncStep: () => bufferedStatus,
    } as unknown as EngineWasmSyncMethods;
    kickActiveSyncAfterWrite(bufferedSyncEngine, statusRunner);
    expect(observedStatuses.at(-1)?.pendingDocumentSyncs).toEqual([
      { documentId: "doc-1", localId: "loc-1" },
    ]);
  });

  test("EngineClient.deleteDatabase coalesces concurrent calls so purge callback runs once", async () => {
    let purgeCalls = 0;
    let releasePurge: (() => void) | undefined;
    const client = createEngineClient(
      createRemoteEngineTransport(
        {
          callRawJson: async () =>
            JSON.stringify({ ok: true, result: { revisions: [] } }),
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
          callRawJson: () =>
            new Promise<string>((resolve) => {
              markRpcStarted?.();
              releaseRpc = () =>
                resolve(
                  JSON.stringify({
                    ok: true,
                    result: { revisions: [] },
                  }),
                );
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
          callRawJson: async () =>
            JSON.stringify({ ok: true, result: { revisions: [] } }),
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
