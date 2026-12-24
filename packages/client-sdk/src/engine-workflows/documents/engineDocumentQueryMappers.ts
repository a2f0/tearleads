import type {
  EngineLocalIntentSummary,
  EngineLocalSyncNoticeSummary,
  EnginePendingDownloadItem,
  EnginePendingHeldPlace,
  EnginePendingWritesResult,
  EngineRecoveryFolderSummary,
  EngineWasmDocumentSummary,
} from "@tearleads/core/engine-wasm";
import type { ContainerAccessLevel } from "@tearleads/crypto";
import type {
  PendingHeldPlace,
  PendingWriteQueueItem,
  PendingWriteQueueOperation,
} from "../../client";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import {
  classifySyncRefusalCode,
  isLocalSyncNoticeKind,
  type LocalSyncNotice,
  SYNC_REFUSAL_CODES,
  type SyncRefusalCode,
} from "../../data/sync/syncAttention";
import type {
  PendingDownloadQueueItem,
  RecoveryFolder,
} from "../../workflows/container-contents/documentQueries/types";
import { lastTryFields } from "./engineLastTry";

export function parseSyncRefusalCode(
  value: string | null | undefined,
): SyncRefusalCode | null {
  return value ? (SYNC_REFUSAL_CODES.find((c) => c === value) ?? null) : null;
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

function intentOperationKind(
  intent: EngineLocalIntentSummary,
): PendingWriteQueueOperation["kind"] {
  if (intent.intentType.includes("move")) return "move";
  if (intent.intentType.includes("create")) return "create";
  if (intent.intentType.includes("revalidat")) return "revalidation";
  return "update";
}

/** A folder move that still waits or was refused, for whatever reason. */
export function isEngineFolderMoveIntent(
  intent: EngineLocalIntentSummary,
): boolean {
  return intent.lane === "container.move" && intent.syncStatus !== "synced";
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
  heldPlace?: PendingHeldPlace | undefined;
  localId: string;
  name: string | null;
  namespace: string | null;
  objectKind: PendingWriteQueueItem["objectKind"];
  operations: PendingWriteQueueOperation[];
  organizationId: string | null;
  primaryRefusalCode: SyncRefusalCode | null;
  remoteId: string | null;
  status: PendingWriteQueueItem["status"];
  updatedAt: string | null;
}

export function mapEngineHeldPlace(
  held: EnginePendingHeldPlace,
): PendingHeldPlace {
  return {
    containerIds: held.containerIds,
    containerNames: held.containerNames,
    heldPath: held.heldPath,
  };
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
  entry.organizationId ??= init.organizationId;
  entry.updatedAt ??= init.updatedAt;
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

function applyQueuedUpdateFailure(
  entry: MutablePendingWriteEntry,
  update: EnginePendingWritesResult["queuedUpdates"][number],
  refusalCode: SyncRefusalCode | null,
  category: PendingWriteQueueItem["category"],
): "blocked" | "pending" {
  if (refusalCode === "folder_place_changed") {
    markEntryBlocked(entry, refusalCode);
    return "blocked";
  }
  if (!entry.primaryRefusalCode && refusalCode) {
    entry.primaryRefusalCode = refusalCode;
  }
  const hasError =
    (update.syncFailureMessage !== null || refusalCode !== null) &&
    category !== "waiting";
  if (hasError && entry.status !== "blocked") {
    entry.status = "error";
  }
  return "pending";
}

function objectKindFromAppKind(
  appKind: string,
): PendingWriteQueueItem["objectKind"] {
  if (appKind === "container-metadata") return "container";
  return appKind === "documents" ? "document" : "unknown";
}

function addQueuedUpdateToPendingWrites(
  itemsByKey: Map<string, MutablePendingWriteEntry>,
  update: EnginePendingWritesResult["queuedUpdates"][number],
): void {
  const objectKind = objectKindFromAppKind(update.appKind);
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
      organizationId: update.organizationId,
      remoteId: update.documentId,
      updatedAt: update.newestCreatedAt,
    },
  );
  const refusalCode = parseSyncRefusalCode(update.syncFailureCode);
  const category =
    refusalCode !== null ? classifySyncRefusalCode(refusalCode) : null;
  const opStatus = applyQueuedUpdateFailure(
    entry,
    update,
    refusalCode,
    category,
  );
  const operation = {
    byteLength: 0,
    category,
    createdAt: update.oldestCreatedAt,
    ...lastTryFields(update.syncFailureAttemptedAt, update.lastTry),
    lastError: update.syncFailureMessage,
    refusalCode,
    status: opStatus,
    targetContainerId: update.containerId,
    updatedAt: update.newestCreatedAt,
  };
  if (
    objectKind === "document" &&
    update.documentId === null &&
    !entry.operations.some(({ kind }) => kind === "create")
  ) {
    entry.operations.unshift({ ...operation, count: 1, kind: "create" });
  }
  entry.operations.push({
    ...operation,
    count: update.updateCount,
    kind: "update",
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
    organizationId: att.organizationId,
    remoteId: att.documentId,
    updatedAt: null,
  });
  const refusalCode = parseSyncRefusalCode(att.syncFailureCode);
  const isHeldByPlace = refusalCode === "folder_place_changed";
  if (isHeldByPlace) {
    markEntryBlocked(entry, refusalCode);
  } else {
    entry.primaryRefusalCode ??= refusalCode;
  }
  // For a file, the device stores no later change or error.
  entry.operations.push({
    byteLength: att.byteLength,
    category:
      refusalCode !== null ? classifySyncRefusalCode(refusalCode) : null,
    count: 1,
    createdAt: att.createdAt,
    kind: "attachment",
    ...lastTryFields(null, att.lastTry),
    lastError: null,
    refusalCode,
    status: isHeldByPlace ? "blocked" : "pending",
    targetContainerId: att.containerId,
    updatedAt: null,
  });
}

