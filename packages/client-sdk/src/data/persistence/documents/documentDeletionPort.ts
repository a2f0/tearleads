import type { ClientSQLiteTransactionScope } from "../../sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../sqlite/sqlSchema";

/**
 * Removes a deleted document's placements inside its deletion transaction:
 * its container link rows with their tombstone holds, then its queued
 * placement intents. Container Contents owns those tables, so the composition
 * root binds its implementation.
 */
export type DocumentPlacementCleanup = (
  tx: ClientSQLiteTransactionScope,
  documentId: string,
) => Promise<void>;

export type SettleVerifiedRemotePurgeOutcome =
  | { readonly outcome: "mismatch" }
  | { readonly outcome: "deleted" }
  | {
      readonly attemptedAt: string;
      readonly message: string;
      readonly outcome: "preserved";
    };

/**
 * The `DocumentsPersistence` members that delete a document. Each runs
 * `deleteDocumentPlacements` inside its deletion transaction.
 */
export interface DocumentDeletionPort<StoredRecord> {
  deleteDocument: (
    execSql: ExecSql,
    localId: string,
    deleteDocumentPlacements: DocumentPlacementCleanup,
  ) => Promise<void>;
  /**
   * Delete the canonical row and every side row only when its security identity
   * and container placement still match the captured record. The comparison,
   * deletes, and client projection callback must share one write transaction.
   */
  deleteDocumentIfMatches: (
    execSql: ExecSql,
    expectedRecord: StoredRecord,
    deleteClientProjection: (transactionExecSql: ExecSql) => Promise<void>,
    deleteDocumentPlacements: DocumentPlacementCleanup,
  ) => Promise<boolean>;
  /**
   * Atomically settle a cryptographically verified remote purge: clean copies
   * wipe immediately, while documents holding unsynced offline edits pin the
   * purge proof and detach read-only into Recovery (`remotely_purged`).
   */
  settleVerifiedRemotePurge?: (
    execSql: ExecSql,
    expectedRecord: StoredRecord,
    deleteClientProjection: (transactionExecSql: ExecSql) => Promise<void>,
    deleteDocumentPlacements: DocumentPlacementCleanup,
    beforeCommitInTransaction?:
      | ((transactionExecSql: ExecSql) => Promise<void>)
      | undefined,
  ) => Promise<SettleVerifiedRemotePurgeOutcome>;
  /**
   * Delete orphaned side rows only if the canonical document is still absent.
   * The absence check, row cleanup, and client projection callback must share
   * one write transaction so a concurrent create is preserved.
   */
  deleteDocumentSideRowsIfAbsent: (
    execSql: ExecSql,
    localId: string,
    expectedDocumentId: string | null,
    deleteClientProjection: (transactionExecSql: ExecSql) => Promise<void>,
    deleteDocumentPlacements: DocumentPlacementCleanup,
  ) => Promise<boolean>;
}
