import { and, eq } from "drizzle-orm";
import {
  DEFAULT_DOCUMENT_KIND,
  DOCUMENTS_APP_KIND,
} from "../../../documents/documentConstants";
import {
  containerDocumentTombstoneHolds,
  documentPlacementIntentTables,
} from "../../../sqlite/schema";
import { documentProjection } from "../../../sqlite/schema/documentProjectionSchema";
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
import { deleteStoredDocumentRows } from "./documentDeletionPersistence";

export type LocalDocumentDiscardMode = "local-only" | "orphaned";

export type ActiveDocumentLinksChecker = (
  tx: ClientSQLiteTransactionScope,
  documentId: string,
) => Promise<boolean>;

export type LocalDocumentDiscardTarget =
  | { readonly mode: "local-only" }
  | {
      /**
       * Returns true when `documentId` still has at least one unheld container
       * link in `document_container_projection`. Container Contents supplies
       * this check because `document_container_projection` belongs to
       * Container Contents (whereas `container_document_tombstone_holds`
       * belongs to Document Store).
       */
      readonly hasActiveDocumentLinks: ActiveDocumentLinksChecker;
      readonly mode: "orphaned";
    };

export type DeleteLocalDocumentCopyIfEligibleInput =
  LocalDocumentDiscardTarget & {
    readonly canStartDurableMutation?: (() => boolean) | undefined;
    readonly deleteClientProjection: (
      transactionExecSql: ExecSql,
      documentKind: string,
    ) => Promise<void>;
    readonly deleteDocumentPlacements: DocumentPlacementCleanup;
    readonly execSql: ExecSql;
    readonly localId: string;
    readonly onDeletedInMutation?: (() => void) | undefined;
  };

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

async function isDocumentEligibleForLocalDiscard(
  input: LocalDocumentDiscardTarget & {
    containerId: string | null;
    documentId: string | null;
    tx: ClientSQLiteTransactionScope;
  },
): Promise<boolean> {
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
  return !(await input.hasActiveDocumentLinks(input.tx, input.documentId));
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
    const deleted = await getClientSQLitePersistenceRuntime(
      lockedExecSql,
    ).transaction(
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
        const eligible = await isDocumentEligibleForLocalDiscard(
          input.mode === "orphaned"
            ? {
                containerId: effectiveContainerId,
                documentId: existing.documentId ?? null,
                hasActiveDocumentLinks: input.hasActiveDocumentLinks,
                mode: "orphaned",
                tx,
              }
            : {
                containerId: effectiveContainerId,
                documentId: existing.documentId ?? null,
                mode: "local-only",
                tx,
              },
        );
        if (!eligible) {
          return false;
        }

        await deleteStoredDocumentRows({
          deleteDocumentPlacements: input.deleteDocumentPlacements,
          existingDocumentId: existing.documentId ?? null,
          localId: input.localId,
          lockedExecSql,
          tx,
        });
        await input.deleteClientProjection(lockedExecSql, documentKind);
        return true;
      },
      { behavior: "immediate" },
    );
    if (deleted) {
      input.onDeletedInMutation?.();
    }
    return deleted;
  });
}
