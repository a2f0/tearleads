import type { EngineDomainMethods } from "../engine/engineCommandTypes";
import { mapListContainerAttributionResponse } from "../provenance/engineProvenanceMappers";
import {
  buildCreateChildContainerRequest,
  buildEnsureSystemContainerRequest,
  buildListRecoveryFoldersRequest,
  buildRenameContainerRequest,
  buildSetContainerIconRequest,
  buildSetPrimaryDocRequest,
  buildUpsertContainerRequest,
  mapCancelContainerMoveResponse,
  mapContainerSummary,
  mapCreateChildResponse,
  mapDeleteContainerResponse,
  mapEnsureSystemResponse,
  mapMoveContainerResponse,
  mapNodeResponse,
  mapPurgeContainerResponse,
  mapRecoveryFolder,
} from "./engineProtoContainerMappers";
import {
  createServiceRpcBinder,
  type ProtoMethodBindings,
} from "./engineProtoRpc";

export type EngineProtoContainerMethodKey =
  | "bootstrapLocalRootContainer"
  | "getContainer"
  | "listContainers"
  | "listContainerAttribution"
  | "upsertContainer"
  | "setContainerPrimaryDocument"
  | "listRecoveryFolders"
  | "discardRecoveryFolder"
  | "createChildContainer"
  | "ensureSystemContainer"
  | "renameContainer"
  | "setContainerIcon"
  | "moveContainer"
  | "cancelContainerMove"
  | "discardBlockedContainerCreate"
  | "deleteContainer"
  | "purgeContainer"
  | "emptyTrash";

type EngineContainerMethods = Pick<
  EngineDomainMethods,
  EngineProtoContainerMethodKey
>;

function buildBootstrapRequest(options?: {
  readonly containerId?: string;
  readonly organizationId?: string;
}) {
  return {
    ...(options?.containerId !== undefined
      ? { containerId: options.containerId }
      : {}),
    ...(options?.organizationId !== undefined
      ? { organizationId: options.organizationId }
      : {}),
  };
}

type ContainerCrudMethodKey =
  | "bootstrapLocalRootContainer"
  | "discardRecoveryFolder"
  | "getContainer"
  | "listContainers"
  | "listContainerAttribution"
  | "listRecoveryFolders"
  | "setContainerPrimaryDocument"
  | "upsertContainer";

type ContainerBinder = ReturnType<typeof createServiceRpcBinder<"containers">>;

function createContainerCrudProtoBindings(
  containers: ContainerBinder,
  runtimePeerSeed: string,
) {
  return containers.bind<
    Pick<EngineContainerMethods, ContainerCrudMethodKey>
  >()({
    bootstrapLocalRootContainer: [
      buildBootstrapRequest,
      (res) => ({ containerId: res.containerId, created: res.created }),
    ],
    discardRecoveryFolder: [
      (containerId, organizationId, expectedRevision) => ({
        containerId,
        expectedRevision,
        organizationId,
      }),
      (res) => ({ containerId: res.containerId, discarded: res.discarded }),
    ],
    getContainer: [
      (id) => ({ id }),
      (res) => (res.container ? mapContainerSummary(res.container) : null),
    ],
    listContainerAttribution: [
      (input) => ({ containerId: input.containerId }),
      mapListContainerAttributionResponse,
    ],
    listContainers: [
      (organizationId) =>
        organizationId !== undefined ? { organizationId } : {},
      (res) => res.containers.map(mapContainerSummary),
    ],
    listRecoveryFolders: [
      buildListRecoveryFoldersRequest,
      (res) => res.recoveryFolders.map(mapRecoveryFolder),
    ],
    setContainerPrimaryDocument: [
      (params) => buildSetPrimaryDocRequest(params, runtimePeerSeed),
      (res) => mapNodeResponse(res, "setContainerPrimaryDocument"),
    ],
    upsertContainer: [buildUpsertContainerRequest, (res) => ({ id: res.id })],
  });
}

function createContainerMutationProtoBindings(
  containers: ContainerBinder,
  runtimePeerSeed: string,
) {
  return containers.bind<
    Omit<EngineContainerMethods, ContainerCrudMethodKey>
  >()({
    cancelContainerMove: [
      (containerId) => ({ containerId }),
      mapCancelContainerMoveResponse,
    ],
    createChildContainer: [
      (params) => buildCreateChildContainerRequest(params, runtimePeerSeed),
      mapCreateChildResponse,
    ],
    deleteContainer: [
      (containerId, requiredAncestorId) => ({
        containerId,
        ...(requiredAncestorId !== undefined ? { requiredAncestorId } : {}),
      }),
      mapDeleteContainerResponse,
    ],
    discardBlockedContainerCreate: [
      (containerId) => ({ containerId }),
      (res) => ({ containerId: res.containerId, discarded: res.discarded }),
    ],
    emptyTrash: [
      (trashContainerId, continuation) => ({
        trashContainerId,
        ...(continuation !== undefined ? { continuation } : {}),
      }),
      (res) => mapPurgeContainerResponse(res, "emptyTrash"),
    ],
    ensureSystemContainer: [
      (params) => buildEnsureSystemContainerRequest(params, runtimePeerSeed),
      mapEnsureSystemResponse,
    ],
    moveContainer: [
      (containerId, targetParentId) => ({ containerId, targetParentId }),
      mapMoveContainerResponse,
    ],
    purgeContainer: [
      (containerId, continuation) => ({
        containerId,
        ...(continuation !== undefined ? { continuation } : {}),
      }),
      (res) => mapPurgeContainerResponse(res, "purgeContainer"),
    ],
    renameContainer: [
      (params) => buildRenameContainerRequest(params, runtimePeerSeed),
      (res) => mapNodeResponse(res, "renameContainer"),
    ],
    setContainerIcon: [
      (params) => buildSetContainerIconRequest(params, runtimePeerSeed),
      (res) => mapNodeResponse(res, "setContainerIcon"),
    ],
  });
}

export function createContainerProtoBindings(
  runtimePeerSeed: string,
): ProtoMethodBindings<EngineContainerMethods, "containers"> {
  const containers = createServiceRpcBinder("containers");
  return {
    ...createContainerCrudProtoBindings(containers, runtimePeerSeed),
    ...createContainerMutationProtoBindings(containers, runtimePeerSeed),
  };
}
