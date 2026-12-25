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
