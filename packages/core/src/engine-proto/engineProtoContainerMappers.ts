import type {
  EngineCancelContainerMoveResult,
  EngineContainerNodeResult,
  EngineCreateChildContainerInput,
  EngineCreateChildContainerResult,
  EngineDeleteContainerResult,
  EngineEnsureSystemContainerInput,
  EngineEnsureSystemContainerResult,
  EngineMoveContainerResult,
  EnginePurgeContainerResult,
  EngineRenameContainerInput,
  EngineSetContainerIconInput,
} from "../engine/engineMutationTypes";
import type {
  EngineProjectionContainerNode,
  EngineRecoveryFolderSummary,
  EngineSetContainerPrimaryDocumentInput,
} from "../engine/engineWorkflowTypes";
import type {
  EngineWasmContainerInput,
  EngineWasmContainerSummary,
  EngineWasmContainerSyncState,
} from "../engine-wasm/engineWasmTypes";
import {
  type CancelContainerMoveResponse,
  type ContainerSummary,
  ContainerSyncState,
  type CreateChildContainerResponse,
  type DeleteContainerResponse,
  type EmptyTrashResponse,
  type EnsureSystemContainerResponse,
  type MoveContainerResponse,
  type ProjectionContainerNode,
  type PurgeContainerResponse,
  type RecoveryFolderSummary,
} from "../generated/tearleads/engine/v1/containers_pb";
import { createEnumDecoder, optStrings } from "./engineProtoCodec";
import { mapLocalOrRemoteOutcome } from "./engineProtoSyncTypes";

const decodeContainerSyncState = createEnumDecoder<
  ContainerSyncState,
  EngineWasmContainerSyncState
>("proto container sync state", {
  [ContainerSyncState.LOCAL_ONLY]: "local-only",
  [ContainerSyncState.PENDING]: "pending",
  [ContainerSyncState.SYNCED]: "synced",
  [ContainerSyncState.BLOCKED]: "blocked",
});

export function mapContainerSummary(
  entry: ContainerSummary,
): EngineWasmContainerSummary {
  return {
    ...(entry.claimedSystemSlot !== undefined
      ? { claimedSystemSlot: entry.claimedSystemSlot }
      : {}),
    displayName: entry.displayName ?? null,
    effectiveAccessLevel: entry.effectiveAccessLevel,
    icon: entry.icon ?? null,
    id: entry.id,
    localCreatedAt: entry.localCreatedAt,
    localUpdatedAt: entry.localUpdatedAt,
    metadataDocumentId: entry.metadataDocumentId ?? null,
    organizationId: entry.organizationId,
    parentId: entry.parentId ?? null,
    primaryDocumentId: entry.primaryDocumentId ?? null,
    rootLaneMember: entry.rootLaneMember,
    serverCreatedAt: entry.serverCreatedAt ?? null,
    serverUpdatedAt: entry.serverUpdatedAt ?? null,
    syncState: decodeContainerSyncState(entry.syncState),
    systemSlot: entry.systemSlot ?? null,
  };
}

function requireProjectionNode(
  node: ProjectionContainerNode | undefined,
  label: string,
): EngineProjectionContainerNode {
  if (!node) {
    throw new Error(`Missing container node in ${label} response`);
  }
  return {
    effectiveAccessLevel: node.effectiveAccessLevel,
    icon: node.icon ?? null,
    id: node.id,
    metadataDocumentId: node.metadataDocumentId ?? null,
    metadataReady: node.metadataReady,
    name: node.name ?? null,
    organizationId: node.organizationId,
    parentId: node.parentId ?? null,
    primaryDocumentId: node.primaryDocumentId ?? null,
    rootLaneMember: node.rootLaneMember,
    systemSlot: node.systemSlot ?? null,
  };
}

export function mapRecoveryFolder(
  entry: RecoveryFolderSummary,
): EngineRecoveryFolderSummary {
  return {
    containerId: entry.containerId,
    hasStructuralIntent: entry.hasStructuralIntent,
    icon: entry.icon ?? null,
    name: entry.name ?? null,
    organizationId: entry.organizationId,
    pendingUpdateCount: Number(entry.pendingUpdateCount),
    primaryDocumentId: entry.primaryDocumentId ?? null,
    revision: entry.revision,
  };
}

export function buildUpsertContainerRequest(params: EngineWasmContainerInput) {
  return {
    id: params.id,
    organizationId: params.organizationId,
    ...optStrings(params, [
      "displayName",
      "effectiveAccessLevel",
      "icon",
      "localCreatedAt",
      "localUpdatedAt",
      "metadataDocumentId",
      "parentId",
      "serverCreatedAt",
      "serverUpdatedAt",
      "systemSlot",
    ]),
    ...(params.rootLaneMember !== undefined
      ? { rootLaneMember: params.rootLaneMember }
      : {}),
  };
}

