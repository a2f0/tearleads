import { DEFAULT_DOCUMENT_KIND } from "../../../data/documents/documentConstants";
import {
  type DocumentProjectorRegistryInput,
  resolveDocumentProjectorRegistry,
} from "../../../data/documents/documentKinds";
import type {
  DiscardDocumentToShellResult,
  DocumentPlacementCleanup,
  DocumentsPersistence,
  SettleVerifiedRemotePurgeOutcome,
  StoredDocumentRecord,
} from "../../../data/persistence/documents/documentsPersistence";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../../data/sqlite/sqlSchema";
import { ensureDocumentClientProjectionTables } from "../persistence";

export async function deletePersistedDocument(input: {
  /**
   * Runs in the same SQLite transaction as the matched document teardown.
   * Used to atomically pin a verified terminal purge proof.
   */
  beforeDeleteInTransaction?:
    | ((transactionExecSql: ExecSql) => Promise<void>)
    | undefined;
  canStartDurableMutation?: (() => boolean) | undefined;
  deleteDocumentPlacements: DocumentPlacementCleanup;
  documentProjectors: DocumentProjectorRegistryInput;
  execSql: ExecSql;
  expectedRecord?: StoredDocumentRecord | undefined;
  localId: string;
  /**
   * Runs INSIDE the serialized mutation, after the deletes commit: callers
   * invalidate their in-memory store generation here so any failure handler
   * queued behind this mutation observes the invalidation and cannot
   * resurrect a row the deletion just removed.
   */
  onDeletedInMutation?: (() => void) | undefined;
  persistence: DocumentsPersistence;
}): Promise<boolean> {
  const documentProjectors = resolveDocumentProjectorRegistry(
    input.documentProjectors,
  );
  await input.persistence.ensureSchema(input.execSql);
  await ensureDocumentClientProjectionTables({
    documentProjectors,
    execSql: input.execSql,
  });
  let deleted = false;
  await runSerializedSqlMutation(input.execSql, async (lockedExecSql) => {
    // The guard runs INSIDE the claimed mutation: the pre-claim answer can go
    // stale while the deletion waits behind another mutation (a store reset,
    // a replacement generation's persist), and deleting on the stale answer
    // would wipe rows the newer generation just wrote.
    if (input.canStartDurableMutation && !input.canStartDurableMutation()) {
      return;
    }
    if (input.expectedRecord) {
      const identityMatched = await input.persistence.deleteDocumentIfMatches(
        lockedExecSql,
        input.expectedRecord,
        (transactionExecSql) =>
          (async () => {
            await documentProjectors.deleteStoredDocumentClientProjection({
              documentKind:
                input.expectedRecord?.documentKind ?? DEFAULT_DOCUMENT_KIND,
              execSql: transactionExecSql,
              localId: input.localId,
            });
            await input.beforeDeleteInTransaction?.(transactionExecSql);
          })(),
        input.deleteDocumentPlacements,
      );
      if (!identityMatched) return;
    } else {
      if (input.beforeDeleteInTransaction) {
        throw new Error(
          "Atomic document purge checkpointing requires an expected document record",
        );
      }
      const existing = await input.persistence.loadDocument(
        lockedExecSql,
        input.localId,
      );
      await input.persistence.deleteDocument(
        lockedExecSql,
        input.localId,
        input.deleteDocumentPlacements,
      );
      await documentProjectors.deleteStoredDocumentClientProjection({
        documentKind: existing?.documentKind ?? DEFAULT_DOCUMENT_KIND,
        execSql: lockedExecSql,
        localId: input.localId,
      });
    }
    input.onDeletedInMutation?.();
    deleted = true;
  });
  return deleted;
}

export async function hasDocumentPurgeCheckpoint(
  execSql: ExecSql,
  documentId: string,
): Promise<boolean> {
  const checkpoint = await new KeyingCheckpointRepository(
    execSql,
  ).loadDocumentPurgeCheckpoint(documentId);
  return checkpoint !== null;
}

