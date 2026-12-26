import type {
  EngineLocalIntentSummary,
  EngineLocalSyncNoticeSummary,
  EnginePendingDownloadItem,
  EnginePendingWriteItem,
  EnginePendingWriteOperation,
  EnginePendingWritesResult,
  EngineRecoveryFolderSummary,
  EngineWasmDocumentSummary,
} from "@tearleads/core/engine-wasm";
import type { ContainerAccessLevel } from "@tearleads/crypto";
import type {
  PendingWriteQueueItem,
  PendingWriteQueueOperation,
} from "../../client";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import {
  isLocalSyncNoticeKind,
  type LocalSyncNotice,
  SYNC_ATTENTION_CATEGORIES,
  SYNC_REFUSAL_CODES,
  type SyncAttentionCategory,
  type SyncRefusalCode,
} from "../../data/sync/syncAttention";
import type {
  PendingDownloadQueueItem,
  RecoveryFolder,
} from "../../workflows/container-contents/documentQueries/types";

export function parseSyncRefusalCode(
  value: string | null | undefined,
): SyncRefusalCode | null {
  return value ? (SYNC_REFUSAL_CODES.find((c) => c === value) ?? null) : null;
}

export function parseSyncAttentionCategory(
  value: string | null | undefined,
): SyncAttentionCategory | null {
  return value
    ? (SYNC_ATTENTION_CATEGORIES.find((c) => c === value) ?? null)
    : null;
}

export function parseEngineAccessLevel(
  value: string | null | undefined,
): ContainerAccessLevel | undefined {
  return value === "read" || value === "write" || value === "admin"
    ? value
    : undefined;
}

export function mapEngineDocumentSummary(
  summary: EngineWasmDocumentSummary,
): DocumentSummary {
  const effectiveAccessLevel = parseEngineAccessLevel(
    summary.effectiveAccessLevel,
  );
  return {
    ...(summary.accessStateHash !== undefined
      ? { accessStateHash: summary.accessStateHash }
      : {}),
    ...(summary.avatar
      ? {
          avatar: {
            byteLength: summary.avatar.byteLength,
            mimeType: summary.avatar.mimeType,
            storageKey: summary.avatar.storageKey,
          },
        }
      : {}),
    containerId: summary.containerId ?? null,
    ...(summary.createdAt !== undefined
      ? { createdAt: summary.createdAt }
      : {}),
    documentId: summary.documentId,
    documentKind: summary.documentKind,
    ...(effectiveAccessLevel ? { effectiveAccessLevel } : {}),
    ...(summary.icon !== undefined ? { icon: summary.icon } : {}),
    id: summary.localId,
    title: summary.title,
    updatedAt: summary.updatedAt,
  };
}

export function mapEngineLocalSyncNotice(
  notice: EngineLocalSyncNoticeSummary,
): LocalSyncNotice | null {
  const { kind } = notice;
  if (!isLocalSyncNoticeKind(kind)) {
    return null;
  }
  const refusalCode = parseSyncRefusalCode(notice.refusalCode);
  if (refusalCode === null) {
    return null;
  }
  return {
    createdAt: notice.createdAt,
    id: notice.id,
    kind,
    message: notice.message,
    objectId: notice.objectId,
    organizationId: notice.organizationId,
    refusalCode,
  };
}

export function mapEngineRecoveryFolder(
  folder: EngineRecoveryFolderSummary,
): RecoveryFolder {
  return {
    containerId: folder.containerId,
    hasStructuralIntent: folder.hasStructuralIntent,
    icon: folder.icon,
    name: folder.name ?? "",
    organizationId: folder.organizationId,
    pendingUpdateCount: folder.pendingUpdateCount,
    revision: folder.revision,
  };
}

export function mapEnginePendingDownload(
  item: EnginePendingDownloadItem,
): PendingDownloadQueueItem {
  if (item.kind === "attachment") {
    return {
      documentId: item.documentId,
      fileName: item.fileName,
      lastError: item.lastError,
      localId: item.localId,
      objectKind: "attachment",
      reason: "initial",
      slotId: item.slotId,
      title: item.title ?? "",
    };
  }
  return {
    documentId: item.documentId,
    lastError: item.lastError,
    localId: item.localId,
    objectKind: item.objectKind,
    reason: item.reason,
    title: item.title,
  };
}

/** A folder move that still waits or was refused, for whatever reason. */
export function isEngineFolderMoveIntent(
  intent: EngineLocalIntentSummary,
): boolean {
  return intent.lane === "container.move" && intent.syncStatus !== "synced";
}

function mapPendingWriteOperation(
  op: EnginePendingWriteOperation,
): PendingWriteQueueOperation {
  return {
    byteLength: op.byteLength,
    category: parseSyncAttentionCategory(op.category),
    count: op.count,
    createdAt: op.createdAt,
    kind: op.kind,
    lastAttemptedAt: op.lastAttemptedAt,
    lastError: op.lastError,
    ...(op.lastTryError !== undefined ? { lastTryError: op.lastTryError } : {}),
    ...(op.leaver !== undefined ? { leaver: op.leaver } : {}),
    refusalCode: parseSyncRefusalCode(op.refusalCode),
    ...(op.returnContainerId !== undefined
      ? { returnContainerId: op.returnContainerId }
      : {}),
    status: op.status,
    targetContainerId: op.targetContainerId,
    updatedAt: op.updatedAt,
  };
}

function mapPendingWriteItem(
  item: EnginePendingWriteItem,
): PendingWriteQueueItem {
  return {
    category: parseSyncAttentionCategory(item.category),
    containerId: item.containerId,
    createdAt: item.createdAt,
    ...(item.heldPlace !== undefined ? { heldPlace: item.heldPlace } : {}),
    localId: item.localId,
    name: item.name,
    namespace: item.namespace,
    objectKind: item.objectKind,
    operations: item.operations.map(mapPendingWriteOperation),
    organizationId: item.organizationId,
    primaryRefusalCode: parseSyncRefusalCode(item.primaryRefusalCode),
    remoteId: item.remoteId,
    status: item.status,
    updatedAt: item.updatedAt,
  };
}

export function mapEnginePendingWrites(
  result: EnginePendingWritesResult,
): PendingWriteQueueItem[] {
  return result.items.map(mapPendingWriteItem);
}
