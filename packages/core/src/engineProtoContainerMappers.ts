import type { EngineContainerTombstoneResult } from "./engineCommandTypes";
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
} from "./engineMutationTypes";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { mapProtoSyncStatus } from "./engineProtoSyncTypes";
import type {
  EngineWasmContainerInput,
  EngineWasmContainerSummary,
  EngineWasmContainerSyncState,
} from "./engineWasmTypes";
import type {
  EngineProjectionContainerNode,
  EngineRecoveryFolderSummary,
  EngineSetContainerPrimaryDocumentInput,
} from "./engineWorkflowTypes";
import {
  type CancelContainerMoveResponse,
  type ContainerSummary,
  ContainerSyncState,
  ContainerTombstoneReason,
  type CreateChildContainerResponse,
  type DeleteContainerResponse,
  type DeleteContainersResponse,
  type EmptyTrashResponse,
  type EnsureSystemContainerResponse,
  type MoveContainerResponse,
  type ProjectionContainerNode,
  type PurgeContainerResponse,
  type RecordContainerTombstoneResponse,
  type RecoveryFolderSummary,
} from "./generated/tearleads/engine/v1/containers_pb";

function decodeContainerSyncState(
  value: ContainerSyncState,
): EngineWasmContainerSyncState {
  switch (value) {
    case ContainerSyncState.LOCAL_ONLY:
      return "local-only";
    case ContainerSyncState.PENDING:
      return "pending";
    case ContainerSyncState.SYNCED:
      return "synced";
    case ContainerSyncState.BLOCKED:
      return "blocked";
    default:
      throw new Error(`Invalid proto container sync state: ${String(value)}`);
  }
}

export function encodeTombstoneReason(
  reason: "deleted" | "access_revoked",
): ContainerTombstoneReason {
  if (reason === "deleted") return ContainerTombstoneReason.DELETED;
  if (reason === "access_revoked") {
    return ContainerTombstoneReason.ACCESS_REVOKED;
  }
  return ContainerTombstoneReason.UNSPECIFIED;
}

function decodeTombstoneReason(
  reason: ContainerTombstoneReason,
): "deleted" | "access_revoked" {
  if (reason === ContainerTombstoneReason.DELETED) return "deleted";
  if (reason === ContainerTombstoneReason.ACCESS_REVOKED) {
    return "access_revoked";
  }
  throw new Error(`Invalid proto tombstone reason: ${String(reason)}`);
}