export async function settleVerifiedRemotePurgeForPersistedDocument(input: {
  beforeCommitInTransaction?:
    | ((transactionExecSql: ExecSql) => Promise<void>)
    | undefined;
  canStartDurableMutation?: (() => boolean) | undefined;
  deleteDocumentPlacements: DocumentPlacementCleanup;
  documentProjectors: DocumentProjectorRegistryInput;
  execSql: ExecSql;
  expectedRecord: StoredDocumentRecord;
  localId: string;
  onDeletedInMutation?: (() => void) | undefined;
  onPreservedInMutation?:
    | ((details: { attemptedAt: string; message: string }) => void)
    | undefined;
  persistence: DocumentsPersistence;
}): Promise<SettleVerifiedRemotePurgeOutcome> {
  if (!input.persistence.settleVerifiedRemotePurge) {
    const deleted = await deletePersistedDocument({
      beforeDeleteInTransaction: input.beforeCommitInTransaction,
      canStartDurableMutation: input.canStartDurableMutation,
      deleteDocumentPlacements: input.deleteDocumentPlacements,
      documentProjectors: input.documentProjectors,
      execSql: input.execSql,
      expectedRecord: input.expectedRecord,
      localId: input.localId,
      onDeletedInMutation: input.onDeletedInMutation,
      persistence: input.persistence,
    });
    return { outcome: deleted ? "deleted" : "mismatch" };
  }

  const documentProjectors = resolveDocumentProjectorRegistry(
    input.documentProjectors,
  );
  await input.persistence.ensureSchema(input.execSql);
  await ensureDocumentClientProjectionTables({
    documentProjectors,
    execSql: input.execSql,
  });
  let result: SettleVerifiedRemotePurgeOutcome = { outcome: "mismatch" };
  await runSerializedSqlMutation(input.execSql, async (lockedExecSql) => {
    if (input.canStartDurableMutation && !input.canStartDurableMutation()) {
      return;
    }
    const settled = await input.persistence.settleVerifiedRemotePurge?.(
      lockedExecSql,
      input.expectedRecord,
      (transactionExecSql) =>
        documentProjectors.deleteStoredDocumentClientProjection({
          documentKind:
            input.expectedRecord.documentKind ?? DEFAULT_DOCUMENT_KIND,
          execSql: transactionExecSql,
          localId: input.localId,
        }),
      input.deleteDocumentPlacements,
      input.beforeCommitInTransaction,
    );
    if (!settled || settled.outcome === "mismatch") {
      return;
    }
    result = settled;
    if (settled.outcome === "deleted") {
      input.onDeletedInMutation?.();
    } else {
      input.onPreservedInMutation?.({
        attemptedAt: settled.attemptedAt,
        message: settled.message,
      });
    }
  });
  return result;
}

export type DiscardedDocumentShellResult = DiscardDocumentToShellResult;

/**
 * Convert a stuck document's local state to the freshly-discovered-share
 * shell. The persistence implementation owns the whole sequence — the
 * eligibility checks (local-only, unlinked, or move-pending documents are
 * refused), the row teardown, the document-kind client-projection clear, and
 * the shell upsert — and commits it as ONE transaction, so an interruption
 * leaves either the fully old or the fully shelled document (never, e.g., a
 * discarded contact whose projected fields stay visible). Implementations
 * without the full document schema do not offer the operation and refuse.
 *
 * Returns the reclaimable storage keys on success — the deleted rows were
 * the only durable pointers to those bytes, so the caller reclaims them.
 */
export async function discardPersistedDocumentToShell(input: {
  documentProjectors: DocumentProjectorRegistryInput;
  execSql: ExecSql;
  expectedDocumentId: string;
  localId: string;
  persistence: DocumentsPersistence;
}): Promise<DiscardedDocumentShellResult> {
  await input.persistence.ensureSchema(input.execSql);
  if (!input.persistence.discardDocumentToShell) {
    return { discarded: false };
  }
  return input.persistence.discardDocumentToShell(
    input.execSql,
    input.localId,
    input.expectedDocumentId,
    input.documentProjectors,
  );
}
