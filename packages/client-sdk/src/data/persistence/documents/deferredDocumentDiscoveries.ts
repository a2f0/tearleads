import { eq } from "drizzle-orm";
import { pendingDocumentDiscoveries } from "../../sqlite/schema/documentDiscoveryEvidenceSchema";
import { documentContainerProjectionTables } from "../../sqlite/schema/documentProjectionSchema";
import { getClientSQLitePersistenceRuntime } from "../../sqlite/sqlitePersistenceRuntime";
import { type ExecSql, ensureSqlTables } from "../../sqlite/sqlSchema";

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
