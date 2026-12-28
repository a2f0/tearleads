import type {
  EngineCheckedDocumentFile,
  EngineDeleteDocumentResult,
  EngineDocumentHistoryItem,
  EngineLocalCopyCondition,
} from "./engineCommandTypes";
import type {
  EngineCopyDocumentInput,
  EngineCopyDocumentResult,
  EnginePurgeDocumentOptions,
  EnginePurgeDocumentResult,
  EngineRelinkDocumentInput,
  EngineRelinkDocumentResult,
  EngineRestoreDocumentContentInput,
  EngineRestoreDocumentContentResult,
} from "./engineMutationTypes";
import { toOptionalBigInt, toOptionalUint32 } from "./engineProtoBackupMethods";
import {
  encodeAttributionIntervals,
  encodeNullableStringMap,
  encodeWellFormedStringMap,
  mapBlameReport,
  mapDocumentRowData,
  toRequiredBigInt,
} from "./engineProtoDocumentShared";
import { mapProtoSyncStatus } from "./engineProtoSyncTypes";
import type { EngineIndexBackfillBatchResult } from "./engineSessionTypes";
import type {
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
} from "./engineWasmTypes";
import type {
  EngineInspectDocumentBlameInput,
  EngineInspectDocumentBlameResult,
} from "./engineWorkflowTypes";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import {
  type CheckedDocumentFile,
  type CopyDocumentResponse,
  type DeleteDocumentResponse,
  DocumentFileState,
  type DocumentHistoryItem,
  type DocumentRawFieldValue,
  type InspectDocumentBlameResponse,
  LocalCopyCondition,
  type PurgeDocumentResponse,
  type ReadDocumentResponse,
  type RelinkDocumentResponse,
  type RestoreDocumentContentResponse,
  type RunIndexBackfillBatchResponse,
  type SaveDocumentResponse,
} from "./generated/tearleads/engine/v1/documents_pb";
import { assertWellFormedString, TearleadsCoreError } from "./rpc";

export function buildSaveDocumentRequest(
  params: EngineWasmSaveDocumentInput,
  runtimePeerSeed: string,
) {
  return {
    attachments: (params.attachments ?? []).map((att) => ({
      ...(att.blobId !== undefined ? { blobId: att.blobId } : {}),
      byteLength: toRequiredBigInt(att.byteLength, "byteLength", true),
      contentSha256: att.contentSha256,
      ...(att.mimeType !== undefined ? { mimeType: att.mimeType } : {}),
      name: att.name,
      slotId: att.slotId,
      ...(att.storageKey !== undefined ? { storageKey: att.storageKey } : {}),
    })),
    ...(params.containerId !== undefined
      ? { containerId: params.containerId }
      : {}),
    ...(params.documentId !== undefined
      ? { documentId: params.documentId }
      : {}),
    ...(params.documentKind !== undefined
      ? { documentKind: params.documentKind }
      : {}),
    ...(params.effectiveAccessLevel !== undefined
      ? { effectiveAccessLevel: params.effectiveAccessLevel }
      : {}),
    fields: params.fields
      ? encodeNullableStringMap(params.fields, "fields")
      : {},
    ...(params.icon !== undefined ? { icon: params.icon } : {}),
    localId: params.localId,
    ...(params.organizationId !== undefined
      ? { organizationId: params.organizationId }
      : {}),
    rows: (params.rows ?? []).map((row) => ({
      fields: encodeWellFormedStringMap(row.fields, "rows.fields"),
      id: row.id,
    })),
    runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
    ...(params.text !== undefined ? { text: params.text } : {}),
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
  };
}

export function mapSaveDocumentResponse(
  res: SaveDocumentResponse,
): EngineWasmSaveDocumentResult {
  return {
    calendarChanged: res.calendarChanged,
    calendarItemCount: Number(res.calendarItemCount),
    contactChanged: res.contactChanged,
    contactProjected: res.contactProjected,
    documentKind: res.documentKind,
    localId: res.localId,
    queuedUpdateId: res.queuedUpdateId,
    searchIndexed: res.searchIndexed,
    snapshotEndVersion: res.snapshotEndVersion,
    title: res.title,
  };
}

