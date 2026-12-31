import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  accessManifests,
  attachmentBindings,
  blobAuditObjects,
  blobContentWriteHeaders,
  containerMetadataDocuments,
  containers,
  documentContentWriteHeaders,
  documents,
} from "@tearleads/api-shared/schema";
import { and, eq, inArray, isNotNull, isNull } from "drizzle-orm";
import { listDocumentsCurrentlyLinkedToContainers } from "../../../access/read/currentDocumentLinks";
import { organizationPurgeBatches } from "./organizationPurgeBatches";

async function selectStrings(
  query: PromiseLike<ReadonlyArray<Record<string, string>>>,
): Promise<string[]> {
  return (await query).flatMap((row) => Object.values(row));
}

async function loadContainerDocumentIds(
  executor: DatabaseSession,
  containerIds: readonly string[],
): Promise<string[]> {
  if (containerIds.length === 0) return [];
  const documentIds: string[] = [];
  for (const batch of organizationPurgeBatches(containerIds)) {
    const [metadataIds, linkedIds] = await Promise.all([
      selectStrings(
        executor
          .select({ id: containerMetadataDocuments.documentId })
          .from(containerMetadataDocuments)
          .where(inArray(containerMetadataDocuments.containerId, batch)),
      ),
      listDocumentsCurrentlyLinkedToContainers(batch, executor),
    ]);
    documentIds.push(...metadataIds, ...linkedIds);
  }
  return documentIds;
}

async function loadDocumentBlobIds(
  executor: DatabaseSession,
  documentIds: readonly string[],
): Promise<string[]> {
  if (documentIds.length === 0) return [];
  const blobIds: string[] = [];
  for (const batch of organizationPurgeBatches(documentIds)) {
    const bindingRows = await executor
      .select({ blobId: attachmentBindings.blobId })
      .from(attachmentBindings)
      .where(inArray(attachmentBindings.documentId, batch));
    blobIds.push(...bindingRows.map((row) => row.blobId));
  }
  return blobIds;
}

export interface OrganizationRemotePurgeScope {
  readonly blobIds: string[];
  /** Every container id with live rows or access manifests (includes already-deleted containers). */
  readonly containerIds: string[];
  /** Live container rows deleted by the purge (excludes already-deleted containers). */
  readonly liveContainerIds: string[];
  /** Ids with a document row, whose rows the purge deletes. */
  readonly documentIds: string[];
  /**
   * Every document id the organization's rows name, which the purge frees:
   * its documents, folder metadata ids bound before their document exists,
   * and ids only its manifests or content headers still name.
   */
  readonly freedDocumentIds: string[];
}

async function loadOrganizationBlobIds(input: {
  readonly documentIds: readonly string[];
  readonly executor: DatabaseSession;
  readonly organizationId: string;
}): Promise<string[]> {
  const [headerBlobIds, auditBlobIds, documentBlobIds] = await Promise.all([
    selectStrings(
      input.executor
        .select({ id: blobContentWriteHeaders.blobId })
        .from(blobContentWriteHeaders)
        .where(
          eq(blobContentWriteHeaders.organizationId, input.organizationId),
        ),
    ),
    selectStrings(
      input.executor
        .select({ id: blobAuditObjects.blobId })
        .from(blobAuditObjects)
        .where(
          and(
            eq(blobAuditObjects.organizationId, input.organizationId),
            isNotNull(blobAuditObjects.liveStorageKey),
            isNull(blobAuditObjects.objectDeletedAt),
          ),
        ),
    ),
    loadDocumentBlobIds(input.executor, input.documentIds),
  ]);
  return [...new Set([...headerBlobIds, ...auditBlobIds, ...documentBlobIds])];
}

export async function loadOrganizationRemotePurgeScope(input: {
  readonly executor: DatabaseSession;
  readonly organizationId: string;
}): Promise<OrganizationRemotePurgeScope> {
  const [liveContainerIds, manifestRows] = await Promise.all([
    selectStrings(
      input.executor
        .select({ id: containers.id })
        .from(containers)
        .where(eq(containers.organizationId, input.organizationId)),
    ),
    // DatabaseSession exposes `.select` without `.selectDistinct`; groupBy deduplicates.
    input.executor
      .select({
        objectId: accessManifests.objectId,
        objectKind: accessManifests.objectKind,
      })
      .from(accessManifests)
      .where(
        and(
          eq(accessManifests.organizationId, input.organizationId),
          inArray(accessManifests.objectKind, ["container", "document"]),
        ),
      )
      .groupBy(accessManifests.objectId, accessManifests.objectKind),
  ]);
  const manifestContainerIds: string[] = [];
  const manifestDocumentIds: string[] = [];
  for (const row of manifestRows) {
    if (row.objectKind === "container") manifestContainerIds.push(row.objectId);
    else if (row.objectKind === "document")
      manifestDocumentIds.push(row.objectId);
  }
  const containerIds = [
    ...new Set([...liveContainerIds, ...manifestContainerIds]),
  ];
  const [headerDocumentIds, containerDocumentIds] = await Promise.all([
    selectStrings(
      input.executor
        .select({ id: documentContentWriteHeaders.documentId })
        .from(documentContentWriteHeaders)
        .where(
          eq(documentContentWriteHeaders.organizationId, input.organizationId),
        ),
    ),
    // Only live containers free their metadata document bindings on purge;
    // already-deleted containers keep their retired metadata IDs permanently
    // reserved in container_metadata_documents.
    loadContainerDocumentIds(input.executor, liveContainerIds),
  ]);
  const candidateDocumentIds = [
    ...new Set([
      ...headerDocumentIds,
      ...containerDocumentIds,
      ...manifestDocumentIds,
    ]),
  ];
  const documentIds: string[] = [];
  for (const batch of organizationPurgeBatches(candidateDocumentIds)) {
    documentIds.push(
      ...(await selectStrings(
        input.executor
          .select({ id: documents.id })
          .from(documents)
          .where(inArray(documents.id, batch)),
      )),
    );
  }
  const blobIds = await loadOrganizationBlobIds({
    documentIds,
    executor: input.executor,
    organizationId: input.organizationId,
  });
  return {
    blobIds,
    containerIds,
    liveContainerIds,
    documentIds,
    freedDocumentIds: candidateDocumentIds,
  };
}
