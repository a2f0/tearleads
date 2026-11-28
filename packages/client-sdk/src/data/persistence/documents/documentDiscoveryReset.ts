import { inArray, sql } from "drizzle-orm";
import { createExecSqlTableReadCache } from "../../sqlite/readCache/execSqlTableReadCache";
import {
  documentDiscoveryHeads,
  documentDiscoverySequence,
  pendingDocumentDiscoveries,
} from "../../sqlite/schema/documentDiscoveryEvidenceSchema";
import {
  type ClientSQLiteTransactionScope,
  canonicalExecSqlOfScope,
} from "../../sqlite/sqlitePersistenceRuntime";

const invalidatedThroughCache = createExecSqlTableReadCache<number>(
  "document_discovery_sequence",
  16,
);

async function readInvalidatedThrough(
  db: ClientSQLiteTransactionScope,
): Promise<number> {
  const execSql = canonicalExecSqlOfScope(db);
  if (execSql) {
    const cached = invalidatedThroughCache.get(execSql, "invalidatedThrough");
    if (cached.hit) return cached.value;
    const [row] = await db.select().from(documentDiscoverySequence).limit(1);
    const value = row?.invalidatedThrough ?? 0;
    invalidatedThroughCache.set(
      execSql,
      cached.epoch,
      "invalidatedThrough",
      value,
    );
    return value;
  }
  const [row] = await db.select().from(documentDiscoverySequence).limit(1);
  return row?.invalidatedThrough ?? 0;
}

export async function isDocumentDiscoveryGenerationCurrent(
  db: ClientSQLiteTransactionScope,
  generation: number,
): Promise<boolean> {
  return generation > (await readInvalidatedThrough(db));
}

/**
 * The cache's eviction mark: every eviction raises it, so a writer that read
 * it before its work began can tell, under the write lock, whether an
 * eviction landed since.
 */
export async function readDocumentDiscoveryEvictionMark(
  db: ClientSQLiteTransactionScope,
): Promise<number> {
  return readInvalidatedThrough(db);
}

export async function clearDocumentDiscoveryEvidenceOnRemoteReset(
  tx: ClientSQLiteTransactionScope,
  input: { containerIds: readonly string[]; documentIds: readonly string[] },
): Promise<void> {
  // Cache eviction is global because the request sequence is process-wide. It
  // only costs a re-verification in other organizations; their queues survive.
  await tx.delete(documentDiscoveryHeads).run();
  // Keep local request ordinals monotone. Reusing ordinals would let a request
  // started before the trust reset repopulate the verified cache afterward.
  // The eviction takes an ordinal of its own, so each one raises the mark
  // past every earlier one, even with no request begun in between.
  await tx
    .insert(documentDiscoverySequence)
    .values({ id: "requests", generation: 1, invalidatedThrough: 1 })
    .onConflictDoUpdate({
      target: documentDiscoverySequence.id,
      set: {
        generation: sql`${documentDiscoverySequence.generation} + 1`,
        invalidatedThrough: sql`${documentDiscoverySequence.generation} + 1`,
      },
    })
    .run();
  for (const [ids, column] of [
    [input.containerIds, pendingDocumentDiscoveries.containerId],
    [input.documentIds, pendingDocumentDiscoveries.documentId],
  ] as const) {
    for (let offset = 0; offset < ids.length; offset += 400) {
      await tx
        .delete(pendingDocumentDiscoveries)
        .where(inArray(column, ids.slice(offset, offset + 400)))
        .run();
    }
  }
}