export function mapCheckedDocumentFile(
  file: CheckedDocumentFile,
): EngineCheckedDocumentFile {
  const { slotId, storageKey } = file;
  switch (file.state) {
    case DocumentFileState.HELD:
      if (storageKey) return { slotId, state: "held", storageKey };
      break;
    case DocumentFileState.LOST:
      return { slotId, state: "lost" };
    case DocumentFileState.NOT_YET_HERE:
      return { slotId, state: "not-yet-here" };
    case DocumentFileState.UNREADABLE:
      return { slotId, state: "unreadable" };
  }
  throw new TearleadsCoreError(
    ErrorCode.INTERNAL,
    `unknown state of a document file: ${file.state}`,
  );
}

export function buildCopyDocumentRequest(
  params: EngineCopyDocumentInput,
  runtimePeerSeed: string,
) {
  return {
    containerId: params.containerId,
    runtimePeerSeed,
    sourceLocalId: params.sourceLocalId,
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
  };
}

export function mapCopyDocumentResponse(
  res: CopyDocumentResponse,
): EngineCopyDocumentResult {
  if (!res.saved) {
    throw new TearleadsCoreError(
      ErrorCode.INTERNAL,
      "CopyDocumentResponse.saved missing",
    );
  }
  return {
    saved: mapSaveDocumentResponse(res.saved),
    skippedAttachmentNames: [...res.skippedAttachmentNames],
  };
}

function mapRawFieldValue(raw: DocumentRawFieldValue): unknown {
  switch (raw.value.case) {
    case "isNull":
    case undefined:
      return null;
    case "stringValue":
    case "boolValue":
    case "floatValue":
      return raw.value.value;
    case "intValue":
      return Number(raw.value.value);
  }
}

export function mapReadDocumentResponse(
  res: ReadDocumentResponse,
): EngineWasmReadDocumentResult {
  const fields: Record<string, unknown> = Object.fromEntries(
    Object.entries(res.fields).map(([k, v]) => [k, mapRawFieldValue(v)]),
  );
  return {
    attachments: res.attachments.map((a) => ({
      byteLength: Number(a.byteLength),
      contentSha256: a.contentSha256,
      mimeType: a.mimeType ?? null,
      name: a.name,
      slotId: a.slotId,
    })),
    documentKind: res.documentKind,
    fields,
    localId: res.localId,
    rows: res.rows.map(mapDocumentRowData),
    text: res.text,
    versionVector: res.versionVector,
  };
}

export function toProtoLocalCopyCondition(
  condition: EngineLocalCopyCondition | undefined,
): LocalCopyCondition {
  switch (condition) {
    case undefined:
      return LocalCopyCondition.UNSPECIFIED;
    case "never-sent":
      return LocalCopyCondition.NEVER_SENT;
    case "without-folder":
      return LocalCopyCondition.WITHOUT_FOLDER;
  }
}

export function mapDeleteDocumentResponse(
  res: DeleteDocumentResponse,
): EngineDeleteDocumentResult {
  return {
    deleted: res.deleted,
    failedBlobKeys: [...res.failedBlobKeys],
    localId: res.localId,
    purgedBlobCount: Number(res.purgedBlobCount),
  };
}

export function buildListDocumentHistoryRequest(
  localId: string,
  options?: { readonly includePayloads?: boolean; readonly limit?: number },
) {
  return {
    includePayloads: options?.includePayloads === true,
    ...(options?.limit !== undefined
      ? { limit: toOptionalUint32(options.limit, "limit") }
      : {}),
    localId,
  };
}

export function mapDocumentHistoryItem(
  item: DocumentHistoryItem,
): EngineDocumentHistoryItem {
  return {
    createdAt: item.createdAt,
    id: item.id,
    origin: item.origin ?? null,
    rekeyCount: item.rekeyCount,
    status: item.status,
    ...(item.updateData !== undefined ? { updateData: item.updateData } : {}),
    updateId: item.updateId ?? null,
  };
}

