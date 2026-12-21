import type { MessageInitShape } from "@bufbuild/protobuf";
import { toOptionalBigInt } from "./engineProtoBackupMethods";
import {
  encodeAttributionIntervals,
  encodeNullableStringMap,
  encodeWellFormedStringMap,
  mapBlameReport,
  mapDocumentAttachmentInfo,
  mapDocumentRowData,
  mapValidationIssue,
  toRequiredBigInt,
} from "./engineProtoDocumentShared";
import type {
  EngineApplyDocumentSessionEditInput,
  EngineDocumentFoundingUpdate,
  EngineDocumentHistoryChange,
  EngineDocumentHistoryView,
  EngineDocumentSessionAttachmentInput,
  EngineDocumentSessionCommitMode,
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
  EngineDocumentSessionWriteAccess,
  EngineInspectDocumentHistoryInput,
  EngineInspectDocumentHistoryResult,
  EngineOpenDocumentSessionInput,
} from "./engineSessionTypes";
import { decodeBase64 } from "./engineWasmCodec";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import {
  type DocumentFoundingUpdate,
  type DocumentHistoryChange,
  type DocumentHistoryView,
  DocumentSessionAction,
  DocumentSessionCommitMode,
  type DocumentSessionEditSchema,
  type DocumentSessionSnapshot,
  DocumentSessionWriteAccess,
  type InspectDocumentHistoryResponse,
  TextSpliceEncoding,
} from "./generated/tearleads/engine/v1/sessions_pb";
import { assertWellFormedString, TearleadsCoreError } from "./rpc";

function decodeBase64Param(value: string, field: string): Uint8Array {
  if (value.length === 0) return new Uint8Array(0);
  try {
    return decodeBase64(value);
  } catch {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `'${field}' must be valid base64`,
    );
  }
}

function decodeWriteAccess(
  value: DocumentSessionWriteAccess,
): EngineDocumentSessionWriteAccess {
  switch (value) {
    case DocumentSessionWriteAccess.WRITABLE:
      return "writable";
    case DocumentSessionWriteAccess.READ_ONLY:
      return "read_only";
    case DocumentSessionWriteAccess.RELINKED_ELSEWHERE:
      return "relinked_elsewhere";
    case DocumentSessionWriteAccess.REMOTELY_PURGED:
      return "remotely_purged";
    default:
      throw new Error(`Invalid proto session writeAccess: ${String(value)}`);
  }
}

function encodeCommitMode(
  mode?: EngineDocumentSessionCommitMode,
): DocumentSessionCommitMode {
  if (mode === undefined || mode === "immediate") {
    return DocumentSessionCommitMode.IMMEDIATE;
  }
  if (mode === "deferRemoteSync") {
    return DocumentSessionCommitMode.DEFER_REMOTE_SYNC;
  }
  if (mode === "stageOnly") {
    return DocumentSessionCommitMode.STAGE_ONLY;
  }
  throw new TearleadsCoreError(
    ErrorCode.INVALID_ARGUMENT,
    `unknown commitMode '${String(mode)}'`,
  );
}

function encodeSessionAction(
  action: "flush" | "settleDeferredInitialUpdate" | "markRelinkedElsewhere",
): DocumentSessionAction {
  switch (action) {
    case "flush":
      return DocumentSessionAction.FLUSH;
    case "settleDeferredInitialUpdate":
      return DocumentSessionAction.SETTLE_DEFERRED_INITIAL_UPDATE;
    case "markRelinkedElsewhere":
      return DocumentSessionAction.MARK_RELINKED_ELSEWHERE;
    default:
      throw new TearleadsCoreError(
        ErrorCode.INVALID_ARGUMENT,
        `unknown session action '${String(action)}'`,
      );
  }
}

