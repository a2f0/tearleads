import { toOptionalBigInt, toOptionalUint32 } from "./engineProtoBackupMethods";
import type {
  EngineDocumentAttachmentCopy,
  EngineDocumentAttributionAuthorityKind,
  EngineDocumentBlameReport,
  EngineDocumentFieldBlame,
  EngineDocumentSessionAttachment,
  EngineDocumentSessionRow,
  EngineDocumentValidationIssue,
  EngineDocumentVerifiedAttributionSpan,
  EnginePeerWriterAttribution,
} from "./engineSessionTypes";
import type {
  EngineWasmDocumentAvatar,
  EngineWasmDocumentSummary,
} from "./engineWasmTypes";
import type {
  EngineInspectDocumentBlameInput,
  EngineInspectDocumentBlameResult,
  EngineListDocumentAttributionInput,
  EngineListDocumentAttributionResult,
} from "./engineWorkflowTypes";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import {
  DocumentAttachmentCopy,
  type DocumentAttachmentInfo,
  type DocumentAvatarSummary,
  type DocumentBlameReport,
  type DocumentFieldBlame,
  type DocumentRowData,
  type DocumentSummary,
  type DocumentValidationIssue,
  type DocumentVerifiedAttributionSpan,
  type InspectDocumentBlameResponse,
  type ListDocumentAttributionResponse,
  type PeerWriterAttribution,
} from "./generated/tearleads/engine/v1/documents_pb";
import type { LoadDocumentSummaryResponse } from "./generated/tearleads/engine/v1/queries_pb";
import { assertWellFormedString, TearleadsCoreError } from "./rpc";

export function toRequiredBigInt(
  value: number,
  field: string,
  nonNegative: boolean,
): bigint {
  const out = toOptionalBigInt(value, field, nonNegative);
  if (out === undefined) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `missing required integer field '${field}'`,
    );
  }
  return out;
}

export function encodeWellFormedStringMap(
  record: Readonly<Record<string, string>>,
  label: string,
): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(record)) {
    assertWellFormedString(`${label} key`, key);
    assertWellFormedString(`${label}.${key}`, value);
    entries.push([key, value]);
  }
  return Object.fromEntries(entries);
}

export function encodeNullableStringMap(
  record: Readonly<Record<string, string | null | undefined>>,
  label: string,
): Record<string, { readonly value?: string }> {
  const entries: Array<[string, { readonly value?: string }]> = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) {
      continue;
    }
    assertWellFormedString(`${label} key`, key);
    if (value !== null) {
      assertWellFormedString(`${label}.${key}`, value);
    }
    entries.push([key, value === null ? {} : { value }]);
  }
  return Object.fromEntries(entries);
}

function decodeAuthorityKind(
  value: string,
): EngineDocumentAttributionAuthorityKind {
  if (
    value === "authored" ||
    value === "relayed" ||
    value === "direct" ||
    value === "local_uncommitted"
  ) {
    return value;
  }
  throw new TearleadsCoreError(
    ErrorCode.INTERNAL,
    `unknown attribution authorityKind '${value}'`,
  );
}

export function mapVerifiedAttributionSpan(
  span: DocumentVerifiedAttributionSpan,
): EngineDocumentVerifiedAttributionSpan {
  return {
    authorDeviceId: span.authorDeviceId ?? null,
    authorDeviceLabel: span.authorDeviceLabel ?? null,
    authorKeyFingerprint: span.authorKeyFingerprint ?? null,
    authorUserId: span.authorUserId ?? null,
    authorityKind: decodeAuthorityKind(span.authorityKind),
    endCounter: span.endCounter,
    peerId: span.peerId,
    receiveOrder: Number(span.receiveOrder),
    serverCreatedAt: span.serverCreatedAt,
    signedAt: span.signedAt,
    startCounter: span.startCounter,
    transparencyLeafIndex:
      span.transparencyLeafIndex !== undefined
        ? Number(span.transparencyLeafIndex)
        : null,
    transparencyLogId: span.transparencyLogId ?? null,
    transparencyTreeSize:
      span.transparencyTreeSize !== undefined
        ? Number(span.transparencyTreeSize)
        : null,
    updateId: span.updateId,
    writerDeviceId: span.writerDeviceId,
    writerDeviceLabel: span.writerDeviceLabel ?? null,
    writerKeyFingerprint: span.writerKeyFingerprint,
    writerUserId: span.writerUserId,
  };
}

export function mapPeerWriters(
  peerWriters: Readonly<Record<string, PeerWriterAttribution>>,
): Readonly<Record<string, EnginePeerWriterAttribution>> {
  return Object.fromEntries(
    Object.entries(peerWriters).map(([peerId, writer]) => [
      peerId,
      {
        writerKeyFingerprint: writer.writerKeyFingerprint,
        writerUserId: writer.writerUserId,
      },
    ]),
  );
}

export function mapDocumentRowData(
  row: DocumentRowData,
): EngineDocumentSessionRow {
  return {
    createdAt: row.createdAt ?? null,
    createdBy: row.createdBy ?? null,
    createdByPeer: row.createdByPeer ?? null,
    fieldEditors: { ...row.fieldEditors },
    fields: { ...row.fields },
    id: row.id,
    updatedAt: row.updatedAt ?? null,
    updatedBy: row.updatedBy ?? null,
    updatedByPeer: row.updatedByPeer ?? null,
  };
}

const ATTACHMENT_COPIES: Partial<
  Record<DocumentAttachmentCopy, EngineDocumentAttachmentCopy>