export function buildSetPrimaryDocRequest(
  params: EngineSetContainerPrimaryDocumentInput,
  runtimePeerSeed: string,
) {
  return {
    containerId: params.containerId,
    runtimePeerSeed,
    ...optStrings(params, ["documentId", "userId"]),
  };
}

export function buildListRecoveryFoldersRequest(options?: {
  readonly currentOrganizationId?: string;
  readonly accessibleOrganizationIds?: ReadonlyArray<string>;
}) {
  return {
    ...(options?.accessibleOrganizationIds !== undefined
      ? {
          accessibleOrganizations: {
            organizationIds: [...options.accessibleOrganizationIds],
          },
        }
      : {}),
    ...(options?.currentOrganizationId !== undefined
      ? { currentOrganizationId: options.currentOrganizationId }
      : {}),
  };
}

export function buildCreateChildContainerRequest(
  params: EngineCreateChildContainerInput,
  runtimePeerSeed: string,
) {
  return {
    awaitParentListing: params.awaitParentListing === true,
    deferRemoteSync: params.deferRemoteSync === true,
    name: params.name,
    parentId: params.parentId,
    runtimePeerSeed,
    ...optStrings(params, [
      "containerId",
      "icon",
      "organizationId",
      "systemSlot",
      "userId",
    ]),
  };
}

export function buildEnsureSystemContainerRequest(
  params: EngineEnsureSystemContainerInput,
  runtimePeerSeed: string,
) {
  return {
    awaitParentListing: params.awaitParentListing === true,
    deferRemoteSync: params.deferRemoteSync === true,
    name: params.name,
    organizationId: params.organizationId,
    parentId: params.parentId,
    promoteLocalOnly: params.promoteLocalOnly === true,
    runtimePeerSeed,
    systemSlot: params.systemSlot,
    ...optStrings(params, ["icon", "localCopyId", "userId"]),
  };
}

export function buildRenameContainerRequest(
  params: EngineRenameContainerInput,
  runtimePeerSeed: string,
) {
  return {
    containerId: params.containerId,
    name: params.name,
    runtimePeerSeed,
    ...optStrings(params, ["userId"]),
  };
}

export function buildSetContainerIconRequest(
  params: EngineSetContainerIconInput,
  runtimePeerSeed: string,
) {
  return {
    containerId: params.containerId,
    runtimePeerSeed,
    ...optStrings(params, ["icon", "userId"]),
  };
}

export function mapCreateChildResponse(
  res: CreateChildContainerResponse,
): EngineCreateChildContainerResult {
  return {
    container: requireProjectionNode(res.container, "createChildContainer"),
    intentEnqueued: res.intentEnqueued,
  };
}

export function mapEnsureSystemResponse(
  res: EnsureSystemContainerResponse,
): EngineEnsureSystemContainerResult {
  const { created, documentsMoved, intentEnqueued, metadataUpdated, promoted } =
    res;
  return {
    container: requireProjectionNode(res.container, "ensureSystemContainer"),
    created,
    documentsMoved,
    intentEnqueued,
    metadataUpdated,
    promoted,
  };
}

export function mapNodeResponse(
  res: { readonly container?: ProjectionContainerNode | undefined },
  label: string,
): EngineContainerNodeResult {
  return { container: requireProjectionNode(res.container, label) };
}

export function mapMoveContainerResponse(
  res: MoveContainerResponse,
): EngineMoveContainerResult {
  return {
    container: requireProjectionNode(res.container, "moveContainer"),
    intentEnqueued: res.intentEnqueued,
    moved: res.moved,
    previousParentId: res.previousParentId,
  };
}

export function mapCancelContainerMoveResponse(
  res: CancelContainerMoveResponse,
): EngineCancelContainerMoveResult {
  return {
    cancelled: res.cancelled,
    container: requireProjectionNode(res.container, "cancelContainerMove"),
    restoredParentId: res.restoredParentId ?? null,
  };
}

export function mapDeleteContainerResponse(
  res: DeleteContainerResponse,
): EngineDeleteContainerResult {
  return mapLocalOrRemoteOutcome(res.outcome, "deleteContainer", (v) => ({
    containerId: v.containerId,
    deleted: v.deleted,
    deletedAt: v.deletedAt ?? null,
  }));
}

export function mapPurgeContainerResponse(
  res: PurgeContainerResponse | EmptyTrashResponse,
  label: string,
): EnginePurgeContainerResult {
  return mapLocalOrRemoteOutcome(res.outcome, label, (v) => ({
    deletedContainerIds: [...v.deletedContainerIds],
    purgedDocumentCount: Number(v.purgedDocumentCount),
    rootContainerId: v.rootContainerId,
    unlinkedDocumentCount: Number(v.unlinkedDocumentCount),
  }));
}
