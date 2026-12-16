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

type SyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Record<string, unknown>;

type AsyncCallJson = (
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

type ModeMutationMethods<Async extends boolean> = {
  readonly [K in keyof EngineMutationMethods]: (
    ...args: Parameters<EngineMutationMethods[K]>
  ) => Async extends true
    ? Promise<ReturnType<EngineMutationMethods[K]>>
    : ReturnType<EngineMutationMethods[K]>;
};

type MethodAdapter<Async extends boolean> = <T>(
  method: string,
  params: Record<string, unknown>,
  decode: (raw: Record<string, unknown>) => T,
) => Async extends true ? Promise<T> : T;

type ProtoMigratedMutationMethod =
  | "cancelContainerMove"
  | "createChildContainer"
  | "deleteContainer"
  | "discardBlockedContainerCreate"
  | "emptyTrash"
  | "ensureSystemContainer"
  | "moveContainer"
  | "purgeContainer"
  | "purgeDocument"
  | "relinkDocument"
  | "renameContainer"
  | "restoreDocumentContent"
  | "setContainerIcon";

type EngineSyncJsonMutationMethods = Omit<
  EngineMutationMethods,
  ProtoMigratedMutationMethod
>;

function buildSeedMutationMethods<Async extends boolean>(
  invoke: MethodAdapter<Async>,
): {
  readonly [K in keyof EngineSyncJsonMutationMethods]: (
    ...args: Parameters<EngineSyncJsonMutationMethods[K]>
  ) => Async extends true
    ? Promise<ReturnType<EngineSyncJsonMutationMethods[K]>>
    : ReturnType<EngineSyncJsonMutationMethods[K]>;
} {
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

function buildProtoMigratedMutationMethods<Async extends boolean>(
  invoke: MethodAdapter<Async>,
  runtimePeerSeed: string,
): {
  readonly [K in ProtoMigratedMutationMethod]: (
    ...args: Parameters<EngineMutationMethods[K]>
  ) => Async extends true
    ? Promise<ReturnType<EngineMutationMethods[K]>>
    : ReturnType<EngineMutationMethods[K]>;
} {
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

export function createEngineMutationMethods(
  callJson: SyncCallJson,
): EngineSyncJsonMutationMethods {
  return buildSeedMutationMethods<false>((method, params, decode) =>
    decode(callJson(method, params)),
  );
}

export function createAsyncMutationMethods(
  callJson: AsyncCallJson,
  runtimePeerSeed: string,
): ModeMutationMethods<true> {
  const invoke: MethodAdapter<true> = async (method, params, decode) =>
    decode(await callJson(method, params));
  return {
    ...buildProtoMigratedMutationMethods<true>(invoke, runtimePeerSeed),
    ...buildSeedMutationMethods<true>(invoke),
  };
}
