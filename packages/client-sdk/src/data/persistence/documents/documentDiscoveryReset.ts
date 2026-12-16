import { documentDiscoverySequence } from "../../sqlite/schema/documentDiscoveryEvidenceSchema";
import type { ClientSQLiteTransactionScope } from "../../sqlite/sqlitePersistenceRuntime";

export async function isDocumentDiscoveryGenerationCurrent(
  db: ClientSQLiteTransactionScope,
  generation: number,
): Promise<boolean> {
  const [row] = await db.select().from(documentDiscoverySequence).limit(1);
  return generation > (row?.invalidatedThrough ?? 0);
}

/**
 * The cache's eviction mark: every eviction raises it, so a writer that read
 * it before its work began can tell, under the write lock, whether an
 * eviction landed since.
 */
export async function readDocumentDiscoveryEvictionMark(
  db: ClientSQLiteTransactionScope,
): Promise<number> {
  const [row] = await db.select().from(documentDiscoverySequence).limit(1);
  return row?.invalidatedThrough ?? 0;
}
