import type {
  EngineLocalIntentSummary,
  EngineLocalSyncNoticeSummary,
  EnginePendingDownloadItem,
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
  classifySyncRefusalCode,
  type LocalSyncNotice,
  SYNC_REFUSAL_CODES,
  type SyncRefusalCode,
} from "../../data/sync/syncAttention";
import type {
  PendingDownloadQueueItem,
  RecoveryFolder,
} from "../../workflows/container-contents/documentQueries/types";

export function parseSyncRefusalCode(
  value: string | null | undefined,
): SyncRefusalCode | null {
  if (!value) return null;
  return SYNC_REFUSAL_CODES.find((code) => code === value) ?? null;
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
  if (notice.kind !== "container_move_reverted") {
    return null;
  }
  const refusalCode = parseSyncRefusalCode(notice.refusalCode);
  if (refusalCode === null) {
    return null;
  }
  return {
    createdAt: notice.createdAt,
    id: notice.id,
    kind: "container_move_reverted",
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

function intentOperationKind(
  intent: EngineLocalIntentSummary,
): PendingWriteQueueOperation["kind"] {
  if (intent.intentType.includes("move") || intent.lane === "container-move") {
    return "move";
  }
  if (intent.intentType.includes("create")) return "create";
  if (intent.intentType.includes("revalidat")) return "revalidation";
  return "update";
}

export function isEngineFolderMoveIntent(
  intent: EngineLocalIntentSummary,
): boolean {
  return (
    (intent.lane === "container-move" ||
      intent.intentType === "container.move") &&
    (intent.syncStatus === "pending" || intent.syncStatus === "blocked")
  );
}

/** A refusal of the entry itself is shown before one that it only waits for. */
export function leadingRefusalCode(
  ...codes: ReadonlyArray<SyncRefusalCode | null>
): SyncRefusalCode | null {
  return (
    codes.find((code) => code !== null && code !== "folder_move_refused") ??
    codes.find((code) => code !== null) ??
    null
  );
}

/**
 * The folder that has the item once its move is cancelled, or null if that is not
 * certain. The engine shows a refused document in its folder again (`shownIn`), and
 * keeps the first parent of a moved folder. Of a document that was moved twice, the
 * entry names only the folder in between.
 */
export function returnContainerIdOfMove(
  intent: EngineLocalIntentSummary,
  shownIn: string | null,
): string | null {
  if (intent.holdKind === "placement_reconciled") return shownIn;
  return intent.lane === "document.placement" ? null : intent.sourceContainerId;
}

export interface RefusedDocumentMove {
  readonly code: SyncRefusalCode;
  readonly intent: EngineLocalIntentSummary;
}

/** The document's own move that the server refused, until the user ends it. */
export function findRefusedDocumentMove(
  intents: EnginePendingWritesResult["localIntents"],
  localId: string,
): RefusedDocumentMove | null {
  const intent = intents.find(
    (intent) =>
      intent.lane === "document.placement" &&
      intent.localId === localId &&
      intent.syncStatus !== "synced" &&
      intentOperationKind(intent) === "move",
  );
  const code = parseSyncRefusalCode(intent?.failureCode);
  if (!intent || code === null) return null;
  const endsByItself =
    code !== "two_factor_required" &&
    classifySyncRefusalCode(code) === "waiting";
  if (endsByItself) return null;
  // Of the document itself that code says that it can only be read.
  const isDenied = code === "write_access_denied";
  return { code: isDenied ? "move_access_denied" : code, intent };
}

interface MutablePendingWriteEntry {
  containerId: string | null;
  createdAt: string | null;
  localId: string;
  name: string | null;
  namespace: string | null;
  objectKind: PendingWriteQueueItem["objectKind"];
  operations: PendingWriteQueueOperation[];
  primaryRefusalCode: SyncRefusalCode | null;
  remoteId: string | null;
  status: PendingWriteQueueItem["status"];
  updatedAt: string | null;
}

function ensurePendingWriteEntry(
  itemsByKey: Map<string, MutablePendingWriteEntry>,
  key: string,
  init: Omit<
    MutablePendingWriteEntry,
    "operations" | "primaryRefusalCode" | "status"
  >,
): MutablePendingWriteEntry {
  let entry = itemsByKey.get(key);
  if (!entry) {
    entry = {
      ...init,
      operations: [],
      primaryRefusalCode: null,
      status: "pending",
    };
    itemsByKey.set(key, entry);
  }
  return entry;
}

function markEntryBlocked(
  entry: MutablePendingWriteEntry,
  refusalCode: SyncRefusalCode | null,
): void {
  entry.status = "blocked";
  entry.primaryRefusalCode = leadingRefusalCode(
    entry.primaryRefusalCode,
    refusalCode,
  );
}

function addQueuedUpdateToPendingWrites(
  itemsByKey: Map<string, MutablePendingWriteEntry>,
  update: EnginePendingWritesResult["queuedUpdates"][number],
): void {
  const objectKind: PendingWriteQueueItem["objectKind"] =
    update.appKind === "container-metadata"
      ? "container"
      : update.appKind === "documents"
        ? "document"
        : "unknown";
  const entry = ensurePendingWriteEntry(
    itemsByKey,
    `${objectKind}:${update.localId}`,
    {
      containerId: update.containerId,
      createdAt: update.oldestCreatedAt,
      localId: update.localId,
      name: update.title,
      namespace: objectKind === "unknown" ? update.appKind : null,
      objectKind,
      remoteId: update.documentId,
      updatedAt: update.newestCreatedAt,
    },
  );
  const refusalCode = parseSyncRefusalCode(update.syncFailureCode);
  const category =
    refusalCode !== null ? classifySyncRefusalCode(refusalCode) : null;
  if (!entry.primaryRefusalCode && refusalCode) {
    entry.primaryRefusalCode = refusalCode;
  }
  const hasError =
    (update.syncFailureMessage !== null || refusalCode !== null) &&
    category !== "waiting";
  if (hasError && entry.status !== "blocked") {
    entry.status = "error";
  }
  const opStatus = "pending" as const;
  if (
    objectKind === "document" &&
    update.documentId === null &&
    !entry.operations.some((operation) => operation.kind === "create")
  ) {
    entry.operations.unshift({
      byteLength: 0,
      category,
      count: 1,
      createdAt: update.oldestCreatedAt,
      kind: "create",
      lastAttemptedAt: null,
      lastError: update.syncFailureMessage,
      refusalCode,
      status: opStatus,
      targetContainerId: update.containerId,
      updatedAt: update.newestCreatedAt,
    });
  }
  entry.operations.push({
    byteLength: 0,
    category,
    count: update.updateCount,
    createdAt: update.oldestCreatedAt,
    kind: "update",
    lastAttemptedAt: null,
    lastError: update.syncFailureMessage,
    refusalCode,
    status: opStatus,
    targetContainerId: update.containerId,
    updatedAt: update.newestCreatedAt,
  });
}

function addAttachmentToPendingWrites(
  itemsByKey: Map<string, MutablePendingWriteEntry>,
  att: EnginePendingWritesResult["pendingAttachments"][number],
): void {
  const entry = ensurePendingWriteEntry(itemsByKey, `document:${att.localId}`, {
    containerId: att.containerId,
    createdAt: att.createdAt,
    localId: att.localId,
    name: att.title ?? att.name,
    namespace: null,
    objectKind: "document",
    remoteId: att.documentId,
    updatedAt: att.createdAt,
  });
  const refusalCode = parseSyncRefusalCode(att.syncFailureCode);
  entry.primaryRefusalCode ??= refusalCode;
  entry.operations.push({
    byteLength: att.byteLength,
    category:
      refusalCode !== null ? classifySyncRefusalCode(refusalCode) : null,
    count: 1,
    createdAt: att.createdAt,
    kind: "attachment",
    lastAttemptedAt: null,
    lastError: null,
    refusalCode,
    status: "pending",
    targetContainerId: att.containerId,
    updatedAt: att.createdAt,
  });
}

function addLocalIntentToPendingWrites(
  itemsByKey: Map<string, MutablePendingWriteEntry>,
  intent: EngineLocalIntentSummary,
): void {
  if (intent.syncStatus === "synced") {
    return;
  }
  const objectKind: PendingWriteQueueItem["objectKind"] =
    intent.lane === "container-move" ||
    intent.lane === "container.move" ||
    intent.lane === "container.create" ||
    intent.intentType.startsWith("container")
      ? "container"
      : "document";
  const localId = intent.localId ?? intent.subjectId;
  const key = `${objectKind}:${localId}`;
  // Only text or a file that waits names the folder that a note is shown in.
  const shownIn = itemsByKey.get(key)?.containerId ?? null;
  const kind = intentOperationKind(intent);
  const entry = ensurePendingWriteEntry(itemsByKey, key, {
    containerId: intent.targetContainerId,
    createdAt: intent.createdAt,
    localId,
    name: null,
    namespace: null,
    objectKind,
    remoteId: intent.subjectId,
    updatedAt: intent.updatedAt,
  });
  const refusalCode = parseSyncRefusalCode(intent.failureCode);
  // That code names another entry's refusal, and this one only waits for it.
  const isBlocked =
    intent.syncStatus === "blocked" ||
    (intent.failureCode !== null && refusalCode !== "folder_move_refused");
  if (isBlocked) markEntryBlocked(entry, refusalCode);
  else entry.primaryRefusalCode ??= refusalCode;
  entry.operations.push({
    byteLength: 0,
    category: null,
    count: 1,
    createdAt: intent.createdAt,
    kind,
    lastAttemptedAt: null,
    lastError: intent.lastError,
    refusalCode,
    ...(kind === "move"
      ? { returnContainerId: returnContainerIdOfMove(intent, shownIn) }
      : {}),
    status: isBlocked ? "blocked" : "pending",
    targetContainerId: intent.targetContainerId,
    updatedAt: intent.updatedAt,
  });
}

export function mapEnginePendingWrites(
  result: EnginePendingWritesResult,
): PendingWriteQueueItem[] {
  const itemsByKey = new Map<string, MutablePendingWriteEntry>();
  for (const update of result.queuedUpdates) {
    addQueuedUpdateToPendingWrites(itemsByKey, update);
  }
  for (const att of result.pendingAttachments) {
    addAttachmentToPendingWrites(itemsByKey, att);
  }
  for (const intent of result.localIntents) {
    addLocalIntentToPendingWrites(itemsByKey, intent);
  }
  return Array.from(itemsByKey.values()).map((entry) => ({
    ...entry,
    category: entry.primaryRefusalCode
      ? classifySyncRefusalCode(entry.primaryRefusalCode)
      : null,
    organizationId: null,
  }));
}
