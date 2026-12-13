import {
  decodeCancelContainerMove,
  decodeContainerNodeResult,
  decodeCreateChildContainer,
  decodeDeleteContainer,
  decodeDiscardBlockedContainerCreate,
  decodeEnsureSystemContainer,
  decodeMoveContainer,
  decodePurgeContainer,
  decodeRelinkDocument,
  decodeRestoreDocumentContent,
  decodeSeedLocalContinuity,
  decodeSeedLocalSyncRefusals,
  decodeSeedVerifyLocal,
} from "./engineMutationDecoders";
import type { EngineMutationMethods } from "./engineMutationTypes";

type SyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

type AsyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type AsyncMutationMethods = {
  readonly [K in keyof EngineMutationMethods]: (
    ...args: Parameters<EngineMutationMethods[K]>
  ) => Promise<ReturnType<EngineMutationMethods[K]>>;
};

export function createEngineMutationMethods(
  callJson: SyncCallJson,
  runtimePeerSeed: string,
): EngineMutationMethods {
  return {
    cancelContainerMove(containerId) {
      return decodeCancelContainerMove(
        callJson("cancelContainerMove", { containerId }),
      );
    },
    createChildContainer(params) {
      return decodeCreateChildContainer(
        callJson("createChildContainer", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    deleteContainer(containerId, requiredAncestorId) {
      return decodeDeleteContainer(
        callJson("deleteContainer", {
          containerId,
          ...(requiredAncestorId !== undefined ? { requiredAncestorId } : {}),
        }),
      );
    },
    discardBlockedContainerCreate(containerId) {
      return decodeDiscardBlockedContainerCreate(
        callJson("discardBlockedContainerCreate", { containerId }),
      );
    },
    emptyTrash(trashContainerId) {
      return decodePurgeContainer(
        callJson("emptyTrash", { trashContainerId }),
        "emptyTrash",
      );
    },
    ensureSystemContainer(params) {
      return decodeEnsureSystemContainer(
        callJson("ensureSystemContainer", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    moveContainer(containerId, targetParentId) {
      return decodeMoveContainer(
        callJson("moveContainer", { containerId, targetParentId }),
      );
    },
    purgeContainer(containerId) {
      return decodePurgeContainer(
        callJson("purgeContainer", { containerId }),
        "purgeContainer",
      );
    },
    relinkDocument(params) {
      return decodeRelinkDocument(callJson("relinkDocument", { ...params }));
    },
    renameContainer(params) {
      return decodeContainerNodeResult(
        callJson("renameContainer", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    restoreDocumentContent(params) {
      return decodeRestoreDocumentContent(
        callJson("restoreDocumentContent", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    seedLocalContinuity(params) {
      return decodeSeedLocalContinuity(
        callJson("seedLocalContinuity", { ...params }),
      );
    },
    seedLocalSyncRefusals(params) {
      return decodeSeedLocalSyncRefusals(
        callJson("seedLocalSyncRefusals", { ...params }),
      );
    },
    seedVerifyLocal(params) {
      return decodeSeedVerifyLocal(callJson("seedVerifyLocal", { ...params }));
    },
    setContainerIcon(params) {
      return decodeContainerNodeResult(
        callJson("setContainerIcon", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
  };
}

export function createAsyncMutationMethods(
  callJson: AsyncCallJson,
  runtimePeerSeed: string,
): AsyncMutationMethods {
  return {
    async cancelContainerMove(containerId) {
      return decodeCancelContainerMove(
        await callJson("cancelContainerMove", { containerId }),
      );
    },
    async createChildContainer(params) {
      return decodeCreateChildContainer(
        await callJson("createChildContainer", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    async deleteContainer(containerId, requiredAncestorId) {
      return decodeDeleteContainer(
        await callJson("deleteContainer", {
          containerId,
          ...(requiredAncestorId !== undefined ? { requiredAncestorId } : {}),
        }),
      );
    },
    async discardBlockedContainerCreate(containerId) {
      return decodeDiscardBlockedContainerCreate(
        await callJson("discardBlockedContainerCreate", { containerId }),
      );
    },
    async emptyTrash(trashContainerId) {
      return decodePurgeContainer(
        await callJson("emptyTrash", { trashContainerId }),
        "emptyTrash",
      );
    },
    async ensureSystemContainer(params) {
      return decodeEnsureSystemContainer(
        await callJson("ensureSystemContainer", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    async moveContainer(containerId, targetParentId) {
      return decodeMoveContainer(
        await callJson("moveContainer", { containerId, targetParentId }),
      );
    },
    async purgeContainer(containerId) {
      return decodePurgeContainer(
        await callJson("purgeContainer", { containerId }),
        "purgeContainer",
      );
    },
    async relinkDocument(params) {
      return decodeRelinkDocument(
        await callJson("relinkDocument", { ...params }),
      );
    },
    async renameContainer(params) {
      return decodeContainerNodeResult(
        await callJson("renameContainer", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    async restoreDocumentContent(params) {
      return decodeRestoreDocumentContent(
        await callJson("restoreDocumentContent", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
    async seedLocalContinuity(params) {
      return decodeSeedLocalContinuity(
        await callJson("seedLocalContinuity", { ...params }),
      );
    },
    async seedLocalSyncRefusals(params) {
      return decodeSeedLocalSyncRefusals(
        await callJson("seedLocalSyncRefusals", { ...params }),
      );
    },
    async seedVerifyLocal(params) {
      return decodeSeedVerifyLocal(
        await callJson("seedVerifyLocal", { ...params }),
      );
    },
    async setContainerIcon(params) {
      return decodeContainerNodeResult(
        await callJson("setContainerIcon", {
          ...params,
          runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
        }),
      );
    },
  };
}