export function buildPurgeDocumentRequest(
  localId: string,
  documentId?: string,
  options?: EnginePurgeDocumentOptions,
) {
  return {
    ...(documentId !== undefined ? { documentId } : {}),
    ...(options?.expectedContainerId !== undefined
      ? { expectedContainerId: options.expectedContainerId }
      : {}),
    ...(options?.expectedTrashId !== undefined
      ? { expectedTrashId: options.expectedTrashId }
      : {}),
    localId,
  };
}

export function mapPurgeDocumentResponse(
  res: PurgeDocumentResponse,
): EnginePurgeDocumentResult {
  if (res.outcome.case === "local") {
    return {
      deleted: res.outcome.value.deleted,
      documentId: res.outcome.value.documentId,
      mode: "local",
      purgedAt: res.outcome.value.purgedAt,
      reclaimedBlobStorageKeys: [...res.outcome.value.reclaimedBlobStorageKeys],
    };
  }
  if (res.outcome.case === "remoteSyncStatus") {
    return {
      mode: "remote",
      syncStatus: mapProtoSyncStatus(res.outcome.value),
    };
  }
  throw new Error("Missing outcome in purgeDocument response");
}

export function buildRelinkDocumentRequest(params: EngineRelinkDocumentInput) {
  return {
    addContainerIds: params.addContainerIds ? [...params.addContainerIds] : [],
    ...(params.documentId !== undefined
      ? { documentId: params.documentId }
      : {}),
    ...(params.localId !== undefined ? { localId: params.localId } : {}),
    removeContainerIds: params.removeContainerIds
      ? [...params.removeContainerIds]
      : [],
    replaceLinkedContainers: params.replaceLinkedContainers === true,
    ...(params.sourceContainerId !== undefined
      ? { sourceContainerId: params.sourceContainerId }
      : {}),
    ...(params.targetContainerId !== undefined
      ? { targetContainerId: params.targetContainerId }
      : {}),
  };
}

export function mapRelinkDocumentResponse(
  res: RelinkDocumentResponse,
): EngineRelinkDocumentResult {
  return {
    changed: res.changed,
    documentId: res.documentId ?? null,
    intentEnqueued: res.intentEnqueued,
    linkedContainerIds: [...res.linkedContainerIds],
    localId: res.localId,
    primaryContainerId: res.primaryContainerId,
  };
}

function encodeRestoreAttachments(
  attachments: NonNullable<
    NonNullable<EngineRestoreDocumentContentInput["content"]>["attachments"]
  >,
) {
  return {
    attachments: attachments.map((att) => {
      assertWellFormedString("content.attachments.slotId", att.slotId);
      assertWellFormedString("content.attachments.name", att.name);
      assertWellFormedString(
        "content.attachments.contentSha256",
        att.contentSha256,
      );
      if (att.mimeType !== undefined && att.mimeType !== null) {
        assertWellFormedString("content.attachments.mimeType", att.mimeType);
      }
      return {
        byteLength: toRequiredBigInt(att.byteLength, "byteLength", true),
        contentSha256: att.contentSha256,
        ...(att.mimeType !== undefined && att.mimeType !== null
          ? { mimeType: att.mimeType }
          : {}),
        name: att.name,
        slotId: att.slotId,
      };
    }),
  };
}

function encodeRestoreContentPayload(
  content: NonNullable<EngineRestoreDocumentContentInput["content"]>,
) {
  assertWellFormedString("content.text", content.text);
  const hasIcon = "icon" in content && content.icon !== undefined;
  if (hasIcon && content.icon !== null) {
    assertWellFormedString("content.icon", content.icon);
  }
  return {
    ...(content.attachments !== undefined
      ? { attachmentsList: encodeRestoreAttachments(content.attachments) }
      : {}),
    ...(hasIcon
      ? { iconUpdate: content.icon === null ? {} : { icon: content.icon } }
      : {}),
    rows: (content.rows ?? []).map((row) => {
      assertWellFormedString("content.rows.id", row.id);
      return {
        fields: encodeWellFormedStringMap(row.fields, "content.rows.fields"),
        id: row.id,
      };
    }),
    structuredFields: content.structuredFields
      ? encodeWellFormedStringMap(
          content.structuredFields,
          "content.structuredFields",
        )
      : {},
    text: content.text,
  };
}

