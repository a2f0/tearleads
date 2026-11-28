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

/**
 * Maps the exact remote document id that each unsynced local document
 * (`documentId IS NULL`) will adopt onto to that row's `localId`, matching
 * `syncShared.ts` (`recoveryDocumentId ?? deriveStableDocumentId(localId)`):
 * - When `recoveryDocumentId` is set (after a remote reset cleared server
 *   identity), discovery defers that former remote id to signed recovery
 *   instead of minting a duplicate row or overwriting unsynced local content.
 * - Otherwise, fresh local creates derive their remote document id
 *   deterministically from `localId`.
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
    const targetDocumentId =
      row.recoveryDocumentId ?? (await deriveStableDocumentId(row.localId));
    localIdsByStableDocumentId.set(targetDocumentId, row.localId);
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