function addLocalIntentToPendingWrites(
  itemsByKey: Map<string, MutablePendingWriteEntry>,
  intent: EnginePendingWritesResult["localIntents"][number],
): void {
  if (intent.syncStatus === "synced") {
    return;
  }
  const objectKind: PendingWriteQueueItem["objectKind"] =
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
    organizationId: intent.organizationId,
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
    ...lastTryFields(intent.lastAttemptedAt, intent.lastTry),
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

function addHeldPlaceToPendingWrites(
  itemsByKey: Map<string, MutablePendingWriteEntry>,
  held: EnginePendingHeldPlace,
): void {
  const objectKind = objectKindFromAppKind(held.appKind);
  const key = `${objectKind}:${held.localId}`;
  const existing = itemsByKey.get(key);
  const entry =
    existing ??
    ensurePendingWriteEntry(itemsByKey, key, {
      containerId: held.containerIds.at(-1) ?? null,
      createdAt: null,
      localId: held.localId,
      name: null,
      namespace: objectKind === "unknown" ? held.appKind : null,
      objectKind,
      // A held place has no organization of its own.
      organizationId: null,
      remoteId: null,
      updatedAt: null,
    });
  entry.heldPlace = mapEngineHeldPlace(held);
  markEntryBlocked(entry, "folder_place_changed");
  if (!existing) {
    entry.operations.push({
      byteLength: 0,
      category: classifySyncRefusalCode("folder_place_changed"),
      count: 1,
      createdAt: null,
      kind: "create",
      lastAttemptedAt: null,
      lastError: null,
      refusalCode: "folder_place_changed",
      status: "blocked",
      targetContainerId: entry.containerId,
      updatedAt: null,
    });
  }
}

export function mapEnginePendingWrites(
  result: EnginePendingWritesResult,
): PendingWriteQueueItem[] {
  const items = new Map<string, MutablePendingWriteEntry>();
  for (const u of result.queuedUpdates)
    addQueuedUpdateToPendingWrites(items, u);
  for (const a of result.pendingAttachments)
    addAttachmentToPendingWrites(items, a);
  for (const i of result.localIntents) addLocalIntentToPendingWrites(items, i);
  for (const h of result.heldPlaces ?? [])
    addHeldPlaceToPendingWrites(items, h);
  return Array.from(items.values()).map((entry) => ({
    ...entry,
    category: entry.primaryRefusalCode
      ? classifySyncRefusalCode(entry.primaryRefusalCode)
      : null,
  }));
}