function encodeAttachmentEditInput(att: EngineDocumentSessionAttachmentInput) {
  assertWellFormedString("attachment.slotId", att.slotId);
  assertWellFormedString("attachment.name", att.name);
  assertWellFormedString("attachment.contentSha256", att.contentSha256);
  assertWellFormedString("attachment.storageKey", att.storageKey);
  assertWellFormedString("attachment.blobId", optNonNull(att.blobId));
  assertWellFormedString("attachment.mimeType", optNonNull(att.mimeType));
  return {
    ...(att.blobId !== undefined && att.blobId !== null
      ? { blobId: att.blobId }
      : {}),
    byteLength: toRequiredBigInt(att.byteLength, "byteLength", true),
    contentSha256: att.contentSha256,
    ...(att.mimeType !== null ? { mimeType: att.mimeType } : {}),
    name: att.name,
    slotId: att.slotId,
    ...(att.storageKey !== undefined ? { storageKey: att.storageKey } : {}),
  };
}

function encodeUpsertRowEdit(
  edit: Extract<EngineDocumentSessionEdit, { readonly kind: "upsertRow" }>,
) {
  assertWellFormedString("upsertRow.rowId", edit.rowId);
  assertWellFormedString("upsertRow.userId", edit.userId);
  assertWellFormedString("upsertRow.at", edit.at);
  return {
    ...(edit.at !== undefined ? { at: edit.at } : {}),
    fields: encodeWellFormedStringMap(edit.fields, "upsertRow.fields"),
    replaceAllFields: edit.replaceAllFields === true,
    rowId: edit.rowId,
    ...(edit.userId !== undefined ? { userId: edit.userId } : {}),
  };
}

function encodeRemoveAttachmentsEdit(slotIds: ReadonlyArray<string>) {
  for (const id of slotIds) {
    assertWellFormedString("removeAttachments.slotIds", id);
  }
  return { slotIds: [...slotIds] };
}

function encodeSpliceEncoding(
  encoding: "unicode" | "utf16" | undefined,
): TextSpliceEncoding {
  if (encoding === undefined || encoding === "unicode") {
    return TextSpliceEncoding.UNICODE;
  }
  if (encoding === "utf16") {
    return TextSpliceEncoding.UTF16;
  }
  throw new TearleadsCoreError(
    ErrorCode.INVALID_ARGUMENT,
    `unsupported splice encoding '${String(encoding)}'`,
  );
}

function encodeSessionEdit(
  edit: EngineDocumentSessionEdit,
): MessageInitShape<typeof DocumentSessionEditSchema> {
  switch (edit.kind) {
    case "setText":
      assertWellFormedString("setText.text", edit.text);
      return { edit: { case: "setText", value: { text: edit.text } } };
    case "spliceText":
      assertWellFormedString("spliceText.insert", edit.insert);
      return {
        edit: {
          case: "spliceText",
          value: {
            deleteLen: toRequiredBigInt(edit.deleteLen, "deleteLen", true),
            encoding: encodeSpliceEncoding(edit.encoding),
            insert: edit.insert,
            pos: toRequiredBigInt(edit.pos, "pos", true),
          },
        },
      };
    case "setField":
      assertWellFormedString("setField.key", edit.key);
      assertWellFormedString("setField.value", optNonNull(edit.value));
      return {
        edit: {
          case: "setField",
          value: {
            key: edit.key,
            ...(edit.value !== null ? { value: edit.value } : {}),
          },
        },
      };
    case "patchFields":
      return {
        edit: {
          case: "patchFields",
          value: { patch: encodeNullableStringMap(edit.patch, "patchFields") },
        },
      };
    case "setIcon":
      assertWellFormedString("setIcon.icon", optNonNull(edit.icon));
      return {
        edit: {
          case: "setIcon",
          value: edit.icon !== null ? { icon: edit.icon } : {},
        },
      };
    case "upsertRow":
      return { edit: { case: "upsertRow", value: encodeUpsertRowEdit(edit) } };
    case "deleteRow":
      assertWellFormedString("deleteRow.rowId", edit.rowId);
      return { edit: { case: "deleteRow", value: { rowId: edit.rowId } } };
    case "addAttachments":
      return {
        edit: {
          case: "addAttachments",
          value: {
            attachments: edit.attachments.map(encodeAttachmentEditInput),
            settleDeferredInitialUpdate:
              edit.settleDeferredInitialUpdate === true,
          },
        },
      };
    case "replaceAttachment":
      return {
        edit: {
          case: "replaceAttachment",
          value: {
            attachment: encodeAttachmentEditInput(edit.attachment),
            settleDeferredInitialUpdate:
              edit.settleDeferredInitialUpdate === true,
          },
        },
      };
    case "removeAttachments":
      return {
        edit: {
          case: "removeAttachments",
          value: encodeRemoveAttachmentsEdit(edit.slotIds),
        },
      };
    case "batch":
      return {
        edit: {
          case: "batch",
          value: { edits: edit.edits.map(encodeSessionEdit) },
        },
      };
  }
}

