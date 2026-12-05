import type { BlobStore } from "../../data/blobs/blobContracts";
import { getDocumentAttachments } from "../../data/documents/documentContent";
import { readStoredDocumentIcon } from "../../data/documents/documentIcon";
import {
  type DocumentProjectorRegistryInput,
  readStoredDocumentState,
  resolveDocumentProjectorRegistry,
} from "../../data/documents/documentKinds";
import { listDocumentRows } from "../../data/documents/documentRowList";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import { loadPersistedDocumentContent } from "./historyContent";
import { defaultDocumentsPersistence } from "./persistence";

export interface DocumentCopyAttachmentUpload {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mimeType: string | null;
  readonly name: string;
}

export interface PersistedDocumentCopyPayload {
  readonly attachmentUploads: DocumentCopyAttachmentUpload[];
  readonly documentKind: string;
  readonly icon: string | null;
  readonly rows: ReadonlyArray<Readonly<Record<string, string>>>;
  readonly skippedAttachmentNames: ReadonlyArray<string>;
  readonly structuredFields: Readonly<Record<string, string>>;
  readonly text: string;
}

async function readCopyableAttachmentUploads(input: {
  readonly blobStore: BlobStore;
  readonly doc: Parameters<typeof getDocumentAttachments>[0];
  readonly execSql: ExecSql;
  readonly sourceLocalId: string;
}): Promise<{
  skippedAttachmentNames: string[];
  uploads: DocumentCopyAttachmentUpload[];
}> {
  const { blobStore, doc, execSql, sourceLocalId } = input;
  const activeAttachments = getDocumentAttachments(doc);
  if (activeAttachments.length === 0) {
    return { skippedAttachmentNames: [], uploads: [] };
  }

  const [localAttachments, pendingAttachments] = await Promise.all([
    defaultDocumentsPersistence.listLocalAttachments(execSql, sourceLocalId),
    defaultDocumentsPersistence.listPendingAttachments(execSql, sourceLocalId),
  ]);
  const storageKeyBySlotId = new Map<string, string>();
  for (const row of localAttachments) {
    if (row.storageKey) storageKeyBySlotId.set(row.slotId, row.storageKey);
  }
  for (const row of pendingAttachments) {
    if (row.storageKey) storageKeyBySlotId.set(row.slotId, row.storageKey);
  }

  const uploads: DocumentCopyAttachmentUpload[] = [];
  const skippedAttachmentNames: string[] = [];
  for (const attachment of activeAttachments) {
    const storageKey = storageKeyBySlotId.get(attachment.slotId);
    if (!storageKey) {
      skippedAttachmentNames.push(attachment.name);
      continue;
    }
    const bytes = await blobStore.readBytes(storageKey);
    if (!bytes) {
      skippedAttachmentNames.push(attachment.name);
      continue;
    }
    uploads.push({
      bytes: new Uint8Array(bytes),
      mimeType: attachment.mimeType,
      name: attachment.name,
    });
  }
  return { skippedAttachmentNames, uploads };
}

/**
 * Reads a complete salvageable snapshot (text, structured fields, rows, icon,
 * and readable local attachment bytes) of a persisted local document without
 * modifying the source document.
 */
export async function readPersistedDocumentCopyPayload(input: {
  readonly blobStore: BlobStore;
  readonly documentProjectors: DocumentProjectorRegistryInput;
  readonly execSql: ExecSql;
  readonly sourceLocalId: string;
}): Promise<PersistedDocumentCopyPayload | null> {
  const sourceDoc = await loadPersistedDocumentContent({
    execSql: input.execSql,
    localId: input.sourceLocalId,
    persistence: defaultDocumentsPersistence,
  });
  if (!sourceDoc) {
    return null;
  }
  try {
    const state = readStoredDocumentState(
      sourceDoc,
      resolveDocumentProjectorRegistry(input.documentProjectors),
    );
    const rows = listDocumentRows(sourceDoc).map((row) => ({ ...row.fields }));
    const icon = readStoredDocumentIcon(sourceDoc);
    const { skippedAttachmentNames, uploads: attachmentUploads } =
      await readCopyableAttachmentUploads({
        blobStore: input.blobStore,
        doc: sourceDoc,
        execSql: input.execSql,
        sourceLocalId: input.sourceLocalId,
      });
    return {
      attachmentUploads,
      documentKind: state.documentKind,
      icon,
      rows,
      skippedAttachmentNames,
      structuredFields: state.structuredFields,
      text: state.text,
    };
  } finally {
    sourceDoc.free();
  }
}