export function mapContainerSummary(
  entry: ContainerSummary,
): EngineWasmContainerSummary {
  return {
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

export function requireProjectionNode(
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

export function mapTombstoneResponse(
  res: RecordContainerTombstoneResponse,
): EngineContainerTombstoneResult {
  return {
    cleared: res.cleared,
    containerId: res.containerId,
    generation: Number(res.generation),
    reason: decodeTombstoneReason(res.reason),
    updatedAt: res.updatedAt,
  };
}

export function mapDeleteContainersResponse(res: DeleteContainersResponse): {
  readonly deletedCount: number;
  readonly retainedSessionIds?: ReadonlyArray<string>;
} {
  return {
    deletedCount: Number(res.deletedCount),
    ...(res.retainedSessionIds.length > 0
      ? { retainedSessionIds: [...res.retainedSessionIds] }
      : {}),
  };
}

export function buildUpsertContainerRequest(params: EngineWasmContainerInput) {
  return {
    ...(params.displayName !== undefined
      ? { displayName: params.displayName }
      : {}),
    ...(params.effectiveAccessLevel !== undefined
      ? { effectiveAccessLevel: params.effectiveAccessLevel }
      : {}),
    ...(params.icon !== undefined ? { icon: params.icon } : {}),
    id: params.id,
    ...(params.localCreatedAt !== undefined
      ? { localCreatedAt: params.localCreatedAt }
      : {}),
    ...(params.localUpdatedAt !== undefined
      ? { localUpdatedAt: params.localUpdatedAt }
      : {}),
    ...(params.metadataDocumentId !== undefined
      ? { metadataDocumentId: params.metadataDocumentId }
      : {}),
    organizationId: params.organizationId,
    ...(params.parentId !== undefined ? { parentId: params.parentId } : {}),
    ...(params.rootLaneMember !== undefined
      ? { rootLaneMember: params.rootLaneMember }
      : {}),
    ...(params.serverCreatedAt !== undefined
      ? { serverCreatedAt: params.serverCreatedAt }
      : {}),
    ...(params.serverUpdatedAt !== undefined
      ? { serverUpdatedAt: params.serverUpdatedAt }
      : {}),
    ...(params.systemSlot !== undefined
      ? { systemSlot: params.systemSlot }
      : {}),
  };
}

export function buildSearchContainersRequest(query: string, limit?: number) {
  return {
    ...(limit !== undefined ? { limit: toOptionalUint32(limit, "limit") } : {}),
    query,
  };
}

export function buildSetPrimaryDocRequest(
  params: EngineSetContainerPrimaryDocumentInput,
  runtimePeerSeed: string,
) {
  return {
    containerId: params.containerId,
    ...(params.documentId !== undefined && params.documentId !== null
      ? { documentId: params.documentId }
      : {}),
    runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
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
    ...(params.containerId !== undefined
      ? { containerId: params.containerId }
      : {}),
    deferRemoteSync: params.deferRemoteSync === true,
    ...(params.icon !== undefined && params.icon !== null
      ? { icon: params.icon }
      : {}),
    name: params.name,
    ...(params.organizationId !== undefined
      ? { organizationId: params.organizationId }
      : {}),
    parentId: params.parentId,
    runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
    ...(params.systemSlot !== undefined && params.systemSlot !== null
      ? { systemSlot: params.systemSlot }
      : {}),
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
  };
}

export function buildEnsureSystemContainerRequest(
  params: EngineEnsureSystemContainerInput,
  runtimePeerSeed: string,
) {
  return {
    awaitParentListing: params.awaitParentListing === true,
    deferRemoteSync: params.deferRemoteSync === true,
    ...(params.icon !== undefined && params.icon !== null
      ? { icon: params.icon }
      : {}),
    name: params.name,
    organizationId: params.organizationId,
    parentId: params.parentId,
    promoteLocalOnly: params.promoteLocalOnly === true,
    runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
    systemSlot: params.systemSlot,
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
  };
}

export function buildRenameContainerRequest(
  params: EngineRenameContainerInput,
  runtimePeerSeed: string,
) {
  return {
    containerId: params.containerId,
    name: params.name,
    runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
  };
}

export function buildSetContainerIconRequest(
  params: EngineSetContainerIconInput,
  runtimePeerSeed: string,
) {
  return {
    containerId: params.containerId,
    ...(params.icon !== undefined && params.icon !== null
      ? { icon: params.icon }
      : {}),
    runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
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
  return {
    container: requireProjectionNode(res.container, "ensureSystemContainer"),
    created: res.created,
    intentEnqueued: res.intentEnqueued,
    metadataUpdated: res.metadataUpdated,
    promoted: res.promoted,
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
  if (res.outcome.case === "local") {
    const v = res.outcome.value;
    return {
      containerId: v.containerId,
      deleted: v.deleted,
      deletedAt: v.deletedAt ?? null,
      mode: "local",
    };
  }
  if (res.outcome.case === "remoteSyncStatus") {
    return {
      mode: "remote",
      syncStatus: mapProtoSyncStatus(res.outcome.value),
    };
  }
  throw new Error("Missing outcome in deleteContainer response");
}

export function mapPurgeContainerResponse(
  res: PurgeContainerResponse | EmptyTrashResponse,
  label: string,
): EnginePurgeContainerResult {
  if (res.outcome.case === "local") {
    const v = res.outcome.value;
    return {
      deletedContainerIds: [...v.deletedContainerIds],
      mode: "local",
      purgedDocumentCount: Number(v.purgedDocumentCount),
      rootContainerId: v.rootContainerId,
      unlinkedDocumentCount: Number(v.unlinkedDocumentCount),
    };
  }
  if (res.outcome.case === "remoteSyncStatus") {
    return {
      mode: "remote",
      syncStatus: mapProtoSyncStatus(res.outcome.value),
    };
  }
  throw new Error(`Missing outcome in ${label} response`);
}
