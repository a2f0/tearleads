import type { EngineContactSummary } from "./engineCommandTypes";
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
} from "./enginePendingWritesTypes";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { mapDocumentAvatarSummary } from "./engineProtoDocumentShared";
import type {
  EngineContactIdentityCandidate,
  EngineListContactIdentityCandidatesOptions,
} from "./engineQueryTypes";
import type {
  EngineCompletedDownloadItem,
  EnginePendingDownloadItem,
} from "./engineWorkflowTypes";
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
} from "./generated/tearleads/engine/v1/queries_pb";
import {
  DocumentSyncStatus,
  type PendingHeldPlace,
  type PendingLeaver,
  type PendingWriteItem,
  PendingWriteObjectKind,
  type PendingWriteOperation,
  PendingWriteOperationKind,
  PendingWriteStatus,
} from "./generated/tearleads/engine/v1/queries_types_pb";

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

function decodePendingWriteObjectKind(
  raw: PendingWriteObjectKind,
): EnginePendingWriteObjectKind {
  switch (raw) {
    case PendingWriteObjectKind.CONTAINER:
      return "container";
    case PendingWriteObjectKind.DOCUMENT:
      return "document";
    case PendingWriteObjectKind.UNKNOWN:
      return "unknown";
    default:
      throw new Error(`Invalid pending write objectKind: ${String(raw)}`);
  }
}

function decodePendingWriteOperationKind(
  raw: PendingWriteOperationKind,
): EnginePendingWriteOperationKind {
  switch (raw) {
    case PendingWriteOperationKind.ATTACHMENT:
      return "attachment";
    case PendingWriteOperationKind.CREATE:
      return "create";
    case PendingWriteOperationKind.DEFERRED_UPDATE:
      return "deferred-update";
    case PendingWriteOperationKind.MOVE:
      return "move";
    case PendingWriteOperationKind.REVALIDATION:
      return "revalidation";
    case PendingWriteOperationKind.UPDATE:
      return "update";
    default:
      throw new Error(`Invalid pending write operationKind: ${String(raw)}`);
  }
}

function decodePendingWriteOperationStatus(
  raw: PendingWriteStatus,
): EnginePendingWriteOperationStatus {
  if (raw === PendingWriteStatus.PENDING) return "pending";
  if (raw === PendingWriteStatus.BLOCKED) return "blocked";
  throw new Error(`Invalid pending write operation status: ${String(raw)}`);
}

function decodePendingWriteItemStatus(
  raw: PendingWriteStatus,
): EnginePendingWriteItemStatus {
  if (raw === PendingWriteStatus.PENDING) return "pending";
  if (raw === PendingWriteStatus.BLOCKED) return "blocked";
  if (raw === PendingWriteStatus.ERROR) return "error";
  throw new Error(`Invalid pending write item status: ${String(raw)}`);
}

function decodeDocumentSyncStatus(
  raw: DocumentSyncStatus,
): EngineDocumentSyncStatus {
  switch (raw) {
    case DocumentSyncStatus.SYNCED:
      return "synced";
    case DocumentSyncStatus.LOCAL_ONLY:
      return "local-only";
    case DocumentSyncStatus.PENDING:
      return "pending";
    case DocumentSyncStatus.BLOCKED:
      return "blocked";
    case DocumentSyncStatus.ERROR:
      return "error";
    default:
      throw new Error(`Invalid document sync status: ${String(raw)}`);
  }
}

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
    ...(op.lastTryError !== undefined
      ? { lastTryError: op.lastTryError }
      : { lastTryError: null }),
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
  return {
    ...(options?.alias !== undefined ? { alias: options.alias } : {}),
    ...(options?.documentId !== undefined
      ? { documentId: options.documentId }
      : {}),
    ...(options?.limit !== undefined
      ? { limit: toOptionalUint32(options.limit, "limit") }
      : {}),
    ...(localIds !== undefined ? { localIds } : {}),
    ...(options?.userId !== undefined ? { userId: options.userId } : {}),
  };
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

function decodePendingObjectKind(
  raw: PendingDownloadObjectKind,
): "document" | "container" {
  if (raw === PendingDownloadObjectKind.DOCUMENT) return "document";
  if (raw === PendingDownloadObjectKind.CONTAINER) return "container";
  throw new Error(`Invalid pending download objectKind: ${String(raw)}`);
}

function decodePendingReason(
  raw: PendingDownloadReason,
): "initial" | "continuation" {
  if (raw === PendingDownloadReason.INITIAL) return "initial";
  if (raw === PendingDownloadReason.CONTINUATION) return "continuation";
  throw new Error(`Invalid pending download reason: ${String(raw)}`);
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
