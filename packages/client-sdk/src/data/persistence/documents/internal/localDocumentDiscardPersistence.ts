import { and, eq } from "drizzle-orm";
import {
  DEFAULT_DOCUMENT_KIND,
  DOCUMENTS_APP_KIND,
} from "../../../documents/documentConstants";
import {
  containerDocumentTombstoneHolds,
  documentAttachmentBlobProjection,
  documentPendingAttachments,
  documentPlacementIntentTables,
} from "../../../sqlite/schema";
import {
  documentProjection,
  documentProjectionText,
} from "../../../sqlite/schema/documentProjectionSchema";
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
import { deleteDocumentCalendarIndexInTransaction } from "./documentCalendarIndexPersistence";
import { getDocumentScope } from "./documentRows";
import { deleteDocumentSearchIndexInTransaction } from "./documentSearchIndexPersistence";
import { queueDocumentAttachmentBlobReclaims } from "./orphanSideRows";

export type LocalDocumentDiscardMode = "local-only" | "orphaned";

export interface DeleteLocalDocumentCopyIfEligibleInput {
  readonly canStartDurableMutation?: (() => boolean) | undefined;
  readonly deleteClientProjection: (
    transactionExecSql: ExecSql,
    documentKind: string,
  ) => Promise<void>;
  readonly deleteDocumentPlacements: DocumentPlacementCleanup;
  readonly execSql: ExecSql;
  /**
   * Returns true when `documentId` still has at least one unheld container
   * link in `document_container_projection`. Container Contents supplies this
   * check so Document Store stays decoupled from Container Contents tables.
   */
  readonly hasActiveDocumentLinks?:
    | ((
        tx: ClientSQLiteTransactionScope,
        documentId: string,
      ) => Promise<boolean>)
    | undefined;
  readonly localId: string;
  readonly mode: LocalDocumentDiscardMode;
  readonly onDeletedInMutation?: (() => void) | undefined;
}

async function isPrimaryPlacementHiddenByHold(
  tx: ClientSQLiteTransactionScope,
  documentId: string,
  containerId: string,
): Promise<boolean> {
  const rows = await tx
    .select({ hidden: containerDocumentTombstoneHolds.hidden })
    .from(containerDocumentTombstoneHolds)
    .where(
      and(
        eq(containerDocumentTombstoneHolds.documentId, documentId),
        eq(containerDocumentTombstoneHolds.containerId, containerId),
        eq(containerDocumentTombstoneHolds.hidden, true),
      ),
    )
    .limit(1);
  return rows.length > 0;
}

async function isDocumentEligibleForLocalDiscard(input: {
  containerId: string | null;
  documentId: string | null;
  hasActiveDocumentLinks?:
    | ((
        tx: ClientSQLiteTransactionScope,
        documentId: string,
      ) => Promise<boolean>)
    | undefined;
  mode: LocalDocumentDiscardMode;
  tx: ClientSQLiteTransactionScope;
}): Promise<boolean> {
  if (input.mode === "local-only") {
    return input.documentId === null;
  }
  if (!input.documentId) {
    return false;
  }
  if (input.containerId !== null) {
    const hidden = await isPrimaryPlacementHiddenByHold(
      input.tx,
      input.documentId,
      input.containerId,
    );
    if (!hidden) {
      return false;
    }
  }
  if (input.hasActiveDocumentLinks) {
    return !(await input.hasActiveDocumentLinks(input.tx, input.documentId));
  }
  return true;
}

/**
 * Atomically verifies that a local-only or orphaned document still qualifies
 * for local-only teardown and removes every local row, index, placement, and
 * queued blob reference inside one immediate transaction. Never touches remote
 * APIs or `document_purge_checkpoints`.
 */
export async function deleteStoredLocalDocumentCopyIfEligible(
  input: DeleteLocalDocumentCopyIfEligibleInput,
): Promise<boolean> {
  return runSerializedSqlMutation(input.execSql, async (lockedExecSql) => {
    if (input.canStartDurableMutation && !input.canStartDurableMutation()) {
      return false;
    }
    await ensureSqlTables(lockedExecSql, documentPlacementIntentTables);
    return getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async (tx) => {
        const records = new DocumentRecordRepository(lockedExecSql);
        const existing = await records.loadDocumentRecord({
          appKind: DOCUMENTS_APP_KIND,
          localId: input.localId,
        });
        if (!existing) {
          return false;
        }
        const [projection] = await tx
          .select({
            containerId: documentProjection.containerId,
            documentKind: documentProjection.documentKind,
          })
          .from(documentProjection)
          .where(eq(documentProjection.localId, input.localId))
          .limit(1);
        const effectiveContainerId = projection?.containerId ?? null;
        const documentKind = projection?.documentKind ?? DEFAULT_DOCUMENT_KIND;
        const eligible = await isDocumentEligibleForLocalDiscard({
          containerId: effectiveContainerId,
          documentId: existing.documentId ?? null,
          hasActiveDocumentLinks: input.hasActiveDocumentLinks,
          mode: input.mode,
          tx,
        });
        if (!eligible) {
          return false;
        }

        await queueDocumentAttachmentBlobReclaims({
          localWhere: eq(
            documentAttachmentBlobProjection.localId,
            input.localId,
          ),
          pendingWhere: eq(documentPendingAttachments.localId, input.localId),
          tx,
        });
        await tx
          .delete(documentProjection)
          .where(eq(documentProjection.localId, input.localId))
          .run();
        await tx
          .delete(documentProjectionText)
          .where(eq(documentProjectionText.localId, input.localId))
          .run();
        await deleteDocumentCalendarIndexInTransaction(
          lockedExecSql,
          input.localId,
        );
        await deleteDocumentSearchIndexInTransaction(
          lockedExecSql,
          input.localId,
        );
        await tx
          .delete(documentPendingAttachments)
          .where(eq(documentPendingAttachments.localId, input.localId))
          .run();
        await tx
          .delete(documentAttachmentBlobProjection)
          .where(eq(documentAttachmentBlobProjection.localId, input.localId))
          .run();
        if (existing.documentId) {
          await input.deleteDocumentPlacements(tx, existing.documentId);
        }
        const scope = getDocumentScope(input.localId);
        await records.deleteDocumentHistory(scope);
        await records.clearDocumentSyncFailure(scope);
        await records.deleteDocumentRecord(scope);
        await input.deleteClientProjection(lockedExecSql, documentKind);
        input.onDeletedInMutation?.();
        return true;
      },
      { behavior: "immediate" },
    );
  });
}
