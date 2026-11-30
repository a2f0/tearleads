import { and, eq, ne } from "drizzle-orm";
import { DOCUMENTS_APP_KIND } from "../../../documents/documentConstants";
import {
  documentAttachmentBlobProjection,
  documentPendingAttachments,
  documentPlacementIntentTables,
} from "../../../sqlite/schema";
import {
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
import type { DocumentPlacementCleanup } from "../documentDeletionPort";
import { DocumentRecordRepository } from "../records";
import {
  deleteDocumentStagedBaselineUploadsInTransaction,
  ensureDocumentBaselineStageTables,
} from "../records/documentBaselineStagePersistence";
import type { StoredDocumentRecord } from "../types";
import { deleteDocumentCalendarIndexInTransaction } from "./documentCalendarIndexPersistence";
import { sameCanonicalDocumentSecurityIdentity } from "./documentRecordIdentity";
import { getDocumentScope } from "./documentRows";
import { deleteDocumentSearchIndexInTransaction } from "./documentSearchIndexPersistence";
import { queueDocumentAttachmentBlobReclaims } from "./orphanSideRows";

async function deleteStoredDocumentRows(input: {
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
    await deleteDocumentStagedBaselineUploadsInTransaction(tx, [
      existingDocumentId,
    ]);
  }
  const scope = getDocumentScope(localId);
  const records = new DocumentRecordRepository(lockedExecSql);
  await records.deleteDocumentHistory(scope);
  await records.clearDocumentSyncFailure(scope);
  await records.deleteDocumentRecord(scope);
}

async function ensureDocumentDeletionTables(execSql: ExecSql): Promise<void> {
  // Move intents and staged-baseline uploads live in tables that document-only
  // or pre-rotation callers may not have initialized yet.
  await ensureSqlTables(execSql, documentPlacementIntentTables);
  await ensureDocumentBaselineStageTables(execSql);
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
