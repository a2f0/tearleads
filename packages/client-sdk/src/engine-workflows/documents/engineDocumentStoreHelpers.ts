import type {
  EngineDocumentSessionAttachmentInput,
  EngineDocumentSessionSnapshot,
  EngineRestoreDocumentPayloadInput,
} from "@tearleads/core/engine-wasm";
import type { DocumentAttachmentUpload } from "../../client";
import {
  createBlobByteSource,
  readBlobByteSource,
} from "../../data/blobs/blobContracts";
import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import type {
  DocumentFieldValidationIssue,
  StoredDocumentKind,
} from "../../data/documents/documentKindTypes";
import type { DocumentRestoreContent } from "../../data/documents/documentRestore";
import type { DocumentSnapshot } from "../../stores/documents/types";
import { parseEngineAccessLevel } from "./engineDocumentQueryMappers";
import { mapEngineDocumentRow } from "./engineDocumentRow";

const LOCAL_ATTACHMENT_BLOB_PREFIX = "blob-local-";

export function localAttachmentStorageKey(contentSha256: string): string {
  return `${LOCAL_ATTACHMENT_BLOB_PREFIX}${contentSha256}`;
}

export function createInitialEngineDocumentSnapshot(input: {
  readonly documentId: string | null;
  readonly documentKind: StoredDocumentKind;
  readonly userId: string | null;
}): DocumentSnapshot {
  return {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    canAttach: false,
    canWrite: false,
    currentAuthorId: input.userId,
    documentId: input.documentId,
    documentKind: input.documentKind,
    effectiveAccessLevel: "read",
    fieldValidationIssues: [],
    icon: null,
    ready: false,
    rows: [],
    structuredFields: {},
    syncing: false,
    text: "",
    title: "",
  };
}

function mapValidationIssue(
  issue: EngineDocumentSessionSnapshot["fieldValidationIssues"][number],
): DocumentFieldValidationIssue {
  return {
    field: issue.field,
    message: issue.message,
    value: issue.value,
  };
}

export function mapEngineSessionToDocumentSnapshot(
  session: EngineDocumentSessionSnapshot,
  previous: DocumentSnapshot,
  extras: {
    readonly attachmentStatusBySlotId: Readonly<
      Record<string, DocumentSnapshot["attachmentStatusBySlotId"][string]>
    >;
    readonly attachmentStorageKeyBySlotId: Readonly<Record<string, string>>;
    readonly currentAuthorId: string | null;
    readonly syncing: boolean;
  },
): DocumentSnapshot {
  const effectiveAccessLevel =
    parseEngineAccessLevel(session.effectiveAccessLevel) ??
    previous.effectiveAccessLevel;
  const canWrite =
    session.canWrite &&
    !session.relinkedElsewhere &&
    effectiveAccessLevel !== "read";
  const documentKind: StoredDocumentKind =
    session.documentKind.trim().length > 0
      ? session.documentKind
      : previous.documentKind || DEFAULT_DOCUMENT_KIND;

  return {
    attachments: session.attachments.map((att) => ({
      byteLength: att.byteLength,
      contentSha256: att.contentSha256,
      mimeType: att.mimeType,
      name: att.name,
      slotId: att.slotId,
    })),
    attachmentStatusBySlotId: extras.attachmentStatusBySlotId,
    attachmentStorageKeyBySlotId: extras.attachmentStorageKeyBySlotId,
    canAttach: canWrite,
    canWrite,
    currentAuthorId: extras.currentAuthorId,
    documentId: session.documentId,
    documentKind,
    effectiveAccessLevel,
    fieldValidationIssues:
      session.fieldValidationIssues.map(mapValidationIssue),
    hasPendingLocalWrites: session.hasPendingLocalWrites,
    icon: session.icon,
    ready: true,
    ...(session.relinkedElsewhere ? { relinkedElsewhere: true as const } : {}),
    ...(session.deferInitialUpdate ? { waitsForFile: true as const } : {}),
    rows: session.rows.map(mapEngineDocumentRow),
    ...(session.seedTag ? { seedTag: session.seedTag } : {}),
    structuredFields: { ...session.structuredFields },
    syncing: extras.syncing,
    text: session.text,
    title: session.title,
    versionVector: session.versionVector,
  };
}

export async function readAttachmentUpload(
  upload: DocumentAttachmentUpload,
  slotId: string,
): Promise<EngineDocumentSessionAttachmentInput> {
  return {
    data: await readBlobByteSource(createBlobByteSource(upload.bytes)),
    mimeType: upload.mimeType,
    name: upload.name,
    slotId,
  };
}

export function buildEngineRestorePayload(
  content: DocumentRestoreContent,
): EngineRestoreDocumentPayloadInput {
  return {
    ...(content.attachments !== undefined
      ? {
          attachments: content.attachments.map((att) => ({
            byteLength: att.byteLength,
            contentSha256: att.contentSha256,
            mimeType: att.mimeType,
            name: att.name,
            slotId: att.slotId,
          })),
        }
      : {}),
    ...(content.rows !== undefined
      ? {
          rows: content.rows.map((row) => ({
            fields: { ...row.fields },
            id: row.id,
          })),
        }
      : {}),
    ...(content.structuredFields !== undefined
      ? { structuredFields: { ...content.structuredFields } }
      : {}),
    text: content.text,
  };
}

export function normalizeInitialFields(
  patch: Readonly<Record<string, string | undefined>> | undefined,
): Record<string, string> | undefined {
  if (!patch) return undefined;
  const out: Record<string, string> = {};
  let hasAny = false;
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      out[key] = value;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}
