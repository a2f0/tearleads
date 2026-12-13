import type {
  ContainerDocumentLinks,
  CopyDocumentToContainerInput,
  CopyDocumentToContainerResult,
  DocumentSummary,
  EngineClient,
  Tearleads,
} from "@tearleads/client-sdk";
import { loadEngineDocumentSummary } from "../../providers/engine/engineDocumentQueries";
import {
  localAttachmentStorageKey,
  SEED_ATTACHMENT_BLOB_PREFIX,
} from "../documents/engineDocumentStoreHelpers";

async function fetchLinkedContainerIds(
  client: EngineClient,
  documentId: string,
): Promise<ReadonlyArray<string>> {
  // Rust's `listDocumentContainerLinks` queries `document_container_projection`
  // by server `document_id` (passed on the wire as `localId`).
  const res = await client.dispatch({
    localId: documentId,
    method: "listDocumentContainerLinks",
  });
  return res.kind === "documentContainerLinks" ? res.containerIds : [];
}

interface RelinkAndNotifyInput {
  readonly addContainerIds?: ReadonlyArray<string> | undefined;
  readonly documentId?: string | null | undefined;
  readonly expandNode?: ((nodeId: string) => void) | undefined;
  readonly localId: string;
  readonly mergeDocumentSummary: (doc: DocumentSummary) => void;
  readonly removeContainerIds?: ReadonlyArray<string> | undefined;
  readonly replaceLinkedContainers?: boolean | undefined;
  readonly setLinkedContainerIdsForDocument?:
    | ((docId: string, ids: ReadonlyArray<string>) => void)
    | undefined;
  readonly sourceContainerId?: string | null | undefined;
  readonly targetContainerId?: string | undefined;
}

async function applyEngineDocumentRelink(
  client: EngineClient,
  input: RelinkAndNotifyInput,
): Promise<{
  readonly linksChanged: boolean;
  readonly note: DocumentSummary | null;
}> {
  const response = await client.dispatch({
    method: "relinkDocument",
    params: {
      ...(input.addContainerIds
        ? { addContainerIds: input.addContainerIds }
        : {}),
      ...(input.documentId ? { documentId: input.documentId } : {}),
      localId: input.localId,
      ...(input.removeContainerIds
        ? { removeContainerIds: input.removeContainerIds }
        : {}),
      ...(input.replaceLinkedContainers !== undefined
        ? { replaceLinkedContainers: input.replaceLinkedContainers }
        : {}),
      ...(input.sourceContainerId
        ? { sourceContainerId: input.sourceContainerId }
        : {}),
      ...(input.targetContainerId
        ? { targetContainerId: input.targetContainerId }
        : {}),
    },
  });
  if (response.kind !== "documentRelinked") {
    return { linksChanged: false, note: null };
  }
  const summary = await loadEngineDocumentSummary(client, input.localId);
  if (summary) input.mergeDocumentSummary(summary);
  const resolvedDocId = response.result.documentId ?? input.documentId ?? null;
  if (resolvedDocId && input.setLinkedContainerIdsForDocument) {
    input.setLinkedContainerIdsForDocument(
      resolvedDocId,
      response.result.linkedContainerIds,
    );
  }
  if (input.targetContainerId) input.expandNode?.(input.targetContainerId);
  return { linksChanged: response.result.changed, note: summary };
}

async function resolveBlobKeyForAttachment(
  client: EngineClient,
  contentSha256: string,
): Promise<string | undefined> {
  const candidates = [
    localAttachmentStorageKey(contentSha256),
    `${SEED_ATTACHMENT_BLOB_PREFIX}${contentSha256}`,
  ];
  for (const candidate of candidates) {
    const blobRes = await client
      .dispatch({ method: "readBlob", storageKey: candidate })
      .catch(() => null);
    if (blobRes?.kind === "blobRead" && blobRes.bytes !== null) {
      return candidate;
    }
  }
  return undefined;
}

