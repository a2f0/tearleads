import { and, eq, ne } from "drizzle-orm";
import {
  DOCUMENTS_APP_KIND,
  REMOTELY_PURGED_BACKUP_PRESERVED_MESSAGE,
} from "../../../documents/documentConstants";
import {
  documentAttachmentBlobProjection,
  documentPendingAttachments,
  documentPlacementIntentTables,
} from "../../../sqlite/schema";
import {
  documentAvatarProjection,
  documentProjection,
  documentProjectionText,
} from "../../../sqlite/schema/documentProjectionSchema";
import { documents } from "../../../sqlite/schema/documentRecordSchema";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../../sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  ensureSqlTables,
  runSerializedSqlMutation,
} from "../../../sqlite/sqlSchema";
import type {
  DocumentPlacementCleanup,
  SettleVerifiedRemotePurgeOutcome,
} from "../documentDeletionPort";
import { DocumentRecordRepository } from "../records";
import { hasQueuedDocumentUpdates } from "../records/documentPendingUpdatePersistence";
import type { StoredDocumentRecord } from "../types";
import { deleteDocumentCalendarIndexInTransaction } from "./documentCalendarIndexPersistence";
import { sameCanonicalDocumentSecurityIdentity } from "./documentRecordIdentity";
import { getDocumentScope } from "./documentRows";
import { deleteDocumentSearchIndexInTransaction } from "./documentSearchIndexPersistence";
import { queueDocumentAttachmentBlobReclaims } from "./orphanSideRows";

export async function deleteStoredDocumentRows(input: {
  deleteDocumentPlacements: DocumentPlacementCleanup;
  existingDocumentId: string | null;
  localId: string;
  lockedExecSql: ExecSql;
  tx: ClientSQLiteTransactionScope;
}): Promise<void> {
  const { existingDocumentId, localId, lockedExecSql, tx } = input;
  await queueDocumentAttachmentBlobReclaims({
    localWhere: eq(documentAttachmentBlobProjection.localId, localId),
    pendingWhere: eq(documentPendingAttachments.localId, localId),
    tx,
  });
  await tx
    .delete(documentProjection)
    .where(eq(documentProjection.localId, localId))
    .run();
  await tx
    .delete(documentProjectionText)
    .where(eq(documentProjectionText.localId, localId))
    .run();
  await tx
    .delete(documentAvatarProjection)
    .where(eq(documentAvatarProjection.localId, localId))
    .run();
  await deleteDocumentCalendarIndexInTransaction(lockedExecSql, localId);
  await deleteDocumentSearchIndexInTransaction(lockedExecSql, localId);
  await tx
    .delete(documentPendingAttachments)
    .where(eq(documentPendingAttachments.localId, localId))
    .run();
  await tx
    .delete(documentAttachmentBlobProjection)
    .where(eq(documentAttachmentBlobProjection.localId, localId))
    .run();
  if (existingDocumentId) {
    await input.deleteDocumentPlacements(tx, existingDocumentId);
  }
  const scope = getDocumentScope(localId);
  const records = new DocumentRecordRepository(lockedExecSql);
  await records.deleteDocumentHistory(scope);
  await records.clearDocumentSyncFailure(scope);
  await records.deleteDocumentRecord(scope);
}

async function ensureDocumentDeletionTables(execSql: ExecSql): Promise<void> {
  // Move intents live in tables that document-only callers may not have
  // initialized yet.
  await ensureSqlTables(execSql, documentPlacementIntentTables);
}

