import { and, eq, inArray, or, sql } from "drizzle-orm";
import { deleteDocumentStagedBaselineUploadsInTransaction } from "../../../data/persistence/documents/records/documentBaselineStagePersistence";
import {
  queuedUpdateRow,
  unqueueDocumentScopesInTransaction,
} from "../../../data/persistence/documents/records/documentPendingUpdatePersistence";
import { clearDocumentSyncVerdictsInTransaction } from "../../../data/persistence/documents/records/documentSyncVerdictPersistence";
import {
  documentAttachmentBlobProjection,
  documentPendingAttachments,
} from "../../../data/sqlite/schema";
import { documentListingRevalidations } from "../../../data/sqlite/schema/documentListingRevalidationSchema";
import { documentProjection } from "../../../data/sqlite/schema/documentProjectionSchema";
import {
  documentHistoryUpdates,
  documents,
} from "../../../data/sqlite/schema/documentRecordSchema";
import {
  remoteResetBatches,
  sqlCaseNullableText,
} from "../../../data/sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../../data/sqlite/sqlitePersistenceRuntime";
import {
  type MergedContainerMetadataProjection,
  RESET_DOCUMENT_BASE_FIELDS,
  resetMetadataRowsWithReplacement,
} from "./documentRemoteResetRemap";
import { clearResetPendingAttachments } from "./remoteResetAttachments";
import type {
  ResetAttachmentUpload,
  ResetDocumentScope,
  ResetDocumentUpdate,
} from "./remoteResetPlans";

// Document Store's part of a remote reset. The sync remote reset calls these in
// one transaction: it forgets what the server held for the organization's
// documents, strips their server identity, and queues their local history and
// attachments to be published again.
export { clearDocumentDiscoveryEvidenceOnRemoteReset } from "../../../data/persistence/documents/documentDiscoveryReset";
export {
  mergePreHydratedReplacementDocuments,
  remapArchivedCanonicalDocumentLocalIds,
} from "./documentRemoteResetRemap";
export {
  buildResetPlans,
  type ResetAttachmentUpload,
  type ResetDocumentUpdate,
} from "./remoteResetPlans";

export interface DocumentRemoteResetReplacementIds {
  readonly containerIds: ReadonlyMap<string, string>;
  readonly documentRecoveryIds: ReadonlyMap<string, string>;
}

export interface ResetDocumentRow extends ResetDocumentScope {
  readonly documentId: string | null;
  readonly recoveryDocumentId: string | null;
}

interface DocumentPlacementRow {
  readonly containerId: string;
  readonly documentId: string;
}

/**
 * The documents a reset covers: metadata documents of its folders, documents
 * projected into the organization or its folders, and documents placed in them.
 */
export async function loadDocumentResetScope(input: {
  containerIds: readonly string[];
  organizationId: string;
  placementRows: readonly DocumentPlacementRow[];
  tx: ClientSQLiteTransactionScope;
}): Promise<{
  documentLocalIds: string[];
  documentProjectionContainers: ReadonlyMap<string, string | null>;
  documentRows: ResetDocumentRow[];
  oldDocumentIds: string[];
}> {
  const { organizationId, tx } = input;
  const containerIdSet = new Set(input.containerIds);
  const [allDocuments, projectionRows] = await Promise.all([
    tx
      .select({
        appKind: documents.appKind,
        documentId: documents.documentId,
        localId: documents.localId,
        recoveryDocumentId: documents.recoveryDocumentId,
      })
      .from(documents),
    tx.select().from(documentProjection),
  ]);
  const linkedDocumentIds = new Set(
    input.placementRows
      .filter((row) => containerIdSet.has(row.containerId))
      .map((row) => row.documentId),
  );
  const projectedLocalIds = new Set(
    projectionRows
      .filter(
        (row) =>
          (row.containerId !== null && containerIdSet.has(row.containerId)) ||
          row.organizationId === organizationId ||
          (row.documentId !== null && linkedDocumentIds.has(row.documentId)),
      )
      .flatMap((row) => (row.localId ? [row.localId] : [])),
  );
  const documentRows = allDocuments.filter(
    (row) =>
      (row.appKind === "container-metadata" &&
        containerIdSet.has(row.localId)) ||
      (row.appKind === "documents" && projectedLocalIds.has(row.localId)) ||
      (row.documentId !== null && linkedDocumentIds.has(row.documentId)),
  );
  const documentLocalIds = [
    ...new Set(
      documentRows
        .filter((row) => row.appKind === "documents")
        .map((row) => row.localId),
    ),
  ];
  const documentLocalIdSet = new Set(documentLocalIds);
  const documentProjectionContainers = new Map<string, string | null>();
  for (const row of projectionRows) {
    if (row.localId && documentLocalIdSet.has(row.localId)) {
      documentProjectionContainers.set(row.localId, row.containerId);
    }
  }
  return {
    documentLocalIds,
    documentProjectionContainers,
    documentRows,
    oldDocumentIds: [
      ...new Set(
        documentRows.flatMap((row) => (row.documentId ? [row.documentId] : [])),
      ),
    ],
  };
}