function optNonNull(value: string | null | undefined): string | undefined {
  return value === null ? undefined : value;
}

export function buildOpenDocumentSessionRequest(
  params: EngineOpenDocumentSessionInput,
  runtimePeerSeed: string,
) {
  return {
    appKind: params.appKind,
    containerId: optNonNull(params.containerId),
    createIfMissing: params.createIfMissing === true,
    deferInitialUpdate: params.deferInitialUpdate === true,
    documentId: optNonNull(params.documentId),
    documentKind: params.documentKind,
    effectiveAccessLevel: params.effectiveAccessLevel,
    initialFields: params.initialFields
      ? encodeWellFormedStringMap(params.initialFields, "initialFields")
      : {},
    initialIcon: optNonNull(params.initialIcon),
    initialSeedTag: optNonNull(params.initialSeedTag),
    initialText: params.initialText,
    localId: params.localId,
    organizationId: optNonNull(params.organizationId),
    runtimePeerSeed: params.runtimePeerSeed ?? runtimePeerSeed,
    userId: params.userId,
  };
}

export function buildApplyDocumentSessionEditRequest(
  params: EngineApplyDocumentSessionEditInput,
) {
  if ("action" in params && params.action !== undefined) {
    return {
      localId: params.localId,
      operation: {
        case: "action" as const,
        value: encodeSessionAction(params.action),
      },
    };
  }
  if (!("edit" in params) || params.edit === undefined) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      "applyDocumentSessionEdit requires either 'action' or 'edit'",
    );
  }
  assertWellFormedString("userId", params.userId);
  const hasEncryption =
    params.blobKeyBase64 !== undefined || params.blobNamespace !== undefined;
  return {
    ...(hasEncryption
      ? {
          encryption: {
            blobKey: decodeBase64Param(
              params.blobKeyBase64 ?? "",
              "blobKeyBase64",
            ),
            blobNamespace: params.blobNamespace ?? "",
          },
        }
      : {}),
    localId: params.localId,
    operation: {
      case: "editOperation" as const,
      value: {
        commitMode: encodeCommitMode(params.commitMode),
        edit: encodeSessionEdit(params.edit),
        ...(params.userId !== undefined ? { userId: params.userId } : {}),
        ...(params.baseVersion !== undefined
          ? { baseVersion: params.baseVersion }
          : {}),
      },
    },
  };
}

export function mapSessionSnapshotResponse(
  snap: DocumentSessionSnapshot | undefined,
  label: string,
): EngineDocumentSessionSnapshot {
  if (!snap) {
    throw new Error(`Missing snapshot in ${label} response`);
  }
  return {
    attachments: snap.attachments.map(mapDocumentAttachmentInfo),
    calendarChanged: snap.calendarChanged,
    canWrite: snap.canWrite,
    contactChanged: snap.contactChanged,
    containerId: snap.containerId ?? null,
    ...(snap.created !== undefined ? { created: snap.created } : {}),
    deferInitialUpdate: snap.deferInitialUpdate,
    documentId: snap.documentId ?? null,
    documentKind: snap.documentKind,
    effectiveAccessLevel: snap.effectiveAccessLevel,
    fieldValidationIssues: snap.fieldValidationIssues.map(mapValidationIssue),
    hasPendingLocalWrites: snap.hasPendingLocalWrites,
    icon: snap.icon ?? null,
    localId: snap.localId,
    ...(snap.overtaken ? { overtaken: true } : {}),
    pendingBaseVersion: snap.pendingBaseVersion,
    ...(snap.persisted !== undefined ? { persisted: snap.persisted } : {}),
    queuedUpdateId: snap.queuedUpdateId ?? null,
    relinkedElsewhere: snap.relinkedElsewhere,
    rows: snap.rows.map(mapDocumentRowData),
    seedTag: snap.seedTag ?? null,
    structuredFields: { ...snap.structuredFields },
    text: snap.text,
    title: snap.title,
    unsavedLocalEdits: snap.unsavedLocalEdits,
    versionVector: snap.versionVector,
    writeAccess: decodeWriteAccess(snap.writeAccess),
  };
}

