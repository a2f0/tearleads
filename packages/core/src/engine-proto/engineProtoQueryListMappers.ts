import type { EngineContactSummary } from "../engine/engineCommandTypes";
import type {
  EngineDocumentSyncState,
  EngineDocumentSyncStatus,
  EngineListPendingWritesInput,
  EnginePendingHeldPlace,
  EnginePendingLeaver,
  EnginePendingWriteItem,
  EnginePendingWriteItemStatus,
  EnginePendingWriteObjectKind,
  EnginePendingWriteOperation,
  EnginePendingWriteOperationKind,
  EnginePendingWriteOperationStatus,
  EnginePendingWritesResult,
} from "../engine/enginePendingWritesTypes";
import type {
  EngineContactIdentityCandidate,
  EngineListContactIdentityCandidatesOptions,
} from "../engine/engineQueryTypes";
import type {
  EngineCompletedDownloadItem,
  EnginePendingDownloadItem,
} from "../engine/engineWorkflowTypes";
import {
  type CompletedDownloadItem,
  type ContactIdentityCandidate,
  type ContactSummary,
  type ListPendingWritesResponse,
  type LoadDocumentSyncStateResponse,
  type PendingContentDownloadItem,
  type PendingDownloadItem,
  PendingDownloadObjectKind,
  PendingDownloadReason,
} from "../generated/tearleads/engine/v1/queries_pb";
import {
  DocumentSyncStatus,
  type PendingHeldPlace,
  type PendingLeaver,
  type PendingWriteItem,
  PendingWriteObjectKind,
  type PendingWriteOperation,
  PendingWriteOperationKind,
  PendingWriteStatus,
} from "../generated/tearleads/engine/v1/queries_types_pb";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { copyOptStringFields, createEnumDecoder } from "./engineProtoCodec";
import { mapDocumentAvatarSummary } from "./engineProtoDocumentShared";

function mapPendingLeaver(
  leaver: PendingLeaver | undefined,
): EnginePendingLeaver | null {
  return leaver
    ? {
        isFolder: leaver.isFolder,
        name: leaver.name ?? null,
        others: Number(leaver.others),
      }
    : null;
}

function mapPendingHeldPlace(
  held: PendingHeldPlace | undefined,
): EnginePendingHeldPlace | undefined {
  if (!held) return undefined;
  return {
    containerIds: [...held.containerIds],
    containerNames: [...held.containerNames],
    heldPath: held.heldPath,
  };
}

const decodePendingWriteObjectKind = createEnumDecoder<
  PendingWriteObjectKind,
  EnginePendingWriteObjectKind
>("pending write objectKind", {
  [PendingWriteObjectKind.CONTAINER]: "container",
  [PendingWriteObjectKind.DOCUMENT]: "document",
  [PendingWriteObjectKind.UNKNOWN]: "unknown",
});

const decodePendingWriteOperationKind = createEnumDecoder<
  PendingWriteOperationKind,
  EnginePendingWriteOperationKind
>("pending write operationKind", {
  [PendingWriteOperationKind.ATTACHMENT]: "attachment",
  [PendingWriteOperationKind.CREATE]: "create",
  [PendingWriteOperationKind.DEFERRED_UPDATE]: "deferred-update",
  [PendingWriteOperationKind.MOVE]: "move",
  [PendingWriteOperationKind.REVALIDATION]: "revalidation",
  [PendingWriteOperationKind.UPDATE]: "update",
});

const decodePendingWriteOperationStatus = createEnumDecoder<
  PendingWriteStatus,
  EnginePendingWriteOperationStatus
>("pending write operation status", {
  [PendingWriteStatus.PENDING]: "pending",
  [PendingWriteStatus.BLOCKED]: "blocked",
});

const decodePendingWriteItemStatus = createEnumDecoder<
  PendingWriteStatus,
  EnginePendingWriteItemStatus
>("pending write item status", {
  [PendingWriteStatus.PENDING]: "pending",
  [PendingWriteStatus.BLOCKED]: "blocked",
  [PendingWriteStatus.ERROR]: "error",
});

const decodeDocumentSyncStatus = createEnumDecoder<
  DocumentSyncStatus,
  EngineDocumentSyncStatus
