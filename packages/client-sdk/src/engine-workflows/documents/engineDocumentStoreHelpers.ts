import type {
  EngineDocumentSessionAttachmentInput,
  EngineDocumentSessionSnapshot,
  EngineRestoreDocumentPayloadInput,
} from "@tearleads/core/engine-wasm";
import { sha256Hex } from "@tearleads/crypto";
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
import type { EngineClient } from "../../engine";
import type { DocumentSnapshot } from "../../stores/documents/types";
import { parseEngineAccessLevel } from "./engineDocumentQueryMappers";

const LOCAL_ATTACHMENT_BLOB_PREFIX = "blob-local-";
const SEED_ATTACHMENT_BLOB_PREFIX = "blob-seed-";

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
    icon: session.icon,
    ready: true,
    ...(session.relinkedElsewhere ? { relinkedElsewhere: true as const } : {}),
    ...(session.deferInitialUpdate ? { waitsForFile: true as const } : {}),
    rows: session.rows.map((row) => ({
      createdAt: row.createdAt ?? "",
      createdBy: row.createdBy ?? "",
      createdByPeer: null,
      fieldEditors: {},
      fields: { ...row.fields },
      id: row.id,
      updatedAt: row.updatedAt ?? "",
      updatedBy: row.updatedBy ?? "",
      updatedByPeer: null,
    })),
    ...(session.seedTag ? { seedTag: session.seedTag } : {}),
    structuredFields: { ...session.structuredFields },
    syncing: extras.syncing,
    text: session.text,
    title: session.title,
    versionVector: session.versionVector,
  };
}

export async function prepareAttachmentUploadPayload(
  upload: DocumentAttachmentUpload,
  slotId: string,
): Promise<{
  readonly attachment: EngineDocumentSessionAttachmentInput;
  readonly bytes: Uint8Array;
  readonly storageKey: string;
}> {
  const source = createBlobByteSource(upload.bytes);
  const bytes = await readBlobByteSource(source);
  const contentSha256 = sha256Hex(bytes);
  const storageKey = localAttachmentStorageKey(contentSha256);
  return {
    attachment: {
      byteLength: bytes.byteLength,
      contentSha256,
      mimeType: upload.mimeType,
      name: upload.name,
      slotId,
      storageKey,
    },
    bytes,
    storageKey,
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

export type EngineAttachmentBlobProbeResult =
  | { readonly status: "found"; readonly storageKey: string }
  | { readonly status: "missing" }
  | { readonly status: "failed" };

export async function probeEngineAttachmentBlobKey(
  client: EngineClient,
  contentSha256: string,
  preferredKey?: string | undefined,
): Promise<EngineAttachmentBlobProbeResult> {
  const candidates = preferredKey
    ? [preferredKey]
    : [
        localAttachmentStorageKey(contentSha256),
        `${SEED_ATTACHMENT_BLOB_PREFIX}${contentSha256}`,
      ];
  let errored = false;
  for (const candidate of candidates) {
    try {
      const blobRes = await client.dispatch({
        method: "readBlob",
        storageKey: candidate,
      });
      if (blobRes.kind === "blobRead" && blobRes.bytes !== null) {
        return { status: "found", storageKey: candidate };
      }
    } catch {
      errored = true;
    }
  }
  return errored ? { status: "failed" } : { status: "missing" };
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
