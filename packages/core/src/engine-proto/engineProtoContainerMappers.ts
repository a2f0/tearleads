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
import { copyOptStringFields, createEnumDecoder } from "./engineProtoCodec";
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
  const req: {
    displayName?: string;
    effectiveAccessLevel?: string;
    icon?: string;
    id: string;
    localCreatedAt?: string;
    localUpdatedAt?: string;
    metadataDocumentId?: string;
    organizationId: string;
    parentId?: string;
    rootLaneMember?: boolean;
    serverCreatedAt?: string;
    serverUpdatedAt?: string;
    systemSlot?: string;
  } = { id: params.id, organizationId: params.organizationId };
  copyOptStringFields(req, params, [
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
  ]);
  if (params.rootLaneMember !== undefined) {
    req.rootLaneMember = params.rootLaneMember;
  }
  return req;
}

export function buildSetPrimaryDocRequest(
  params: EngineSetContainerPrimaryDocumentInput,
  runtimePeerSeed: string,
) {
  const req: {
    containerId: string;
    documentId?: string;
    runtimePeerSeed: string;
    userId?: string;
  } = { containerId: params.containerId, runtimePeerSeed };
  copyOptStringFields(req, params, ["documentId", "userId"]);
  return req;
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
  const req: {
    awaitParentListing: boolean;
    containerId?: string;
    deferRemoteSync: boolean;
    icon?: string;
    name: string;
    organizationId?: string;
    parentId: string;
    runtimePeerSeed: string;
    systemSlot?: string;
    userId?: string;
  } = {
    awaitParentListing: params.awaitParentListing === true,
    deferRemoteSync: params.deferRemoteSync === true,
    name: params.name,
    parentId: params.parentId,
    runtimePeerSeed,
  };
  copyOptStringFields(req, params, [
    "containerId",
    "icon",
    "organizationId",
    "systemSlot",
    "userId",
  ]);
  return req;
}

export function buildEnsureSystemContainerRequest(
  params: EngineEnsureSystemContainerInput,
  runtimePeerSeed: string,
) {
  const req: {
    awaitParentListing: boolean;
    deferRemoteSync: boolean;
    icon?: string;
    localCopyId?: string;
    name: string;
    organizationId: string;
    parentId: string;
    promoteLocalOnly: boolean;
    runtimePeerSeed: string;
    systemSlot: string;
    userId?: string;
  } = {
    awaitParentListing: params.awaitParentListing === true,
    deferRemoteSync: params.deferRemoteSync === true,
    name: params.name,
    organizationId: params.organizationId,
    parentId: params.parentId,
    promoteLocalOnly: params.promoteLocalOnly === true,
    runtimePeerSeed,
    systemSlot: params.systemSlot,
  };
  copyOptStringFields(req, params, ["icon", "localCopyId", "userId"]);
  return req;
}

export function buildRenameContainerRequest(
  params: EngineRenameContainerInput,
  runtimePeerSeed: string,
) {
  const req: {
    containerId: string;
    name: string;
    runtimePeerSeed: string;
    userId?: string;
  } = { containerId: params.containerId, name: params.name, runtimePeerSeed };
  copyOptStringFields(req, params, ["userId"]);
  return req;
}

export function buildSetContainerIconRequest(
  params: EngineSetContainerIconInput,
  runtimePeerSeed: string,
) {
  const req: {
    containerId: string;
    icon?: string;
    runtimePeerSeed: string;
    userId?: string;
  } = { containerId: params.containerId, runtimePeerSeed };
  copyOptStringFields(req, params, ["icon", "userId"]);
  return req;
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
