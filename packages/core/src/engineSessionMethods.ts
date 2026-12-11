import {
  decodeBackfillResult,
  decodeCloseSessionResult,
  decodeInspectHistoryResult,
  decodeSessionSnapshot,
} from "./engineSessionDecoders";
import type {
  EngineApplyDocumentSessionEditInput,
  EngineInspectDocumentHistoryInput,
  EngineOpenDocumentSessionInput,
  EngineSessionMethods,
} from "./engineSessionTypes";

export function createEngineSessionMethods(
  callJson: (
    method: string,
    params: Record<string, unknown>,
  ) => Record<string, unknown>,
  runtimePeerSeed: string,
): EngineSessionMethods {
  return {
    applyDocumentSessionEdit(params: EngineApplyDocumentSessionEditInput) {
      return decodeSessionSnapshot(
        callJson("applyDocumentSessionEdit", { ...params }),
      );
    },
    closeDocumentSession(localId, options) {
      return decodeCloseSessionResult(
        callJson(
          "closeDocumentSession",
          options ? { ...options, localId } : { localId },
        ),
      );
    },
    inspectDocumentHistory(params: EngineInspectDocumentHistoryInput) {
      return decodeInspectHistoryResult(
        callJson("inspectDocumentHistory", { ...params }),
      );
    },
    openDocumentSession(params: EngineOpenDocumentSessionInput) {
      return decodeSessionSnapshot(
        callJson("openDocumentSession", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    runIndexBackfillBatch(options) {
      return decodeBackfillResult(
        callJson("runIndexBackfillBatch", options ? { ...options } : {}),
      );
    },
  };
}

export function createAsyncSessionMethods(
  callJson: (
    method: string,
    params: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
  runtimePeerSeed: string,
): {
  readonly [K in keyof EngineSessionMethods]: (
    ...args: Parameters<EngineSessionMethods[K]>
  ) => Promise<ReturnType<EngineSessionMethods[K]>>;
} {
  return {
    async applyDocumentSessionEdit(params) {
      return decodeSessionSnapshot(
        await callJson("applyDocumentSessionEdit", { ...params }),
      );
    },
    async closeDocumentSession(localId, options) {
      return decodeCloseSessionResult(
        await callJson(
          "closeDocumentSession",
          options ? { ...options, localId } : { localId },
        ),
      );
    },
    async inspectDocumentHistory(params) {
      return decodeInspectHistoryResult(
        await callJson("inspectDocumentHistory", { ...params }),
      );
    },
    async openDocumentSession(params) {
      return decodeSessionSnapshot(
        await callJson("openDocumentSession", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    async runIndexBackfillBatch(options) {
      return decodeBackfillResult(
        await callJson("runIndexBackfillBatch", options ? { ...options } : {}),
      );
    },
  };
}