export function buildRestoreDocumentContentRequest(
  params: EngineRestoreDocumentContentInput,
  runtimePeerSeed: string,
) {
  const hasStop = params.stopIndex !== undefined;
  const hasContent = params.content !== undefined;
  if (hasStop && hasContent) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      "restoreDocumentContent requires exactly one of 'stopIndex' or 'content'",
    );
  }
  const source = hasStop
    ? {
        case: "stopIndex" as const,
        value: toRequiredBigInt(params.stopIndex ?? 0, "stopIndex", false),
      }
    : params.content !== undefined
      ? {
          case: "content" as const,
          value: encodeRestoreContentPayload(params.content),
        }
      : { case: undefined };
  return {
    ...(params.authorUserId !== undefined
      ? { authorUserId: params.authorUserId }
      : {}),
    localId: params.localId,
    runtimePeerSeed,
    source,
    ...(params.userId !== undefined ? { userId: params.userId } : {}),
  };
}

export function mapRestoreDocumentContentResponse(
  res: RestoreDocumentContentResponse,
): EngineRestoreDocumentContentResult {
  return {
    calendarChanged: res.calendarChanged,
    changed: res.changed,
    contactChanged: res.contactChanged,
    documentId: res.documentId ?? null,
    localId: res.localId,
    queuedUpdateId: res.queuedUpdateId ?? null,
    versionVector: res.versionVector,
  };
}

export function buildRunIndexBackfillBatchRequest(options?: {
  readonly batchLimit?: number;
  readonly readOnly?: boolean;
  readonly afterDocumentLocalId?: string;
}) {
  return {
    ...(options?.afterDocumentLocalId !== undefined
      ? { afterDocumentLocalId: options.afterDocumentLocalId }
      : {}),
    ...(options?.batchLimit !== undefined
      ? { batchLimit: toOptionalUint32(options.batchLimit, "batchLimit") }
      : {}),
    readOnly: options?.readOnly === true,
  };
}

export function mapRunIndexBackfillBatchResponse(
  res: RunIndexBackfillBatchResponse,
): EngineIndexBackfillBatchResult {
  return {
    done: res.done,
    failedDocuments: Number(res.failedDocuments),
    nextDocumentCursor: res.nextDocumentCursor ?? null,
    processedContainers: Number(res.processedContainers),
    processedDocuments: Number(res.processedDocuments),
    prunedContainerOrphans: Number(res.prunedContainerOrphans),
    prunedDocumentOrphans: Number(res.prunedDocumentOrphans),
    remainingContainers: Number(res.remainingContainers),
    remainingDocuments: Number(res.remainingDocuments),
  };
}

export function buildInspectDocumentBlameRequest(
  params: EngineInspectDocumentBlameInput,
) {
  return {
    ...(params.appKind !== undefined ? { appKind: params.appKind } : {}),
    attributionSegments: encodeAttributionIntervals(params.attributionSegments),
    localId: params.localId,
    ...(params.maxCharacters !== undefined
      ? {
          maxCharacters: toOptionalUint32(
            params.maxCharacters,
            "maxCharacters",
          ),
        }
      : {}),
    ...(params.stopIndex !== undefined
      ? { stopIndex: toOptionalBigInt(params.stopIndex, "stopIndex", false) }
      : {}),
  };
}

export function mapInspectDocumentBlameResponse(
  res: InspectDocumentBlameResponse,
): EngineInspectDocumentBlameResult {
  if (!res.blame) {
    throw new Error("Missing blame report in inspectDocumentBlame response");
  }
  return {
    blame: mapBlameReport(res.blame),
    localId: res.localId,
    stopCount: Number(res.stopCount),
    stopIndex: Number(res.stopIndex),
  };
}
