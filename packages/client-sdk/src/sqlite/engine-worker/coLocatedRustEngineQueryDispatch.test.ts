import { expect, test } from "bun:test";
import type { EngineListPendingWritesInput } from "@tearleads/core/engine-wasm";
import { dispatchAsyncQueryOrSyncExtraShared } from "./coLocatedRustEngineQueryDispatch";

type AsyncEngine = Parameters<typeof dispatchAsyncQueryOrSyncExtraShared>[0];

test("the engine learns whether the waiting writes are to be explained", async () => {
  const asked: Array<EngineListPendingWritesInput | undefined> = [];
  const engine = {
    async listPendingWrites(options?: EngineListPendingWritesInput) {
      asked.push(options);
      return {};
    },
  } as unknown as AsyncEngine;
  for (const options of [{}, { limit: 5 }, { withLeavers: true }]) {
    await dispatchAsyncQueryOrSyncExtraShared(
      engine,
      { method: "listPendingWrites", ...options },
      () => {},
    );
  }
  expect(asked).toEqual([{}, { limit: 5 }, { withLeavers: true }]);
});

test("loadDocumentSyncState forwards localId to the engine", async () => {
  const seen: string[] = [];
  const state = {
    category: null,
    lastError: null,
    pendingAttachmentBytes: 0,
    pendingAttachmentCount: 0,
    pendingUpdateCount: 0,
    refusalCode: null,
    status: "synced" as const,
    syncFailureAttemptedAt: null,
  };
  const engine = {
    async loadDocumentSyncState(localId: string) {
      seen.push(localId);
      return state;
    },
  } as unknown as AsyncEngine;
  const result = await dispatchAsyncQueryOrSyncExtraShared(
    engine,
    { localId: "doc-1", method: "loadDocumentSyncState" },
    () => {},
  );
  expect(seen).toEqual(["doc-1"]);
  expect(result).toEqual({ kind: "documentSyncState", state });
});