async function hasAnotherDocumentAlias(input: {
  documentId: string;
  localId: string;
  tx: ClientSQLiteTransactionScope;
}): Promise<boolean> {
  const rows = await input.tx
    .select({ localId: documents.localId })
    .from(documents)
    .where(
      and(
        eq(documents.appKind, DOCUMENTS_APP_KIND),
        eq(documents.documentId, input.documentId),
        ne(documents.localId, input.localId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

export async function deleteStoredDocument(
  execSql: ExecSql,
  localId: string,
  deleteDocumentPlacements: DocumentPlacementCleanup,
): Promise<void> {
  await runSerializedSqlMutation(execSql, async (lockedExecSql) => {
    await ensureDocumentDeletionTables(lockedExecSql);
    await getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async (tx) => {
        const existingDocument = await new DocumentRecordRepository(
          lockedExecSql,
        ).loadDocumentRecord({
          appKind: DOCUMENTS_APP_KIND,
          localId,
        });
        await deleteStoredDocumentRows({
          deleteDocumentPlacements,
          existingDocumentId: existingDocument?.documentId ?? null,
          localId,
          lockedExecSql,
          tx,
        });
      },
      { behavior: "immediate" },
    );
  });
}

export async function deleteStoredDocumentIfMatches(
  execSql: ExecSql,
  expectedRecord: StoredDocumentRecord,
  deleteClientProjection: (transactionExecSql: ExecSql) => Promise<void>,
  deleteDocumentPlacements: DocumentPlacementCleanup,
): Promise<boolean> {
  return runSerializedSqlMutation(execSql, async (lockedExecSql) => {
    await ensureDocumentDeletionTables(lockedExecSql);
    return getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async (tx) => {
        const existingDocument = await new DocumentRecordRepository(
          lockedExecSql,
        ).loadDocumentRecord({
          appKind: DOCUMENTS_APP_KIND,
          localId: expectedRecord.id,
        });
        if (
          !existingDocument ||
          !sameCanonicalDocumentSecurityIdentity(
            existingDocument,
            expectedRecord,
          )
        ) {
          return false;
        }
        const [placement] = await tx
          .select({ containerId: documentProjection.containerId })
          .from(documentProjection)
          .where(eq(documentProjection.localId, expectedRecord.id))
          .limit(1);
        if ((placement?.containerId ?? null) !== expectedRecord.containerId)
          return false;
        if (
          existingDocument.documentId &&
          (await hasAnotherDocumentAlias({
            documentId: existingDocument.documentId,
            localId: expectedRecord.id,
            tx,
          }))
        ) {
          return false;
        }
        await deleteStoredDocumentRows({
          deleteDocumentPlacements,
          existingDocumentId: existingDocument.documentId ?? null,
          localId: expectedRecord.id,
          lockedExecSql,
          tx,
        });
        await deleteClientProjection(lockedExecSql);
        return true;
      },
      { behavior: "immediate" },
    );
  });
}

const REMOTELY_PURGED_PRESERVED_MESSAGE =
  "This document was permanently deleted remotely. Your offline edits were kept on this device.";

async function hasUnsyncedLocalDocumentWork(input: {
  existingDocument: {
    pendingBaseVersion?: string | null | undefined;
    snapshotEndVersion: string;
  };
  localId: string;
  tx: ClientSQLiteTransactionScope;
}): Promise<boolean> {
  if (
    input.existingDocument.pendingBaseVersion &&
    input.existingDocument.pendingBaseVersion.length > 0 &&
    input.existingDocument.snapshotEndVersion.length > 0 &&
    input.existingDocument.pendingBaseVersion !==
      input.existingDocument.snapshotEndVersion
  ) {
    return true;
  }
  if (
    await hasQueuedDocumentUpdates(input.tx, getDocumentScope(input.localId))
  ) {
    return true;
  }
  const pendingAttachmentRows = await input.tx
    .select({ localId: documentPendingAttachments.localId })
    .from(documentPendingAttachments)
    .where(eq(documentPendingAttachments.localId, input.localId))
    .limit(1);
  return pendingAttachmentRows.length > 0;
}

async function loadMatchedDocumentForRemotePurge(input: {
  expectedRecord: StoredDocumentRecord;
  lockedExecSql: ExecSql;
  tx: ClientSQLiteTransactionScope;
}) {
  const existingDocument = await new DocumentRecordRepository(
    input.lockedExecSql,
  ).loadDocumentRecord({
    appKind: DOCUMENTS_APP_KIND,
    localId: input.expectedRecord.id,
  });
  if (
    !existingDocument ||
    !sameCanonicalDocumentSecurityIdentity(
      existingDocument,
      input.expectedRecord,
    )
  ) {
    return null;
  }
  const [placement] = await input.tx
    .select({ containerId: documentProjection.containerId })
    .from(documentProjection)
    .where(eq(documentProjection.localId, input.expectedRecord.id))
    .limit(1);
  if ((placement?.containerId ?? null) !== input.expectedRecord.containerId) {
    return null;
  }
  if (
    existingDocument.documentId &&
    (await hasAnotherDocumentAlias({
      documentId: existingDocument.documentId,
      localId: input.expectedRecord.id,
      tx: input.tx,
    }))
  ) {
    return null;
  }
  return existingDocument;
}

export async function settleVerifiedRemoteDocumentPurge(
  execSql: ExecSql,
  expectedRecord: StoredDocumentRecord,
  deleteClientProjection: (transactionExecSql: ExecSql) => Promise<void>,
  deleteDocumentPlacements: DocumentPlacementCleanup,
  beforeCommitInTransaction?: (transactionExecSql: ExecSql) => Promise<void>,
): Promise<SettleVerifiedRemotePurgeOutcome> {
  return runSerializedSqlMutation(execSql, async (lockedExecSql) => {
    await ensureDocumentDeletionTables(lockedExecSql);
    return getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async (tx) => {
        const existingDocument = await loadMatchedDocumentForRemotePurge({
          expectedRecord,
          lockedExecSql,
          tx,
        });
        if (!existingDocument) {
          return { outcome: "mismatch" };
        }

        const hasUnsyncedWork = await hasUnsyncedLocalDocumentWork({
          existingDocument,
          localId: expectedRecord.id,
          tx,
        });
        const preserveBackupCopy = existingDocument.restoredFromBackup === true;
        if (!hasUnsyncedWork && !preserveBackupCopy) {
          await deleteStoredDocumentRows({
            deleteDocumentPlacements,
            existingDocumentId: existingDocument.documentId ?? null,
            localId: expectedRecord.id,
            lockedExecSql,
            tx,
          });
          await deleteClientProjection(lockedExecSql);
          await beforeCommitInTransaction?.(lockedExecSql);
          return { outcome: "deleted" };
        }

        // Verified remote purge without unsynced local work wipes immediately,
        // except when the copy was just restored from a local `.tbu` backup.
        // When unsynced offline edits, pending attachments, or a backup restore
        // exist, pin the purge checkpoint, strip search/calendar projections
        // and placements, and detach the copy read-only into Recovery (#3623
        // tracks explicit opt-in administrative remote wipe).
        const preservedMessage = hasUnsyncedWork
          ? REMOTELY_PURGED_PRESERVED_MESSAGE
          : REMOTELY_PURGED_BACKUP_PRESERVED_MESSAGE;
        await deleteClientProjection(lockedExecSql);
        await deleteDocumentCalendarIndexInTransaction(
          lockedExecSql,
          expectedRecord.id,
        );
        await deleteDocumentSearchIndexInTransaction(
          lockedExecSql,
          expectedRecord.id,
        );
        if (existingDocument.documentId) {
          await deleteDocumentPlacements(tx, existingDocument.documentId);
        }
        const attemptedAt = new Date().toISOString();
        await tx
          .update(documentProjection)
          .set({ containerId: null })
          .where(eq(documentProjection.localId, expectedRecord.id))
          .run();
        await tx
          .update(documents)
          .set({
            restoredFromBackup: 0,
            syncFailureAttemptedAt: attemptedAt,
            syncFailureCode: "remotely_purged",
            syncFailureMessage: preservedMessage,
            updatedAt: attemptedAt,
          })
          .where(
            and(
              eq(documents.appKind, DOCUMENTS_APP_KIND),
              eq(documents.localId, expectedRecord.id),
            ),
          )
          .run();
        await beforeCommitInTransaction?.(lockedExecSql);
        return {
          attemptedAt,
          message: preservedMessage,
          outcome: "preserved",
        };
      },
      { behavior: "immediate" },
    );
  });
}

export async function deleteStoredDocumentSideRowsIfAbsent(
  execSql: ExecSql,
  localId: string,
  expectedDocumentId: string | null,
  deleteClientProjection: (transactionExecSql: ExecSql) => Promise<void>,
  deleteDocumentPlacements: DocumentPlacementCleanup,
): Promise<boolean> {
  return runSerializedSqlMutation(execSql, async (lockedExecSql) => {
    await ensureDocumentDeletionTables(lockedExecSql);
    return getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async (tx) => {
        const existingDocument = await new DocumentRecordRepository(
          lockedExecSql,
        ).loadDocumentRecord({
          appKind: DOCUMENTS_APP_KIND,
          localId,
        });
        if (existingDocument) return false;
        if (
          expectedDocumentId &&
          (await hasAnotherDocumentAlias({
            documentId: expectedDocumentId,
            localId,
            tx,
          }))
        ) {
          return false;
        }

        await deleteStoredDocumentRows({
          deleteDocumentPlacements,
          existingDocumentId: expectedDocumentId,
          localId,
          lockedExecSql,
          tx,
        });
        await deleteClientProjection(lockedExecSql);
        return true;
      },
      { behavior: "immediate" },
    );
  });
}