function mapHistoryView(view: DocumentHistoryView): EngineDocumentHistoryView {
  return {
    attachments: view.attachments.map(mapDocumentAttachmentInfo),
    documentKind: view.documentKind,
    fieldValidationIssues: view.fieldValidationIssues.map(mapValidationIssue),
    icon: view.icon ?? null,
    rows: view.rows.map(mapDocumentRowData),
    seedTag: view.seedTag ?? null,
    structuredFields: { ...view.structuredFields },
    text: view.text,
    title: view.title,
  };
}

function mapHistoryChange(
  diff: DocumentHistoryChange,
): EngineDocumentHistoryChange {
  return {
    attachments: {
      added: [...(diff.attachments?.added ?? [])],
      removed: [...(diff.attachments?.removed ?? [])],
      replaced: [...(diff.attachments?.replaced ?? [])],
    },
    fields: [...diff.fields],
    kindChanged: diff.kindChanged,
    rows: {
      added: [...(diff.rows?.added ?? [])],
      changed: (diff.rows?.changed ?? []).map((c) => ({
        fields: [...c.fields],
        id: c.id,
      })),
      removed: [...(diff.rows?.removed ?? [])],
    },
    text: diff.text
      ? {
          insertedLength: Number(diff.text.insertedLength),
          removedLength: Number(diff.text.removedLength),
          start: Number(diff.text.start),
        }
      : null,
  };
}

function mapFoundingUpdate(
  founding: DocumentFoundingUpdate,
): EngineDocumentFoundingUpdate {
  if (!founding.content) {
    throw new Error("Missing content in foundingUpdate response");
  }
  return {
    content: mapHistoryView(founding.content),
    seedTag: founding.seedTag ?? null,
    writerUserId: founding.writerUserId ?? null,
  };
}

export function buildInspectDocumentHistoryRequest(
  params: EngineInspectDocumentHistoryInput,
) {
  const includeBlame =
    params.includeBlame !== undefined
      ? params.includeBlame
      : params.attributionSegments !== undefined
        ? true
        : undefined;
  return {
    ...(params.appKind !== undefined ? { appKind: params.appKind } : {}),
    attributionSegments: encodeAttributionIntervals(params.attributionSegments),
    ...(includeBlame !== undefined ? { includeBlame } : {}),
    includeDiff: params.includeDiff ?? true,
    includeFoundingUpdate: params.includeFoundingUpdate === true,
    localId: params.localId,
    ...(params.snapshotBase64 !== undefined
      ? {
          snapshotBytes: decodeBase64Param(
            params.snapshotBase64,
            "snapshotBase64",
          ),
        }
      : {}),
    ...(params.stopIndex !== undefined
      ? { stopIndex: toOptionalBigInt(params.stopIndex, "stopIndex", false) }
      : {}),
  };
}

export function mapInspectDocumentHistoryResponse(
  res: InspectDocumentHistoryResponse,
): EngineInspectDocumentHistoryResult {
  return {
    blame: res.blame ? mapBlameReport(res.blame) : null,
    diff: res.diff ? mapHistoryChange(res.diff) : null,
    foundingUpdate: res.foundingUpdate
      ? mapFoundingUpdate(res.foundingUpdate)
      : null,
    headVersion: res.headVersion.map((entry) => ({
      counter: entry.counter,
      peerId: entry.peerId,
    })),
    localId: res.localId,
    stopCount: Number(res.stopCount),
    stops: res.stops.map((stop) => ({
      committedAtMs:
        stop.committedAtMs !== undefined ? Number(stop.committedAtMs) : null,
      endCounter: stop.endCounter,
      index: Number(stop.index),
      lamport: stop.lamport,
      peerId: stop.peerId,
      startCounter: stop.startCounter,
      timestamp: stop.timestamp !== undefined ? Number(stop.timestamp) : null,
    })),
    view: res.view ? mapHistoryView(res.view) : null,
  };
}
