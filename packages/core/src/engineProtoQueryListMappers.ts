import type { EngineContactSummary } from "./engineCommandTypes";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { mapDocumentAvatarSummary } from "./engineProtoDocumentShared";
import { mapLocalIntent } from "./engineProtoOrgMappers";
import type {
  EngineContactIdentityCandidate,
  EngineFailedTry,
  EngineListContactIdentityCandidatesOptions,
  EngineListPendingWritesInput,
  EnginePendingLeaver,
  EnginePendingWritesResult,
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
  type PendingContentDownloadItem,
  type PendingDownloadItem,
  PendingDownloadObjectKind,
  PendingDownloadReason,
} from "./generated/tearleads/engine/v1/queries_pb";
import type {
  FailedTry,
  PendingLeaver,
} from "./generated/tearleads/engine/v1/queries_types_pb";

function mapFailedTry(failed: FailedTry | undefined): EngineFailedTry | null {
  return failed ? { error: failed.error, failedAt: failed.failedAt } : null;
}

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
    heldPlaces: res.heldPlaces.map((h) => ({
      appKind: h.appKind,
      containerIds: [...h.containerIds],
      containerNames: [...h.containerNames],
      heldPath: h.heldPath,
      localId: h.localId,
    })),
    leaversError: res.leaversError ?? null,
    localIntents: res.localIntents.map((intent) => ({
      ...mapLocalIntent(intent),
      lastTry: mapFailedTry(res.intentLastTries[intent.id]),
      leaver: mapPendingLeaver(res.intentLeavers[intent.id]),
      organizationId: res.intentOrganizationIds[intent.id] ?? null,
    })),
    orphanedDocumentCount: Number(res.orphanedDocumentCount),
    orphanedDocumentIds: [...res.orphanedDocumentIds],
    pendingAttachments: res.pendingAttachments.map((a) => ({
      byteLength: Number(a.byteLength),
      containerId: a.containerId ?? null,
      createdAt: a.createdAt,
      documentId: a.documentId ?? null,
      lastTry: mapFailedTry(a.lastTry),
      localId: a.localId,
      mimeType: a.mimeType ?? null,
      name: a.name,
      organizationId: a.organizationId ?? null,
      requeued: a.requeued,
      slotId: a.slotId,
      syncFailureCode: a.syncFailureCode ?? null,
      title: a.title ?? null,
    })),
    queuedUpdates: res.queuedUpdates.map((u) => ({
      appKind: u.appKind,
      containerId: u.containerId ?? null,
      documentId: u.documentId ?? null,
      documentKind: u.documentKind ?? null,
      lastTry: mapFailedTry(u.lastTry),
      localId: u.localId,
      newestCreatedAt: u.newestCreatedAt ?? null,
      oldestCreatedAt: u.oldestCreatedAt ?? null,
      organizationId: u.organizationId ?? null,
      syncFailureAttemptedAt: u.syncFailureAttemptedAt ?? null,
      syncFailureCode: u.syncFailureCode ?? null,
      syncFailureMessage: u.syncFailureMessage ?? null,
      title: u.title ?? null,
      updateCount: Number(u.updateCount),
    })),
    retainedRecoveryFolderCount: Number(res.retainedRecoveryFolderCount),
    retainedRecoveryFolderIds: [...res.retainedRecoveryFolderIds],
    totalCount: Number(res.totalCount),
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
