import type {
  EngineCheckedDocumentFile,
  EngineDeleteDocumentResult,
  EngineDocumentHistoryItem,
  EngineLocalCopyCondition,
} from "../engine/engineCommandTypes";
import type {
  EngineCopyDocumentInput,
  EngineCopyDocumentResult,
  EnginePurgeDocumentOptions,
  EnginePurgeDocumentResult,
  EngineRelinkDocumentInput,
  EngineRelinkDocumentResult,
  EngineRestoreDocumentContentInput,
  EngineRestoreDocumentContentResult,
} from "../engine/engineMutationTypes";
import type { EngineIndexBackfillBatchResult } from "../engine/engineSessionTypes";
import type {
  EngineWasmReadDocumentResult,
  EngineWasmSaveDocumentInput,
  EngineWasmSaveDocumentResult,
} from "../engine-wasm/engineWasmTypes";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import {
  type CheckedDocumentFile,
  type CopyDocumentResponse,
  type DeleteDocumentResponse,
  DocumentFileState,
  type DocumentHistoryItem,
  type DocumentRawFieldValue,
  LocalCopyCondition,
  type PurgeDocumentResponse,
  type ReadDocumentResponse,
  type RelinkDocumentResponse,
  type RestoreDocumentContentResponse,
  type RunIndexBackfillBatchResponse,
  type SaveDocumentResponse,
} from "../generated/tearleads/engine/v1/documents_pb";
import { assertWellFormedString, TearleadsCoreError } from "../rpc";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { copyOptStringFields } from "./engineProtoCodec";
import {
  encodeNullableStringMap,
  encodeWellFormedStringMap,
  mapDocumentRowData,
  toRequiredBigInt,
} from "./engineProtoDocumentShared";
import { mapLocalOrRemoteOutcome } from "./engineProtoSyncTypes";

export function buildSaveDocumentRequest(
  params: EngineWasmSaveDocumentInput,
  runtimePeerSeed: string,
) {
  const req: {
    attachments: Array<{
      blobId?: string;
      byteLength: bigint;
      contentSha256: string;
      mimeType?: string;
      name: string;
      slotId: string;
      storageKey?: string;
    }>;
    containerId?: string;
    documentId?: string;
    documentKind?: string;
    effectiveAccessLevel?: string;
    fields: Record<string, { readonly value?: string }>;
    icon?: string;
    localId: string;
    organizationId?: string;
    rows: Array<{ fields: Record<string, string>; id: string }>;
    runtimePeerSeed: string;
    text?: string;
    userId?: string;
  } = {
    attachments: (params.attachments ?? []).map((att) => {
      const out: {
        blobId?: string;
        byteLength: bigint;
        contentSha256: string;
        mimeType?: string;
        name: string;
        slotId: string;
        storageKey?: string;
      } = {
        byteLength: toRequiredBigInt(att.byteLength, "byteLength", true),
        contentSha256: att.contentSha256,
        name: att.name,
        slotId: att.slotId,
      };
      copyOptStringFields(out, att, ["blobId", "mimeType", "storageKey"]);
      return out;
    }),
    fields: params.fields
      ? encodeNullableStringMap(params.fields, "fields")
      : {},
    localId: params.localId,
    rows: (params.rows ?? []).map((row) => ({
      fields: encodeWellFormedStringMap(row.fields, "rows.fields"),
      id: row.id,
    })),
    runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
  };
  copyOptStringFields(req, params, [
    "containerId",
    "documentId",
    "documentKind",
    "effectiveAccessLevel",
    "icon",
    "organizationId",
    "text",
    "userId",
  ]);
  return req;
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
  const req: {
    documentId?: string;
    expectedContainerId?: string;
    expectedTrashId?: string;
    localId: string;
  } = { localId };
  if (documentId !== undefined) req.documentId = documentId;
  copyOptStringFields(req, options, ["expectedContainerId", "expectedTrashId"]);
  return req;
}

export function mapPurgeDocumentResponse(
  res: PurgeDocumentResponse,
): EnginePurgeDocumentResult {
  return mapLocalOrRemoteOutcome(res.outcome, "purgeDocument", (v) => ({
    deleted: v.deleted,
    documentId: v.documentId,
    purgedAt: v.purgedAt,
    reclaimedBlobStorageKeys: [...v.reclaimedBlobStorageKeys],
  }));
}

export function buildRelinkDocumentRequest(params: EngineRelinkDocumentInput) {
  const req: {
    addContainerIds: string[];
    documentId?: string;
    localId?: string;
    removeContainerIds: string[];
    replaceLinkedContainers: boolean;
    sourceContainerId?: string;
    targetContainerId?: string;
  } = {
    addContainerIds: params.addContainerIds ? [...params.addContainerIds] : [],
    removeContainerIds: params.removeContainerIds
      ? [...params.removeContainerIds]
      : [],
    replaceLinkedContainers: params.replaceLinkedContainers === true,
  };
  copyOptStringFields(req, params, [
    "documentId",
    "localId",
    "sourceContainerId",
    "targetContainerId",
  ]);
  return req;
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
