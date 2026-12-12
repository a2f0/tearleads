import { and, eq } from "drizzle-orm";
import { DOCUMENTS_APP_KIND } from "../../documents/documentConstants";
import { pendingDocumentDiscoveries } from "../../sqlite/schema/documentDiscoveryEvidenceSchema";
import { documentContainerProjectionTables } from "../../sqlite/schema/documentProjectionSchema";
import { documents } from "../../sqlite/schema/documentRecordSchema";
import {
  type ClientSQLiteTransactionScope,
  getClientSQLitePersistenceRuntime,
} from "../../sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../sqlite/sqlSchema";

/**
 * A listed document that maps to a create still pending on this device is
 * deferred: only the create's own retry may bind the record to it. Its
 * staged listing then has two states, read from the record rather than
 * stored beside the listing, so neither can outlive the fact it stands for:
 *
 * | the record holds the remote id | the staged listing            |
 * | ------------------------------ | ----------------------------- |
 * | no (the create is pending)     | waits, backing off            |
 * | yes (created or adopted)       | due: it applies as for any    |
 * |                                | held document                 |
 *
 * Both writers below run under the mutation lock, so a discovery pass that
 * deferred the document before the record took its id cannot back the
 * listing off again after it.
 */
export async function isDocumentCreatePending(
  db: ClientSQLiteTransactionScope,
  documentId: string,
): Promise<boolean> {
  const [held] = await db
    .select({ localId: documents.localId })
    .from(documents)
    .where(
      and(
        eq(documents.appKind, DOCUMENTS_APP_KIND),
        eq(documents.documentId, documentId),
      ),
    )
    .limit(1);
  return held === undefined;
}

/**
 * Makes every staged listing of `documentId` due at once and returns the
 * containers whose lanes hold one. Runs inside the transaction that gives
 * the record its remote id, so the listing never waits out a backoff it
 * took while the create was pending.
 */
export async function releaseDeferredDocumentDiscoveries(
  transactionExecSql: ExecSql,
  documentId: string,
): Promise<string[]> {
  await ensureSqlTables(transactionExecSql, documentContainerProjectionTables);
  const { db } = getClientSQLitePersistenceRuntime(transactionExecSql);
  const staged = await db
    .select({ containerId: pendingDocumentDiscoveries.containerId })
    .from(pendingDocumentDiscoveries)
    .where(eq(pendingDocumentDiscoveries.documentId, documentId));
  if (staged.length === 0) return [];
  await db
    .update(pendingDocumentDiscoveries)
    .set({ attempts: 0, retryAt: 0 })
    .where(eq(pendingDocumentDiscoveries.documentId, documentId))
    .run();
  return staged.map((row) => row.containerId);
}
