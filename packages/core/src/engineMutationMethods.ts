import {
  decodeCancelContainerMove,
  decodeContainerNodeResult,
  decodeCreateChildContainer,
  decodeDeleteContainer,
  decodeDiscardBlockedContainerCreate,
  decodeEnsureSystemContainer,
  decodeMoveContainer,
  decodePurgeContainer,
  decodePurgeDocument,
  decodeRelinkDocument,
  decodeRestoreDocumentContent,
  decodeSeedLocalContinuity,
  decodeSeedLocalSyncRefusals,
  decodeSeedVerifyLocal,
} from "./engineMutationDecoders";
import type { EngineMutationMethods } from "./engineMutationTypes";

type AsyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type AsyncMutationMethods = {
  readonly [K in keyof EngineMutationMethods]: (
    ...args: Parameters<EngineMutationMethods[K]>
  ) => Promise<ReturnType<EngineMutationMethods[K]>>;
};

type AsyncMethodAdapter = <T>(
  method: string,
  params: Record<string, unknown>,
  decode: (raw: Record<string, unknown>) => T,
) => Promise<T>;

type SeedMutationMethod =
  | "seedLocalContinuity"
  | "seedLocalSyncRefusals"
  | "seedVerifyLocal";

function buildSeedMutationMethods(
  invoke: AsyncMethodAdapter,
): Pick<AsyncMutationMethods, SeedMutationMethod> {
  return {
    seedLocalContinuity: (params) =>
      invoke("seedLocalContinuity", { ...params }, decodeSeedLocalContinuity),
    seedLocalSyncRefusals: (params) =>
      invoke(
        "seedLocalSyncRefusals",
        { ...params },
        decodeSeedLocalSyncRefusals,
      ),
    seedVerifyLocal: (params) =>
      invoke("seedVerifyLocal", { ...params }, decodeSeedVerifyLocal),
  };
}

function buildCoreMutationMethods(
  invoke: AsyncMethodAdapter,
  runtimePeerSeed: string,
): Omit<AsyncMutationMethods, SeedMutationMethod> {
  const withSeed = <P extends { readonly runtimePeerSeed?: string }>(
    params: P,
  ): Record<string, unknown> => ({
    ...params,
    runtimePeerSeed,
  });

  return {
    cancelContainerMove: (containerId) =>
      invoke("cancelContainerMove", { containerId }, decodeCancelContainerMove),
    createChildContainer: (params) =>
      invoke(
        "createChildContainer",
        withSeed(params),
        decodeCreateChildContainer,
      ),
    deleteContainer: (containerId, requiredAncestorId) =>
      invoke(
        "deleteContainer",
        {
          containerId,
          ...(requiredAncestorId !== undefined ? { requiredAncestorId } : {}),
        },
        decodeDeleteContainer,
      ),
    discardBlockedContainerCreate: (containerId) =>
      invoke(
        "discardBlockedContainerCreate",
        { containerId },
        decodeDiscardBlockedContainerCreate,
      ),
    emptyTrash: (trashContainerId) =>
      invoke("emptyTrash", { trashContainerId }, (raw) =>
        decodePurgeContainer(raw, "emptyTrash"),
      ),
    ensureSystemContainer: (params) =>
      invoke(
        "ensureSystemContainer",
        withSeed(params),
        decodeEnsureSystemContainer,
      ),
    moveContainer: (containerId, targetParentId) =>
      invoke(
        "moveContainer",
        { containerId, targetParentId },
        decodeMoveContainer,
      ),
    purgeContainer: (containerId) =>
      invoke("purgeContainer", { containerId }, (raw) =>
        decodePurgeContainer(raw, "purgeContainer"),
      ),
    purgeDocument: (localId, documentId) =>
      invoke(
        "purgeDocument",
        {
          localId,
          ...(documentId !== undefined ? { documentId } : {}),
        },
        decodePurgeDocument,
      ),
    relinkDocument: (params) =>
      invoke("relinkDocument", { ...params }, decodeRelinkDocument),
    renameContainer: (params) =>
      invoke("renameContainer", withSeed(params), decodeContainerNodeResult),
    restoreDocumentContent: (params) =>
      invoke(
        "restoreDocumentContent",
        withSeed(params),
        decodeRestoreDocumentContent,
      ),
    setContainerIcon: (params) =>
      invoke("setContainerIcon", withSeed(params), decodeContainerNodeResult),
  };
}

export function createAsyncMutationMethods(
  callJson: AsyncCallJson,
  runtimePeerSeed: string,
): AsyncMutationMethods {
  const invoke: AsyncMethodAdapter = async (method, params, decode) =>
    decode(await callJson(method, params));
  return {
    ...buildCoreMutationMethods(invoke, runtimePeerSeed),
    ...buildSeedMutationMethods(invoke),
  };
}