async function copyEngineDocumentToContainer(
  client: EngineClient,
  input: CopyDocumentToContainerInput,
): Promise<CopyDocumentToContainerResult | null> {
  const readRes = await client.dispatch({
    localId: input.sourceLocalId,
    method: "readDocument",
  });
  if (readRes.kind !== "documentRead") return null;
  const source = readRes.document;
  const newLocalId = crypto.randomUUID();
  const fields = Object.fromEntries(
    Object.entries(source.fields).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    ),
  );
  const copiedAttachments = [];
  const skippedAttachmentNames: string[] = [];
  for (const att of source.attachments) {
    const matchedKey = await resolveBlobKeyForAttachment(
      client,
      att.contentSha256,
    );
    if (!matchedKey) {
      skippedAttachmentNames.push(att.name);
      continue;
    }
    copiedAttachments.push({
      byteLength: att.byteLength,
      contentSha256: att.contentSha256,
      ...(att.mimeType ? { mimeType: att.mimeType } : {}),
      name: att.name,
      slotId: crypto.randomUUID(),
      storageKey: matchedKey,
    });
  }
  await client.dispatch({
    method: "saveDocument",
    params: {
      ...(copiedAttachments.length > 0
        ? { attachments: copiedAttachments }
        : {}),
      containerId: input.targetContainerId,
      documentKind: source.documentKind,
      fields,
      localId: newLocalId,
      ...(source.rows.length > 0 ? { rows: source.rows } : {}),
      text: source.text,
    },
  });
  const summary = await loadEngineDocumentSummary(client, newLocalId);
  return summary
    ? { localId: newLocalId, skippedAttachmentNames, summary }
    : null;
}

async function deleteEngineLocalDocument(
  client: EngineClient,
  localId: string,
): Promise<boolean> {
  const response = await client.dispatch({
    force: true,
    localId,
    method: "deleteDocument",
    purgeBlobs: true,
  });
  return response.kind === "documentDeleted" && response.result.deleted;
}

/**
 * Creates a `ContainerDocumentLinks` facade backed by the Rust `EngineClient`
 * (`relinkDocument`, `deleteDocument`, `readDocument`, `saveDocument`,
 * `readBlob`/`writeBlob`), avoiding legacy `execSql` writes.
 */
export function createEngineDocumentLinks(
  client: EngineClient,
  tearleads: Tearleads,
): ContainerDocumentLinks {
  const legacyLinks = tearleads.containerContents.documentLinks();

  return {
    ...legacyLinks,

    async cancelDocumentMove(input) {
      const summary = await loadEngineDocumentSummary(client, input.localId);
      if (summary) {
        input.mergeDocumentSummary?.(summary);
        if (summary.documentId && input.setLinkedContainerIdsForDocument) {
          const linkedIds = await fetchLinkedContainerIds(
            client,
            summary.documentId,
          );
          input.setLinkedContainerIdsForDocument(summary.documentId, linkedIds);
        }
      }
      return { cancelled: false, note: summary };
    },

    copyDocumentToContainer: (input) =>
      copyEngineDocumentToContainer(client, input),

    discardLocalOnlyDocument: (localId) =>
      deleteEngineLocalDocument(client, localId),

    discardOrphanedDocument: (localId) =>
      deleteEngineLocalDocument(client, localId),

    async linkDocumentToContainer(input) {
      const { note } = await applyEngineDocumentRelink(client, {
        addContainerIds: [input.targetContainerId],
        documentId: input.note.documentId,
        localId: input.note.id,
        mergeDocumentSummary: input.mergeDocumentSummary,
        setLinkedContainerIdsForDocument:
          input.setLinkedContainerIdsForDocument,
      });
      return note;
    },

    moveDocumentToContainer: (input) =>
      applyEngineDocumentRelink(client, {
        documentId: input.note.documentId,
        expandNode: input.expandNode,
        localId: input.note.id,
        mergeDocumentSummary: input.mergeDocumentSummary,
        replaceLinkedContainers: input.replaceLinkedContainers,
        setLinkedContainerIdsForDocument:
          input.setLinkedContainerIdsForDocument,
        sourceContainerId: input.sourceContainerId,
        targetContainerId: input.targetContainerId,
      }),

    async purgeDocument(input) {
      if (input.note.documentId !== null) return null;
      const deleted = await deleteEngineLocalDocument(client, input.note.id);
      return deleted
        ? {
            documentId: input.note.id,
            purgedAt: new Date().toISOString(),
            reclaimedBlobStorageKeys: [],
          }
        : null;
    },

    async setActiveDocumentContainer(input) {
      const { note } = await applyEngineDocumentRelink(client, {
        documentId: input.note.documentId,
        localId: input.note.id,
        mergeDocumentSummary: input.mergeDocumentSummary,
        targetContainerId: input.targetContainerId,
      });
      return note;
    },

    async unlinkDocumentFromContainer(input) {
      const { note } = await applyEngineDocumentRelink(client, {
        documentId: input.note.documentId,
        localId: input.note.id,
        mergeDocumentSummary: input.mergeDocumentSummary,
        removeContainerIds: [input.removedContainerId],
        setLinkedContainerIdsForDocument:
          input.setLinkedContainerIdsForDocument,
      });
      return note;
    },
  };
}
