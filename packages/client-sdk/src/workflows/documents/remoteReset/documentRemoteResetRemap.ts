import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportFullHistorySnapshot,
} from "@tearleads/loro";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import {
  type DocumentProjectorRegistryInput,
  readStoredDocumentState,
} from "../../../data/documents/documentKinds";
import { saveDocumentAvatarProjections } from "../../../data/persistence/documents/internal/documentAvatarProjectionRows";
import { deleteDocumentCalendarIndexInTransaction } from "../../../data/persistence/documents/internal/documentCalendarIndexPersistence";
import { deleteDocumentSearchIndexInTransaction } from "../../../data/persistence/documents/internal/documentSearchIndexPersistence";
import { CLEARED_DOCUMENT_SYNC_FAILURE } from "../../../data/persistence/documents/records/documentSyncFailurePersistence";
import { deleteRecordedAttachmentSlotsInTransaction } from "../../../data/persistence/documents/records/recordedAttachmentSlotRepository";
import {
  documentAttachmentBlobProjection,
  documentPendingAttachments,
} from "../../../data/sqlite/schema";
import { documentRecordedAttachmentSlots } from "../../../data/sqlite/schema/documentAttachmentSightingSchema";
import {
  documentAvatarProjection,
  documentProjection,
  documentProjectionText,
} from "../../../data/sqlite/schema/documentProjectionSchema";
import {
  documentHistoryCheckpoints,
  documentHistoryUpdates,
  documents,
} from "../../../data/sqlite/schema/documentRecordSchema";
import {
  remoteResetBatches,
  sqlCaseText,
} from "../../../data/sqlite/sqliteBindBudget";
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

export interface MergedContainerMetadataProjection {
  readonly icon?: string | null | undefined;
  readonly name?: string | undefined;
}

type MergedLoroDocument = Awaited<ReturnType<typeof createDocument>>;

