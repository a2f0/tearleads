import { and, eq, isNull } from "drizzle-orm";
import { DOCUMENTS_APP_KIND } from "../../../documents/documentConstants";
import type { DocumentSummary } from "../../../documents/documentSummary";
import { deriveStableDocumentId } from "../../../documents/shared/stableDocumentId";
import { documentProjection } from "../../../sqlite/schema/documentProjectionSchema";
import { documents } from "../../../sqlite/schema/documentRecordSchema";
import { getClientSQLitePersistenceRuntime } from "../../../sqlite/sqlitePersistenceRuntime";
import type { ExecSql } from "../../../sqlite/sqlSchema";
import {
  documentSummaryJoin,
  documentSummarySelection,
  mapDocumentSummary,
} from "./documentProjectionRows";

const deferredDiscoveryDocumentIdsByResult = new WeakMap<
  readonly DocumentSummary[],
  ReadonlySet<string>
>();

/**
 * Associates the exact set of remote document ids deferred during a discovery
 * upsert batch with its returned summaries without widening `DocumentSummary`.
 */
export function recordDeferredDiscoveryDocumentIds(
  summaries: readonly DocumentSummary[],
  deferredDocumentIds: ReadonlySet<string>,
): void {
  if (deferredDocumentIds.size > 0) {
    deferredDiscoveryDocumentIdsByResult.set(summaries, deferredDocumentIds);
  }
}

export function readDeferredDiscoveryDocumentIds(
  summaries: readonly DocumentSummary[],
): ReadonlySet<string> | undefined {
  return deferredDiscoveryDocumentIdsByResult.get(summaries);
}

/**
 * Maps every remote document id that an unsynced local document (`documentId IS
 * NULL`) may adopt onto to that row's `localId`:
 * - `deriveStableDocumentId(localId)`: fresh local creates derive their remote
 *   document id deterministically from `localId`.
 * - `localId`: a previously synced document created or discovered under
 *   `localId === documentId` keeps that id after a remote reset clears
 *   `documentId`.
 * - `recoveryDocumentId`: a previously synced document whose remote id differed
 *   from `localId` preserves its former remote id in `recoveryDocumentId` after
 *   a remote reset so discovery defers to signed recovery instead of minting a
 *   duplicate row or overwriting unsynced local content.
 *
 * Discovery never authorizes adoption itself; the create/recovery path must
 * verify its signed container and organization scope first.
 */
export async function mapPendingCreateLocalIds(
  execSql: ExecSql,
): Promise<ReadonlyMap<string, string>> {
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const rows = await db
    .select({
      localId: documents.localId,
      recoveryDocumentId: documents.recoveryDocumentId,
    })
    .from(documents)
    .where(
      and(
        eq(documents.appKind, DOCUMENTS_APP_KIND),
        isNull(documents.documentId),
      ),
    );

  const localIdsByStableDocumentId = new Map<string, string>();
  for (const row of rows) {
    localIdsByStableDocumentId.set(
      await deriveStableDocumentId(row.localId),
      row.localId,
    );
    localIdsByStableDocumentId.set(row.localId, row.localId);
    if (row.recoveryDocumentId) {
      localIdsByStableDocumentId.set(row.recoveryDocumentId, row.localId);
    }
  }
  return localIdsByStableDocumentId;
}

export async function loadPendingCreateSummary(
  execSql: ExecSql,
  localId: string | undefined,
): Promise<DocumentSummary | null> {
  if (!localId) return null;
  const { db } = getClientSQLitePersistenceRuntime(execSql);
  const [row] = await db
    .select(documentSummarySelection)
    .from(documentProjection)
    .innerJoin(documents, documentSummaryJoin)
    .where(and(eq(documents.localId, localId), isNull(documents.documentId)))
    .limit(1);
  return row ? mapDocumentSummary(row) : null;
}