>("document sync status", {
  [DocumentSyncStatus.SYNCED]: "synced",
  [DocumentSyncStatus.LOCAL_ONLY]: "local-only",
  [DocumentSyncStatus.PENDING]: "pending",
  [DocumentSyncStatus.BLOCKED]: "blocked",
  [DocumentSyncStatus.ERROR]: "error",
});

const decodePendingObjectKind = createEnumDecoder<
  PendingDownloadObjectKind,
  "document" | "container"
>("pending download objectKind", {
  [PendingDownloadObjectKind.DOCUMENT]: "document",
  [PendingDownloadObjectKind.CONTAINER]: "container",
});

const decodePendingReason = createEnumDecoder<
  PendingDownloadReason,
  "initial" | "continuation"
>("pending download reason", {
  [PendingDownloadReason.INITIAL]: "initial",
  [PendingDownloadReason.CONTINUATION]: "continuation",
});

function mapPendingWriteOperation(
  op: PendingWriteOperation,
): EnginePendingWriteOperation {
  const kind = decodePendingWriteOperationKind(op.kind);
  return {
    byteLength: Number(op.byteLength),
    category: op.category ?? null,
    count: Number(op.count),
    createdAt: op.createdAt ?? null,
    kind,
    lastAttemptedAt: op.lastAttemptedAt ?? null,
    lastError: op.lastError ?? null,
    lastTryError: op.lastTryError ?? null,
    ...(kind === "move"
      ? {
          leaver: mapPendingLeaver(op.leaver),
          returnContainerId: op.returnContainerId ?? null,
        }
      : {}),
    refusalCode: op.refusalCode ?? null,
    status: decodePendingWriteOperationStatus(op.status),
    targetContainerId: op.targetContainerId ?? null,
    updatedAt: op.updatedAt ?? null,
  };
}

function mapPendingWriteItem(item: PendingWriteItem): EnginePendingWriteItem {
  const heldPlace = mapPendingHeldPlace(item.heldPlace);
  return {
    category: item.category ?? null,
    containerId: item.containerId ?? null,
    createdAt: item.createdAt ?? null,
    ...(heldPlace !== undefined ? { heldPlace } : {}),
    localId: item.localId,
    name: item.name ?? null,
    namespace: item.namespace ?? null,
    objectKind: decodePendingWriteObjectKind(item.objectKind),
    operations: item.operations.map(mapPendingWriteOperation),
    organizationId: item.organizationId ?? null,
    primaryRefusalCode: item.primaryRefusalCode ?? null,
    remoteId: item.remoteId ?? null,
    status: decodePendingWriteItemStatus(item.status),
    updatedAt: item.updatedAt ?? null,
  };
}

export function encodeStringListFilter(values?: ReadonlyArray<string>) {
  return values !== undefined ? { values: [...values] } : undefined;
}

export function mapContactSummary(c: ContactSummary): EngineContactSummary {
  return {
    avatar: mapDocumentAvatarSummary(c.avatar),
    birthday: c.birthday,
    containerId: c.containerId ?? null,
    documentId: c.documentId ?? null,
    effectiveAccessLevel: c.effectiveAccessLevel ?? null,
    encapsulationPublicKey: c.encapsulationPublicKey ?? null,
    firstName: c.firstName,
    isSelf: c.isSelf,
    lastName: c.lastName,
    localId: c.localId,
    nickname: c.nickname,
    updatedAt: c.updatedAt,
    userId: c.userId ?? null,
  };
}

export function buildListContactIdentityCandidatesRequest(
  options?: EngineListContactIdentityCandidatesOptions,
) {
  const localIds = encodeStringListFilter(options?.localIds);
  const req: {
    alias?: string;
    documentId?: string;
    limit?: number;
    localIds?: { values: string[] };
    userId?: string;
  } = {};
  copyOptStringFields(req, options, ["alias", "documentId", "userId"]);
  const limit = toOptionalUint32(options?.limit, "limit");
  if (limit !== undefined) req.limit = limit;
  if (localIds !== undefined) req.localIds = localIds;
  return req;
}

export function buildListPendingWritesRequest(
  options?: EngineListPendingWritesInput,
) {
  return {
    ...(options?.limit !== undefined
      ? { limit: toOptionalUint32(options.limit, "limit") }
      : {}),
    withLeavers: options?.withLeavers ?? false,
  };
}