async function loadRecordHistoryBlobs(
  tx: ClientSQLiteTransactionScope,
  appKind: string,
  localId: string,
): Promise<string[]> {
  const [tailRows, checkpointRows] = await Promise.all([
    tx
      .select({ updateData: documentHistoryUpdates.updateData })
      .from(documentHistoryUpdates)
      .where(
        and(
          eq(documentHistoryUpdates.appKind, appKind),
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
          eq(documentHistoryCheckpoints.appKind, appKind),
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

async function persistMergedCheckpoint<TProjection>(input: {
  readonly appKind: string;
  readonly existingLocalId: string;
  readonly now: string;
  readonly oldLocalId: string;
  readonly project: (doc: MergedLoroDocument) => TProjection;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<TProjection | null> {
  const { appKind, existingLocalId, now, oldLocalId, project, tx } = input;
  const oldBlobs = await loadRecordHistoryBlobs(tx, appKind, oldLocalId);
  if (oldBlobs.length === 0) return null;
  const existingBlobs = await loadRecordHistoryBlobs(
    tx,
    appKind,
    existingLocalId,
  );
  const mergedDoc = await createDocument(
    `remote-reset-merge:${appKind}:${existingLocalId}`,
  );
  let snapshot: string;
  let endVersionVector: string;
  let projection: TProjection;
  try {
    importDocumentHistoryTailUpdates(mergedDoc, [
      ...existingBlobs,
      ...oldBlobs,
    ]);
    snapshot = bytesToBase64(exportFullHistorySnapshot(mergedDoc));
    endVersionVector = encodeVersionVector(mergedDoc);
    projection = project(mergedDoc);
  } finally {
    mergedDoc.free();
  }
  await tx
    .insert(documentHistoryCheckpoints)
    .values({
      appKind,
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
    .set({ snapshotEndVersion: endVersionVector, updatedAt: now })
    .where(
      and(
        eq(documents.appKind, appKind),
        eq(documents.localId, existingLocalId),
      ),
    )
    .run();
  return projection;
}

function readMergedContainerMetadata(
  doc: MergedLoroDocument,
): MergedContainerMetadataProjection {
  const metadata = doc.getMap("container");
  const storedName = metadata.get("name");
  const storedIcon = metadata.get("icon");
  return {
    ...(typeof storedName === "string" && storedName.trim().length > 0
      ? { name: storedName }
      : {}),
    ...(typeof storedIcon === "string"
      ? { icon: storedIcon.length > 0 ? storedIcon : null }
      : {}),
  };
}

async function deleteMergedMetadataBatch(
  tx: ClientSQLiteTransactionScope,
  batch: readonly string[],
): Promise<void> {
  for (const table of [
    documentHistoryUpdates,
    documentHistoryCheckpoints,
    documents,
  ] as const) {
    await tx
      .delete(table)
      .where(
        and(
          eq(table.appKind, "container-metadata"),
          inArray(table.localId, batch),
        ),
      )
      .run();
  }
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
  for (const table of [
    documentHistoryCheckpoints,
    documentHistoryUpdates,
  ] as const) {
    await tx
      .update(table)
      .set({ localId: sqlCaseText(table.localId, idEntries) })
      .where(
        and(
          eq(table.appKind, "container-metadata"),
          inArray(table.localId, batch),
        ),
      )
      .run();
  }
}

/**
 * Remaps `container-metadata` rows to their derived replacement container ids,
 * merging durable Loro metadata history into any already-hydrated replacement
 * container before deleting the old rows so `queue ⊆ doc` holds and unsynced
 * local metadata edits survive.
 */
export async function resetMetadataRowsWithReplacement(input: {
  readonly existingReplacementContainerIds?: ReadonlySet<string> | undefined;
  readonly localIds: readonly string[];
  readonly now: string;
  readonly replacementContainerIds: ReadonlyMap<string, string>;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<Map<string, MergedContainerMetadataProjection>> {
  const { now, replacementContainerIds, tx } = input;
  const mergedMetadata = new Map<string, MergedContainerMetadataProjection>();
  const mergedOldIds: string[] = [];
  const remappedIds: string[] = [];
  for (const localId of input.localIds) {
    const targetId = replacementContainerIds.get(localId) ?? localId;
    if (input.existingReplacementContainerIds?.has(targetId)) {
      const projection = await persistMergedCheckpoint({
        appKind: "container-metadata",
        existingLocalId: targetId,
        now,
        oldLocalId: localId,
        project: readMergedContainerMetadata,
        tx,
      });
      if (projection) mergedMetadata.set(targetId, projection);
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
  return mergedMetadata;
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
  for (const table of [
    documentAttachmentBlobProjection,
    documentAvatarProjection,
    documentPendingAttachments,
    documentProjectionText,
    documentProjection,
  ] as const) {
    await tx.delete(table).where(eq(table.localId, oldLocalId)).run();
  }
  for (const table of [
    documentHistoryUpdates,
    documentHistoryCheckpoints,
    documents,
  ] as const) {
    await tx
      .delete(table)
      .where(and(eq(table.appKind, "documents"), eq(table.localId, oldLocalId)))
      .run();
  }
}

async function findExistingReplacementDocumentIds(input: {
  readonly derivedDocumentIds: readonly string[];
  readonly replacementOrganizationId: string;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<Map<string, string>> {
  const existingByDocumentId = new Map<string, string>();
  for (const batch of remoteResetBatches(input.derivedDocumentIds)) {
    const rows = await input.tx
      .select({
        documentId: documents.documentId,
        localId: documents.localId,
        organizationId: documentProjection.organizationId,
      })
      .from(documents)
      .leftJoin(
        documentProjection,
        eq(documentProjection.localId, documents.localId),
      )
      .where(
        and(
          eq(documents.appKind, "documents"),
          inArray(documents.documentId, batch),
        ),
      );
    for (const row of rows) {
      if (!row.documentId) continue;
      if (
        row.organizationId !== null &&
        row.organizationId !== input.replacementOrganizationId
      ) {
        throw new Error(
          `Replacement document id ${row.documentId} collided with another organization`,
        );
      }
      existingByDocumentId.set(row.documentId, row.localId);
    }
  }
  return existingByDocumentId;
}

async function refreshMergedDocumentProjection(input: {
  readonly existingLocalId: string;
  readonly lockedExecSql: ExecSql;
  readonly now: string;
  readonly projected: ReturnType<typeof readStoredDocumentState>;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { existingLocalId, lockedExecSql, now, projected, tx } = input;
  await tx
    .update(documentProjection)
    .set({
      documentKind: projected.documentKind,
      title: projected.title,
      updatedAt: now,
    })
    .where(eq(documentProjection.localId, existingLocalId))
    .run();
  await tx
    .insert(documentProjectionText)
    .values({ localId: existingLocalId, text: projected.text })
    .onConflictDoUpdate({
      target: documentProjectionText.localId,
      set: { text: projected.text },
    })
    .run();
  await saveDocumentAvatarProjections(tx, [
    // The merge rewrites the kind, so a kind without avatars clears the row.
    { avatarSlotId: projected.avatarSlotId ?? null, id: existingLocalId },
  ]);
  // Deleting the search and calendar index rows marks the merged document for
  // re-indexing on the next backfill pass (which uses the host's projectors).
  await deleteDocumentSearchIndexInTransaction(lockedExecSql, existingLocalId);
  await deleteDocumentCalendarIndexInTransaction(
    lockedExecSql,
    existingLocalId,
  );
}

/**
 * When a second owner device already hydrated the replacement document `d'`
 * before running local purge recovery, fold the purged local row's durable
 * history into that already-hydrated row, refresh its local projection, and
 * delete the duplicate old row so queued republish updates land on the
 * existing remote document without creating duplicate rows in `documents`.
 */
export async function mergePreHydratedReplacementDocuments(input: {
  readonly documentProjectors?: DocumentProjectorRegistryInput | undefined;
  readonly documentRecoveryIds: ReadonlyMap<string, string>;
  readonly lockedExecSql: ExecSql;
  readonly now: string;
  readonly replacementOrganizationId: string;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<Map<string, string>> {
  const mergedTargets = new Map<string, string>();
  const derivedDocumentIds = [...new Set(input.documentRecoveryIds.values())];
  if (derivedDocumentIds.length === 0) return mergedTargets;

  const existingByDocumentId = await findExistingReplacementDocumentIds({
    derivedDocumentIds,
    replacementOrganizationId: input.replacementOrganizationId,
    tx: input.tx,
  });
  for (const [oldLocalId, targetDocumentId] of input.documentRecoveryIds) {
    const existingLocalId = existingByDocumentId.get(targetDocumentId);
    if (!existingLocalId || existingLocalId === oldLocalId) continue;

    const projected = await persistMergedCheckpoint({
      appKind: "documents",
      existingLocalId,
      now: input.now,
      oldLocalId,
      project: (doc) => readStoredDocumentState(doc, input.documentProjectors),
      tx: input.tx,
    });
    if (projected) {
      await refreshMergedDocumentProjection({
        existingLocalId,
        lockedExecSql: input.lockedExecSql,
        now: input.now,
        projected,
        tx: input.tx,
      });
    }
    await deleteFoldedOldDocumentRows({
      lockedExecSql: input.lockedExecSql,
      oldLocalId,
      tx: input.tx,
    });
    mergedTargets.set(oldLocalId, existingLocalId);
  }
  return mergedTargets;
}

/**
 * Moves archived canonical self-contact rows off `self_contact_v1_*` onto
 * their derived replacement id so the replacement organization's fresh
 * Contacts container can select or create the canonical personal Me stream.
 */
export async function remapArchivedCanonicalDocumentLocalIds(input: {
  readonly documentLocalIdRemaps: ReadonlyMap<string, string>;
  readonly lockedExecSql: ExecSql;
  readonly mergedDocumentTargets?: ReadonlyMap<string, string> | undefined;
  readonly tx: ClientSQLiteTransactionScope;
}): Promise<Map<string, string>> {
  const effectiveTargets = new Map(input.mergedDocumentTargets);
  const { lockedExecSql, tx } = input;
  for (const [oldLocalId, nextLocalId] of input.documentLocalIdRemaps) {
    if (effectiveTargets.has(oldLocalId) || oldLocalId === nextLocalId) {
      continue;
    }
    await deleteDocumentSearchIndexInTransaction(lockedExecSql, oldLocalId);
    await deleteDocumentCalendarIndexInTransaction(lockedExecSql, oldLocalId);
    for (const table of [
      documents,
      documentHistoryCheckpoints,
      documentHistoryUpdates,
      documentRecordedAttachmentSlots,
    ] as const) {
      await tx
        .update(table)
        .set({ localId: nextLocalId })
        .where(
          and(eq(table.appKind, "documents"), eq(table.localId, oldLocalId)),
        )
        .run();
    }
    for (const table of [
      documentProjection,
      documentProjectionText,
      documentAvatarProjection,
      documentAttachmentBlobProjection,
      documentPendingAttachments,
    ] as const) {
      await tx
        .update(table)
        .set({ localId: nextLocalId })
        .where(eq(table.localId, oldLocalId))
        .run();
    }
    effectiveTargets.set(oldLocalId, nextLocalId);
  }
  return effectiveTargets;
}
