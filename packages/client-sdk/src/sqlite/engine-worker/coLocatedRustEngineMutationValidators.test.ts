import { expect, test } from "bun:test";
import type {
  AsyncEngineHost,
  EnginePurgeDocumentOptions,
  EnginePurgeDocumentResult,
} from "@tearleads/core/engine-wasm";
import { wrapDirectEngineHostAsAsync } from "../../engine/directEngineTransport";
import type { DirectEngineHost } from "../../engine/engineClientTypes";
import { dispatchAsyncMutationEngineShared } from "./coLocatedRustEngineMutationDispatch";
import { hasValidMutationMethodPayload } from "./coLocatedRustEngineMutationValidators";

test("the next run of a deletion carries its continuation as text", () => {
  for (const command of [
    { containerId: "c-1", method: "purgeContainer" },
    { method: "emptyTrash", trashContainerId: "trash-1" },
  ]) {
    const accepts = (continuation: unknown) =>
      hasValidMutationMethodPayload(
        { ...command, continuation },
        command.method,
      );
    expect([undefined, "{}", 1, {}, null].map(accepts)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  }
});

test("purgeDocument validates optional expectedContainerId and expectedTrashId", () => {
  for (const field of ["expectedContainerId", "expectedTrashId"] as const) {
    const accepts = (value: unknown) =>
      hasValidMutationMethodPayload(
        { [field]: value, localId: "doc-1", method: "purgeDocument" },
        "purgeDocument",
      );
    expect([undefined, "ctr-1", "", null, 42].map(accepts)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ]);
  }
});

test("purgeDocument dispatch forwards expectedContainerId and expectedTrashId to direct and async engines", async () => {
  const localResult: EnginePurgeDocumentResult = {
    deleted: true,
    documentId: "doc-1",
    mode: "local",
    purgedAt: "2026-12-28T00:00:00.000Z",
    reclaimedBlobStorageKeys: [],
  };
  const syncCalls: Array<
    [string, string | undefined, EnginePurgeDocumentOptions | undefined]
  > = [];
  const asyncCalls: Array<
    [string, string | undefined, EnginePurgeDocumentOptions | undefined]
  > = [];
  const directEngine = wrapDirectEngineHostAsAsync({
    purgeDocument(
      localId: string,
      documentId?: string,
      options?: EnginePurgeDocumentOptions,
    ) {
      syncCalls.push([localId, documentId, options]);
      return localResult;
    },
  } as unknown as DirectEngineHost);
  const asyncEngine = {
    async purgeDocument(
      localId: string,
      documentId?: string,
      options?: EnginePurgeDocumentOptions,
    ) {
      asyncCalls.push([localId, documentId, options]);
      return localResult;
    },
  } as unknown as AsyncEngineHost;

  const unbound = { localId: "doc-1", method: "purgeDocument" } as const;
  const bound = {
    documentId: "srv-1",
    expectedContainerId: "sub",
    expectedTrashId: "trash",
    localId: "doc-1",
    method: "purgeDocument",
  } as const;

  await dispatchAsyncMutationEngineShared(
    directEngine,
    unbound,
    async () => undefined,
    () => undefined,
  );
  await dispatchAsyncMutationEngineShared(
    directEngine,
    bound,
    async () => undefined,
    () => undefined,
  );
  await dispatchAsyncMutationEngineShared(
    asyncEngine,
    unbound,
    async () => undefined,
    () => undefined,
  );
  await dispatchAsyncMutationEngineShared(
    asyncEngine,
    bound,
    async () => undefined,
    () => undefined,
  );

  const expected: typeof syncCalls = [
    ["doc-1", undefined, undefined],
    [
      "doc-1",
      "srv-1",
      { expectedContainerId: "sub", expectedTrashId: "trash" },
    ],
  ];
  expect(syncCalls).toEqual(expected);
  expect(asyncCalls).toEqual(expected);
});