export function mapIdentityCandidate(
  c: ContactIdentityCandidate,
): EngineContactIdentityCandidate {
  return {
    containerId: c.containerId ?? null,
    documentId: c.documentId ?? null,
    encapsulationPublicKey: c.encapsulationPublicKey ?? null,
    firstName: c.firstName ?? null,
    isSelf: c.isSelf,
    lastName: c.lastName ?? null,
    localId: c.localId,
    nickname: c.nickname ?? null,
    recoveryDocumentId: c.recoveryDocumentId ?? null,
    updatedAt: c.updatedAt ?? null,
    userId: c.userId ?? null,
  };
}

export function mapPendingWritesResponse(
  res: ListPendingWritesResponse,
): EnginePendingWritesResult {
  return {
    items: res.items.map(mapPendingWriteItem),
    leaversError: res.leaversError ?? null,
    orphanedDocumentCount: Number(res.orphanedDocumentCount),
    orphanedDocumentIds: [...res.orphanedDocumentIds],
    retainedRecoveryFolderCount: Number(res.retainedRecoveryFolderCount),
    retainedRecoveryFolderIds: [...res.retainedRecoveryFolderIds],
    totalCount: Number(res.totalCount),
  };
}

export function mapDocumentSyncStateResponse(
  res: LoadDocumentSyncStateResponse,
): EngineDocumentSyncState {
  const heldPlace = mapPendingHeldPlace(res.heldPlace);
  return {
    category: res.category ?? null,
    ...(heldPlace !== undefined ? { heldPlace } : {}),
    lastError: res.lastError ?? null,
    pendingAttachmentBytes: Number(res.pendingAttachmentBytes),
    pendingAttachmentCount: res.pendingAttachmentCount,
    pendingUpdateCount: Number(res.pendingUpdateCount),
    refusalCode: res.refusalCode ?? null,
    ...(res.refusedMove !== undefined
      ? {
          refusedMove: {
            returnContainerId: res.refusedMove.returnContainerId ?? null,
          },
        }
      : {}),
    status: decodeDocumentSyncStatus(res.status),
    syncFailureAttemptedAt: res.syncFailureAttemptedAt ?? null,
  };
}

function mapPendingContentItem(
  c: PendingContentDownloadItem,
): EnginePendingDownloadItem {
  return {
    documentId: c.documentId,
    kind: "content",
    lastError: c.lastError ?? null,
    localId: c.localId,
    objectKind: decodePendingObjectKind(c.objectKind),
    reason: decodePendingReason(c.reason),
    title: c.title ?? null,
  };
}

export function mapPendingDownloadItem(
  entry: PendingDownloadItem,
): EnginePendingDownloadItem {
  if (entry.item.case === "content") {
    return mapPendingContentItem(entry.item.value);
  }
  if (entry.item.case === "attachment") {
    const a = entry.item.value;
    return {
      documentId: a.documentId,
      fileName: a.fileName,
      kind: "attachment",
      lastError: a.lastError ?? null,
      localId: a.localId,
      slotId: a.slotId,
      title: a.title ?? null,
    };
  }
  throw new Error("EngineQueryService/ListPendingDownloads missing item oneof");
}

export function mapCompletedDownloadItem(
  entry: CompletedDownloadItem,
): EngineCompletedDownloadItem {
  switch (entry.item.case) {
    case "document":
      return {
        containerId: entry.item.value.containerId ?? null,
        documentId: entry.item.value.documentId,
        localId: entry.item.value.localId,
        objectKind: "document",
        title: entry.item.value.title ?? null,
      };
    case "container":
      return {
        documentId: entry.item.value.documentId,
        localId: entry.item.value.localId,
        objectKind: "container",
        title: entry.item.value.title ?? null,
      };
    case "attachment":
      return {
        blobId: entry.item.value.blobId ?? null,
        containerId: entry.item.value.containerId ?? null,
        documentId: entry.item.value.documentId,
        fileName: entry.item.value.fileName,
        localId: entry.item.value.localId,
        objectKind: "attachment",
        slotId: entry.item.value.slotId,
        storageKey: entry.item.value.storageKey,
        title: entry.item.value.title,
      };
    default:
      throw new Error(
        "EngineQueryService/ListDownloadHistory missing item oneof",
      );
  }
}