/** Clears pending attachments (keeping re-queued bytes), sync verdicts, and queued updates. */
export async function clearDocumentRowsForRemoteReset(input: {
  attachmentUploads: readonly ResetAttachmentUpload[];
  documentLocalIds: readonly string[];
  documentRows: readonly ResetDocumentRow[];
  oldDocumentIds: readonly string[];
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { tx } = input;
  await clearResetPendingAttachments({
    attachmentUploads: input.attachmentUploads,
    documentLocalIds: input.documentLocalIds,
    tx,
  });
  // Sync failures clear with the document columns in resetDocumentServerIdentity.
  for (const documentBatch of remoteResetBatches(input.documentRows)) {
    await unqueueDocumentScopesInTransaction(tx, documentBatch);
  }
  const localIdsByAppKind = new Map<string, string[]>();
  for (const row of input.documentRows) {
    const localIds = localIdsByAppKind.get(row.appKind);
    if (localIds) localIds.push(row.localId);
    else localIdsByAppKind.set(row.appKind, [row.localId]);
  }
  for (const [appKind, localIds] of localIdsByAppKind) {
    await clearDocumentSyncVerdictsInTransaction(tx, appKind, localIds);
  }
  for (const localIdBatch of remoteResetBatches(input.documentLocalIds)) {
    await tx
      .delete(documentListingRevalidations)
      .where(inArray(documentListingRevalidations.localId, localIdBatch))
      .run();
  }
  const stagedDocumentIds = [
    ...new Set([
      ...input.oldDocumentIds,
      ...input.documentRows.flatMap((row) =>
        row.recoveryDocumentId ? [row.recoveryDocumentId] : [],
      ),
    ]),
  ];
  await deleteDocumentStagedBaselineUploadsInTransaction(tx, stagedDocumentIds);
}

/**
 * Drops each document's server id, keys, manifest, and sync position, keeping
 * either its existing recovery id (same-org reset) or its freshly derived
 * replacement id (purge replacement), and moves its projection to
 * `organizationId`. What the server was seen to commit goes with them: the
 * reset queues the whole history as unsent, so none of it counts as committed
 * on the replacement.
 */
function groupResetDocumentLocalIdsByAppKind(
  documentRows: readonly ResetDocumentRow[],
  mergedDocumentTargets: ReadonlyMap<string, string> | undefined,
): Map<string, string[]> {
  const localIdsByAppKind = new Map<string, string[]>();
  for (const row of documentRows) {
    if (
      row.appKind === "documents" &&
      mergedDocumentTargets?.has(row.localId)
    ) {
      continue;
    }
    const localIds = localIdsByAppKind.get(row.appKind);
    if (localIds) localIds.push(row.localId);
    else localIdsByAppKind.set(row.appKind, [row.localId]);
  }
  return localIdsByAppKind;
}

async function resetDocumentProjectionsForRemoteReset(input: {
  documentLocalIds: readonly string[];
  documentProjectionContainers?: ReadonlyMap<string, string | null> | undefined;
  mergedDocumentTargets?: ReadonlyMap<string, string> | undefined;
  organizationId: string;
  replacementContainerIds?: ReadonlyMap<string, string> | undefined;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const remainingDocumentLocalIds = input.documentLocalIds.filter(
    (localId) => !input.mergedDocumentTargets?.has(localId),
  );
  for (const localIdBatch of remoteResetBatches(remainingDocumentLocalIds)) {
    const containerIdUpdate = input.replacementContainerIds
      ? {
          containerId: sqlCaseNullableText(
            documentProjection.localId,
            localIdBatch.map((localId) => {
              const oldContainerId =
                input.documentProjectionContainers?.get(localId) ?? null;
              return [
                localId,
                oldContainerId === null
                  ? null
                  : (input.replacementContainerIds?.get(oldContainerId) ??
                    oldContainerId),
              ] as const;
            }),
          ),
        }
      : {};
    await input.tx
      .update(documentProjection)
      .set({
        ...containerIdUpdate,
        documentId: null,
        organizationId: input.organizationId,
      })
      .where(inArray(documentProjection.localId, localIdBatch))
      .run();
  }
}

export async function resetDocumentServerIdentity(input: {
  documentLocalIds: readonly string[];
  documentProjectionContainers?: ReadonlyMap<string, string | null> | undefined;
  documentRows: readonly ResetDocumentRow[];
  existingReplacementContainerIds?: ReadonlySet<string> | undefined;
  mergedDocumentTargets?: ReadonlyMap<string, string> | undefined;
  now: string;
  organizationId: string;
  replacementIds?: DocumentRemoteResetReplacementIds | undefined;
  tx: ClientSQLiteTransactionScope;
}): Promise<ReadonlyMap<string, MergedContainerMetadataProjection>> {
  const { now, replacementIds, tx } = input;
  const localIdsByAppKind = groupResetDocumentLocalIdsByAppKind(
    input.documentRows,
    input.mergedDocumentTargets,
  );
  let mergedContainerMetadata: ReadonlyMap<
    string,
    MergedContainerMetadataProjection
  > = new Map();
  for (const [appKind, localIds] of localIdsByAppKind) {
    if (replacementIds && appKind === "container-metadata") {
      mergedContainerMetadata = await resetMetadataRowsWithReplacement({
        existingReplacementContainerIds: input.existingReplacementContainerIds,
        localIds,
        now,
        replacementContainerIds: replacementIds.containerIds,
        tx,
      });
      continue;
    }
    for (const localIdBatch of remoteResetBatches(localIds)) {
      const recoveryDocumentId =
        replacementIds && appKind === "documents"
          ? sqlCaseNullableText(
              documents.localId,
              localIdBatch.map((localId) => [
                localId,
                replacementIds.documentRecoveryIds.get(localId) ?? null,
              ]),
            )
          : sql`coalesce(${documents.documentId}, ${documents.recoveryDocumentId})`;
      await tx
        .update(documents)
        .set({
          ...RESET_DOCUMENT_BASE_FIELDS,
          recoveryDocumentId,
          updatedAt: now,
        })
        .where(
          and(
            eq(documents.appKind, appKind),
            inArray(documents.localId, localIdBatch),
          ),
        )
        .run();
    }
  }
  await resetDocumentProjectionsForRemoteReset({
    documentLocalIds: input.documentLocalIds,
    documentProjectionContainers: input.documentProjectionContainers,
    mergedDocumentTargets: input.mergedDocumentTargets,
    organizationId: input.organizationId,
    replacementContainerIds: replacementIds?.containerIds,
    tx,
  });
  return mergedContainerMetadata;
}

/** Queues each document's rebuilt local history as ordered outbox segments. */
export async function queueDocumentRepublishForRemoteReset(input: {
  documentUpdates: readonly ResetDocumentUpdate[];
  mergedDocumentTargets?: ReadonlyMap<string, string> | undefined;
  now: string;
  replacementContainerIds?: ReadonlyMap<string, string> | undefined;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const mappedUpdates = input.documentUpdates.map((update) => {
    if (update.appKind === "container-metadata") {
      const targetId = input.replacementContainerIds?.get(update.localId);
      return targetId ? { ...update, localId: targetId } : update;
    }
    if (update.appKind === "documents") {
      const mergedTargetId = input.mergedDocumentTargets?.get(update.localId);
      return mergedTargetId ? { ...update, localId: mergedTargetId } : update;
    }
    return update;
  });
  for (const updateBatch of remoteResetBatches(mappedUpdates)) {
    await input.tx
      .insert(documentHistoryUpdates)
      .values(
        updateBatch.map((update) =>
          queuedUpdateRow({
            createdAt: input.now,
            origin: "outbox",
            pendingUpdate: update,
            scope: update,
            updateId: crypto.randomUUID(),
          }),
        ),
      )
      .run();
  }
}

/** Queues the attachments the documents still advertise for upload. */
export async function queueAttachmentReuploadsForRemoteReset(input: {
  attachmentUploads: readonly ResetAttachmentUpload[];
  mergedDocumentTargets?: ReadonlyMap<string, string> | undefined;
  now: string;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const mappedAttachments = input.attachmentUploads.map((attachment) => {
    const mergedTargetId = input.mergedDocumentTargets?.get(attachment.localId);
    return mergedTargetId
      ? { ...attachment, localId: mergedTargetId }
      : attachment;
  });
  for (const attachmentBatch of remoteResetBatches(mappedAttachments)) {
    await input.tx
      .insert(documentPendingAttachments)
      .values(
        attachmentBatch.map((attachment) => ({
          ...attachment,
          createdAt: input.now,
        })),
      )
      .onConflictDoNothing()
      .run();
    await input.tx
      .delete(documentAttachmentBlobProjection)
      .where(
        or(
          ...attachmentBatch.map((attachment) =>
            and(
              eq(documentAttachmentBlobProjection.localId, attachment.localId),
              eq(documentAttachmentBlobProjection.slotId, attachment.slotId),
            ),
          ),
        ),
      )
      .run();
  }
}