> = {
  [DocumentAttachmentCopy.DIFFERS]: "differs",
  [DocumentAttachmentCopy.WAITS_FOR_UPLOAD]: "waits-for-upload",
};

export function mapDocumentAttachmentInfo(
  att: DocumentAttachmentInfo,
): EngineDocumentSessionAttachment {
  const copy = ATTACHMENT_COPIES[att.copy];
  return {
    byteLength: Number(att.byteLength),
    contentSha256: att.contentSha256,
    ...(copy !== undefined ? { copy } : {}),
    mimeType: att.mimeType ?? null,
    name: att.name,
    slotId: att.slotId,
    ...(att.storageKey !== undefined ? { storageKey: att.storageKey } : {}),
  };
}

export function mapValidationIssue(
  issue: DocumentValidationIssue,
): EngineDocumentValidationIssue {
  return {
    field: issue.field,
    isNonStringValue: issue.isNonStringValue,
    message: issue.message,
    value: issue.value,
  };
}

function mapFieldBlame(entry: DocumentFieldBlame): EngineDocumentFieldBlame {
  return {
    fieldKey: entry.fieldKey,
    writerKeyFingerprint: entry.writerKeyFingerprint ?? null,
    writerUserId: entry.writerUserId ?? null,
  };
}

export function mapBlameReport(
  report: DocumentBlameReport,
): EngineDocumentBlameReport {
  return {
    contributors: report.contributors.map((c) => ({
      opCount: Number(c.opCount),
      writerKeyFingerprint: c.writerKeyFingerprint,
      writerUserId: c.writerUserId,
    })),
    documentKind: report.documentKind,
    fieldBlame: report.fieldBlame.map(mapFieldBlame),
    rowBlame: report.rowBlame.map((r) => ({
      createdBy: r.createdBy
        ? {
            writerKeyFingerprint: r.createdBy.writerKeyFingerprint,
            writerUserId: r.createdBy.writerUserId,
          }
        : null,
      fieldBlame: r.fieldBlame.map(mapFieldBlame),
      rowId: r.rowId,
      updatedBy: r.updatedBy
        ? {
            writerKeyFingerprint: r.updatedBy.writerKeyFingerprint,
            writerUserId: r.updatedBy.writerUserId,
          }
        : null,
    })),
    textBlame: report.textBlame
      ? {
          ranges: report.textBlame.ranges.map((r) => ({
            authorityKind: r.authorityKind ?? null,
            endIndex: Number(r.endIndex),
            startIndex: Number(r.startIndex),
            text: r.text,
            writerKeyFingerprint: r.writerKeyFingerprint ?? null,
            writerUserId: r.writerUserId ?? null,
          })),
          totalCharacterCount: Number(report.textBlame.totalCharacterCount),
          unattributedCharacterCount: Number(
            report.textBlame.unattributedCharacterCount,
          ),
          writers: report.textBlame.writers.map((w) => ({
            characterCount: Number(w.characterCount),
            writerKeyFingerprint: w.writerKeyFingerprint,
            writerUserId: w.writerUserId,
          })),
        }
      : null,
  };
}

/** The answer for one document, or null without it. */
export function mapLoadedDocumentSummary({
  document,
  security,
}: LoadDocumentSummaryResponse): EngineWasmDocumentSummary | null {
  if (!document) return null;
  return {
    ...mapDocumentSummary(document),
    security: security && {
      accessEpoch:
        security.accessEpoch === undefined
          ? null
          : Number(security.accessEpoch),
      lastCommitLsn: security.lastCommitLsn ?? null,
      peerPreemptionCount: Number(security.peerPreemptionCount),
    },
  };
}

export function mapDocumentAvatarSummary(
  avatar: DocumentAvatarSummary | undefined,
): EngineWasmDocumentAvatar | null {
  return avatar
    ? {
        blobId: avatar.blobId ?? null,
        byteLength: Number(avatar.byteLength),
        mimeType: avatar.mimeType ?? null,
        storageKey: avatar.storageKey,
      }
    : null;
}

export function mapDocumentSummary(
  entry: DocumentSummary,
): EngineWasmDocumentSummary {
  return {
    accessStateHash: entry.accessStateHash ?? null,
    avatar: mapDocumentAvatarSummary(entry.avatar),
    containerId: entry.containerId ?? null,
    createdAt: entry.createdAt,
    documentId: entry.documentId ?? null,
    documentKind: entry.documentKind,
    effectiveAccessLevel: entry.effectiveAccessLevel ?? null,
    icon: entry.icon ?? null,
    localId: entry.localId,
    organizationId: entry.organizationId ?? null,
    title: entry.title,
    updatedAt: entry.updatedAt,
  };
}

export function buildInspectDocumentBlameRequest(
  params: EngineInspectDocumentBlameInput,
) {
  return {
    ...(params.appKind !== undefined ? { appKind: params.appKind } : {}),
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

export function buildListDocumentAttributionRequest(
  params: EngineListDocumentAttributionInput,
) {
  return {
    ...(params.appKind !== undefined ? { appKind: params.appKind } : {}),
    localId: params.localId,
  };
}

export function mapListDocumentAttributionResponse(
  res: ListDocumentAttributionResponse,
): EngineListDocumentAttributionResult {
  return {
    contributors: res.contributors.map((c) => ({
      opCount: Number(c.opCount),
      writerKeyFingerprint: c.writerKeyFingerprint,
      writerUserId: c.writerUserId,
    })),
    localId: res.localId,
    peerWriters: mapPeerWriters(res.peerWriters),
    spans: res.spans.map(mapVerifiedAttributionSpan),
  };
}
