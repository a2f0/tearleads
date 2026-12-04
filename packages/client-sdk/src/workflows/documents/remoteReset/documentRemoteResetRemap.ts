import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { and, eq, inArray, ne, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { deleteDocumentCalendarIndexInTransaction } from "../../../data/persistence/documents/internal/documentCalendarIndexPersistence";
import { deleteDocumentSearchIndexInTransaction } from "../../../data/persistence/documents/internal/documentSearchIndexPersistence";
import { CLEARED_DOCUMENT_SYNC_FAILURE } from "../../../data/persistence/documents/records/documentSyncFailurePersistence";
import { deleteRecordedAttachmentSlotsInTransaction } from "../../../data/persistence/documents/records/recordedAttachmentSlotRepository";
import {
  documentAttachmentBlobProjection,
  documentPendingAttachments,
} from "../../../data/sqlite/schema";
import {
  documentProjection,
  documentProjectionText,
} from "../../../data/sqlite/schema/documentProjectionSchema";
import {
  documentHistoryCheckpoints,
  documentHistoryUpdates,
  documents,
} from "../../../data/sqlite/schema/documentRecordSchema";
import { remoteResetBatches } from "../../../data/sqlite/sqliteBindBudget";
import type { ClientSQLiteTransactionScope } from "../../../data/sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { importDocumentHistoryTailUpdates } from "../historyContent";

export const RESET_DOCUMENT_BASE_FIELDS = {
  accessEpoch: 1,
  accessStateHash: null,
  committedVersion: null,
  contentKeyBundle: null,
  documentId: null,
  documentKekTargets: null,
  documentManifestBundle: null,
  lastCommitLsn: null,
  pullContinuation: null,
  ...CLEARED_DOCUMENT_SYNC_FAILURE,
} as const;

async function deleteMergedMetadataBatch(
  tx: ClientSQLiteTransactionScope,
  batch: readonly string[],
): Promise<void> {
  await tx
    .delete(documentHistoryUpdates)
    .where(
      and(
        eq(documentHistoryUpdates.appKind, "container-metadata"),
        inArray(documentHistoryUpdates.localId, batch),
      ),
    )
    .run();
  await tx
    .delete(documentHistoryCheckpoints)
    .where(
      and(
        eq(documentHistoryCheckpoints.appKind, "container-metadata"),
        inArray(documentHistoryCheckpoints.localId, batch),
      ),
    )
    .run();
  await tx
    .delete(documents)
    .where(
      and(
        eq(documents.appKind, "container-metadata"),
        inArray(documents.localId, batch),
      ),
    )
    .run();
}

async function remapMetadataBatch(input: {
  readonly batch: readonly string[];
  readonly now: string;
  readonly replacementContainerIds: ReadonlyMap<string, string>;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { batch, now, replacementContainerIds, tx } = input;
  const idEntries = batch.map(
    (localId) =>
      [localId, replacementContainerIds.get(localId) ?? localId] as const,
  );
  await tx
    .update(documents)
    .set({
      ...RESET_DOCUMENT_BASE_FIELDS,
      localId: sqlCaseText(documents.localId, idEntries),
      recoveryDocumentId: sqlCaseText(documents.localId, idEntries),
      updatedAt: now,
    })
    .where(
      and(
        eq(documents.appKind, "container-metadata"),
        inArray(documents.localId, batch),
      ),
    )
    .run();
  await tx
    .update(documentHistoryCheckpoints)
    .set({
      localId: sqlCaseText(documentHistoryCheckpoints.localId, idEntries),
    })
    .where(
      and(
        eq(documentHistoryCheckpoints.appKind, "container-metadata"),
        inArray(documentHistoryCheckpoints.localId, batch),
      ),
    )
    .run();
  await tx
    .update(documentHistoryUpdates)
    .set({
      localId: sqlCaseText(documentHistoryUpdates.localId, idEntries),
    })
    .where(
      and(
        eq(documentHistoryUpdates.appKind, "container-metadata"),
        inArray(documentHistoryUpdates.localId, batch),
      ),
    )
    .run();
}

export async function resetMetadataRowsWithReplacement(input: {
  readonly existingReplacementContainerIds?: ReadonlySet<string> | undefined;
  readonly localIds: readonly string[];
  readonly now: string;
  readonly replacementContainerIds: ReadonlyMap<string, string>;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { now, replacementContainerIds, tx } = input;
  const mergedOldIds: string[] = [];
  const remappedIds: string[] = [];
  for (const localId of input.localIds) {
    const targetId = replacementContainerIds.get(localId) ?? localId;
    if (input.existingReplacementContainerIds?.has(targetId)) {
      mergedOldIds.push(localId);
    } else {
      remappedIds.push(localId);
    }
  }
  for (const batch of remoteResetBatches(mergedOldIds)) {
    await deleteMergedMetadataBatch(tx, batch);
  }
  for (const batch of remoteResetBatches(remappedIds)) {
    await remapMetadataBatch({ batch, now, replacementContainerIds, tx });
  }
}

function sqlCaseText(
  column: SQLiteColumn,
  entries: readonly (readonly [string, string])[],
): SQL {
  const parts: SQL[] = [sql`CASE ${column}`];
  for (const [whenValue, thenValue] of entries) {
    parts.push(sql` WHEN ${whenValue} THEN ${thenValue}`);
  }
  parts.push(sql` ELSE ${column} END`);
  return sql.join(parts, sql.raw(""));
}

export function sqlCaseNullableText(
  column: SQLiteColumn,
  entries: readonly (readonly [string, string | null])[],
): SQL {
  const parts: SQL[] = [sql`CASE ${column}`];
  for (const [whenValue, thenValue] of entries) {
    if (thenValue === null) {
      parts.push(sql` WHEN ${whenValue} THEN NULL`);
    } else {
      parts.push(sql` WHEN ${whenValue} THEN ${thenValue}`);
    }
  }
  parts.push(sql` ELSE NULL END`);
  return sql.join(parts, sql.raw(""));
}

async function loadDocumentHistoryBlobs(
  tx: ClientSQLiteTransactionScope,
  localId: string,
): Promise<string[]> {
  const [tailRows, checkpointRows] = await Promise.all([
    tx
      .select({ updateData: documentHistoryUpdates.updateData })
      .from(documentHistoryUpdates)
      .where(
        and(
          eq(documentHistoryUpdates.appKind, "documents"),
          eq(documentHistoryUpdates.localId, localId),
          ne(documentHistoryUpdates.origin, "outbox"),
        ),
      )
      .orderBy(sql`rowid`),
    tx
      .select({ snapshot: documentHistoryCheckpoints.snapshot })
      .from(documentHistoryCheckpoints)
      .where(
        and(
          eq(documentHistoryCheckpoints.appKind, "documents"),
          eq(documentHistoryCheckpoints.localId, localId),
        ),
      )
      .limit(1),
  ]);
  return [
    ...(checkpointRows[0] ? [checkpointRows[0].snapshot] : []),
    ...tailRows.map((row) => row.updateData),
  ].filter((blob) => blob.length > 0);
}

async function deleteFoldedOldDocumentRows(input: {
  readonly lockedExecSql: ExecSql;
  readonly oldLocalId: string;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { lockedExecSql, oldLocalId, tx } = input;
  await deleteDocumentCalendarIndexInTransaction(lockedExecSql, oldLocalId);
  await deleteDocumentSearchIndexInTransaction(lockedExecSql, oldLocalId);
  await deleteRecordedAttachmentSlotsInTransaction(tx, "documents", [
    oldLocalId,
  ]);
  await tx
    .delete(documentAttachmentBlobProjection)
    .where(eq(documentAttachmentBlobProjection.localId, oldLocalId))
    .run();
  await tx
    .delete(documentPendingAttachments)
    .where(eq(documentPendingAttachments.localId, oldLocalId))
    .run();
  await tx
    .delete(documentProjectionText)
    .where(eq(documentProjectionText.localId, oldLocalId))
    .run();
  await tx
    .delete(documentProjection)
    .where(eq(documentProjection.localId, oldLocalId))
    .run();
  await tx
    .delete(documentHistoryUpdates)
    .where(
      and(
        eq(documentHistoryUpdates.appKind, "documents"),
        eq(documentHistoryUpdates.localId, oldLocalId),
      ),
    )
    .run();
  await tx
    .delete(documentHistoryCheckpoints)
    .where(
      and(
        eq(documentHistoryCheckpoints.appKind, "documents"),
        eq(documentHistoryCheckpoints.localId, oldLocalId),
      ),
    )
    .run();
  await tx
    .delete(documents)
    .where(
      and(
        eq(documents.appKind, "documents"),
        eq(documents.localId, oldLocalId),
      ),
    )
    .run();
}

async function findExistingReplacementDocumentIds(
  tx: ClientSQLiteTransactionScope,
  derivedDocumentIds: readonly string[],
): Promise<Map<string, string>> {
  const existingByDocumentId = new Map<string, string>();
  for (const batch of remoteResetBatches(derivedDocumentIds)) {
    const rows = await tx
      .select({
        documentId: documents.documentId,
        localId: documents.localId,
      })
      .from(documents)
      .where(
        and(
          eq(documents.appKind, "documents"),
          inArray(documents.documentId, batch),
        ),
      );
    for (const row of rows) {
      if (row.documentId) {
        existingByDocumentId.set(row.documentId, row.localId);
      }
    }
  }
  return existingByDocumentId;
}

async function mergeHistoryIntoExistingDocument(input: {
  readonly existingLocalId: string;
  readonly now: string;
  readonly oldLocalId: string;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { existingLocalId, now, oldLocalId, tx } = input;
  const existingBlobs = await loadDocumentHistoryBlobs(tx, existingLocalId);
  const oldBlobs = await loadDocumentHistoryBlobs(tx, oldLocalId);
  if (oldBlobs.length === 0) return;

  const mergedDoc = await createDocument(
    `remote-reset-merge:${existingLocalId}`,
  );
  let snapshot: string;
  let endVersionVector: string;
  try {
    importDocumentHistoryTailUpdates(mergedDoc, [
      ...existingBlobs,
      ...oldBlobs,
    ]);
    snapshot = bytesToBase64(exportFullHistorySnapshot(mergedDoc));
    endVersionVector = encodeVersionVector(mergedDoc);
  } finally {
    mergedDoc.free();
  }
  await tx
    .insert(documentHistoryCheckpoints)
    .values({
      appKind: "documents",
      localId: existingLocalId,
      snapshot,
      endVersionVector,
      revision: crypto.randomUUID(),
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [
        documentHistoryCheckpoints.appKind,
        documentHistoryCheckpoints.localId,
      ],
      set: {
        snapshot,
        endVersionVector,
        revision: crypto.randomUUID(),
        updatedAt: now,
      },
    })
    .run();
  await tx
    .update(documents)
    .set({
      snapshotEndVersion: endVersionVector,
      updatedAt: now,
    })
    .where(
      and(
        eq(documents.appKind, "documents"),
        eq(documents.localId, existingLocalId),
      ),
    )
    .run();
}

/**
 * When a second owner device already hydrated the replacement document `d'`
 * before running local purge recovery, fold the purged local row's durable
 * history into that already-hydrated row and delete the duplicate old row so
 * queued republish updates land on the existing remote document without
 * creating duplicate rows in `documents`.
 */
export async function mergePreHydratedReplacementDocuments(input: {
  readonly documentRecoveryIds: ReadonlyMap<string, string>;
  readonly lockedExecSql: ExecSql;
  readonly now: string;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<Map<string, string>> {
  const mergedTargets = new Map<string, string>();
  const derivedDocumentIds = [...new Set(input.documentRecoveryIds.values())];
  if (derivedDocumentIds.length === 0) return mergedTargets;

  const existingByDocumentId = await findExistingReplacementDocumentIds(
    input.tx,
    derivedDocumentIds,
  );
  for (const [oldLocalId, targetDocumentId] of input.documentRecoveryIds) {
    const existingLocalId = existingByDocumentId.get(targetDocumentId);
    if (!existingLocalId || existingLocalId === oldLocalId) continue;

    await mergeHistoryIntoExistingDocument({
      existingLocalId,
      now: input.now,
      oldLocalId,
      tx: input.tx,
    });
    await deleteFoldedOldDocumentRows({
      lockedExecSql: input.lockedExecSql,
      oldLocalId,
      tx: input.tx,
    });
    mergedTargets.set(oldLocalId, existingLocalId);
  }
  return mergedTargets;
}
