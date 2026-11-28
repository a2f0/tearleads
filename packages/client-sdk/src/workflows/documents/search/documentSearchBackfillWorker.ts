import type { resolveDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import { extractStoredDocumentSearchProjection } from "../../../data/documents/documentSearchExtractor";
import { DOCUMENT_SEARCH_INDEX_VERSION } from "../../../data/documents/documentSearchProjection";
import { HIDDEN_DOCUMENT_SUMMARY_KINDS } from "../../../data/documents/documentSummary";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  deleteDocumentSearchIndexInTransaction,
  upsertDocumentSearchIndexInTransaction,
} from "../../../data/persistence/documents/internal/documentSearchIndexPersistence";
import { DOCUMENT_SEARCH_CONTENT_TABLE } from "../../../data/sqlite/schema/documentSearchSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  runSerializedSqlMutation,
  type SqlRow,
} from "../../../data/sqlite/sqlSchema";
import { restorePersistedDocumentContent } from "../historyContent";

export interface DocumentSearchBackfillProgress {
  readonly indexedCount: number;
  readonly totalCount: number;
}

export const BACKFILL_BATCH_SIZE = 16;
const MAX_CONCURRENT_VERSION_RETRIES = 2;

function hiddenKindsSqlList(): string {
  return HIDDEN_DOCUMENT_SUMMARY_KINDS.map(
    (kind) => `'${kind.replaceAll("'", "''")}'`,
  ).join(", ");
}

function readNumber(row: SqlRow | undefined, key: string): number {
  const value = row?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function readString(row: SqlRow | undefined, key: string): string | null {
  const value = row?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readStringOrEmpty(row: SqlRow | undefined, key: string): string {
  const value = row?.[key];
  return typeof value === "string" ? value : "";
}

// Hydrated visible documents: excludes remote discovery shells (empty
// snapshot_end_version with a non-null document_id) and hidden system kinds.
const HYDRATED_INDEXABLE_DOCUMENTS_FROM = `
  FROM document_projection d
  INNER JOIN documents doc
    ON doc.app_kind = 'documents'
   AND doc.local_id = d.local_id
`;

const HYDRATED_INDEXABLE_DOCUMENTS_WHERE = `
  d.document_kind NOT IN (${hiddenKindsSqlList()})
  AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')
`;

export async function readSearchIndexCounts(
  execSql: ExecSql,
): Promise<DocumentSearchBackfillProgress> {
  const rows = await execSql(
    `SELECT
       COUNT(*) AS total_count,
       COALESCE(
         SUM(
           CASE
             WHEN s.index_version = ?
               AND s.snapshot_end_version = doc.snapshot_end_version
             THEN 1
             ELSE 0
           END
         ),
         0
       ) AS indexed_count
     ${HYDRATED_INDEXABLE_DOCUMENTS_FROM}
     LEFT JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" s
       ON s.local_id = d.local_id
     WHERE ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}`,
    [DOCUMENT_SEARCH_INDEX_VERSION],
  );
  return {
    indexedCount: readNumber(rows[0], "indexed_count"),
    totalCount: readNumber(rows[0], "total_count"),
  };
}

export async function pruneOrphanedSearchEntries(
  execSql: ExecSql,
  shouldAbort: () => boolean,
): Promise<boolean> {
  if (shouldAbort()) {
    return true;
  }
  const orphanRows = await execSql(
    `SELECT s.local_id AS local_id
     FROM "${DOCUMENT_SEARCH_CONTENT_TABLE}" s
     WHERE NOT EXISTS (
       SELECT 1
       ${HYDRATED_INDEXABLE_DOCUMENTS_FROM}
       WHERE d.local_id = s.local_id
         AND ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}
     )`,
  );
  if (orphanRows.length === 0) {
    return false;
  }
  const orphanIds = orphanRows.flatMap((row) => {
    const localId = readString(row, "local_id");
    return localId ? [localId] : [];
  });
  for (const localId of orphanIds) {
    if (shouldAbort()) {
      return true;
    }
    await runSerializedSqlMutation(execSql, async (lockedExecSql) =>
      getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
        async () => {
          const stillIndexable = await lockedExecSql(
            `SELECT 1 AS present
             ${HYDRATED_INDEXABLE_DOCUMENTS_FROM}
             WHERE d.local_id = ?
               AND ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}
             LIMIT 1`,
            [localId],
          );
          if (stillIndexable.length === 0) {
            await deleteDocumentSearchIndexInTransaction(
              lockedExecSql,
              localId,
            );
          }
        },
        { behavior: "immediate" },
      ),
    );
  }
  return false;
}

export async function listUnindexedCandidateIds(
  execSql: ExecSql,
  afterLocalId: string | null,
): Promise<string[]> {
  const bind: (string | number)[] = [DOCUMENT_SEARCH_INDEX_VERSION];
  const cursorSql = afterLocalId === null ? "" : "AND d.local_id > ?";
  if (afterLocalId !== null) {
    bind.push(afterLocalId);
  }
  bind.push(BACKFILL_BATCH_SIZE);

  const rows = await execSql(
    `SELECT d.local_id AS local_id
     ${HYDRATED_INDEXABLE_DOCUMENTS_FROM}
     LEFT JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" s
       ON s.local_id = d.local_id
     WHERE ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}
       AND (
         s.local_id IS NULL
         OR s.index_version != ?
         OR s.snapshot_end_version != doc.snapshot_end_version
       )
       ${cursorSql}
     ORDER BY d.local_id ASC
     LIMIT ?`,
    bind,
  );
  return rows.flatMap((row) => {
    const localId = readString(row, "local_id");
    return localId ? [localId] : [];
  });
}

type IndexDocumentAttemptOutcome = "indexed" | "retry" | "skipped";

async function attemptIndexPersistedDocument(input: {
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
  readonly execSql: ExecSql;
  readonly localId: string;
}): Promise<IndexDocumentAttemptOutcome> {
  const { documentProjectors, execSql, localId } = input;
  const { document, historyRestoreState } =
    await sqlDocumentsPersistence.loadDocumentWithHistoryRestoreState(
      execSql,
      localId,
    );
  if (!document || !historyRestoreState) {
    await runSerializedSqlMutation(execSql, async (lockedExecSql) =>
      getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
        async () => {
          const stillIndexable = await lockedExecSql(
            `SELECT 1 AS present
             ${HYDRATED_INDEXABLE_DOCUMENTS_FROM}
             WHERE d.local_id = ?
               AND ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}
             LIMIT 1`,
            [localId],
          );
          if (stillIndexable.length === 0) {
            await deleteDocumentSearchIndexInTransaction(
              lockedExecSql,
              localId,
            );
          }
        },
        { behavior: "immediate" },
      ),
    );
    return "skipped";
  }

  const capturedVersion = document.snapshotEndVersion;
  const doc = await restorePersistedDocumentContent(historyRestoreState).catch(
    () => null,
  );
  if (!doc) {
    return "skipped";
  }

  let projection: ReturnType<typeof extractStoredDocumentSearchProjection>;
  try {
    projection = extractStoredDocumentSearchProjection(doc, documentProjectors);
  } finally {
    doc.free();
  }

  return runSerializedSqlMutation(execSql, async (lockedExecSql) =>
    getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async (): Promise<IndexDocumentAttemptOutcome> => {
        const liveRows = await lockedExecSql(
          `SELECT doc.snapshot_end_version AS snapshot_end_version
           ${HYDRATED_INDEXABLE_DOCUMENTS_FROM}
           WHERE d.local_id = ?
             AND ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}
           LIMIT 1`,
          [localId],
        );
        const liveRow = liveRows[0];
        if (!liveRow) {
          await deleteDocumentSearchIndexInTransaction(lockedExecSql, localId);
          return "skipped";
        }
        const liveVersion = readStringOrEmpty(liveRow, "snapshot_end_version");
        // A newer edit committed while we were restoring history: retry against
        // the latest snapshot instead of stamping stale text with a newer version.
        if (liveVersion !== capturedVersion) {
          return "retry";
        }
        const current = await lockedExecSql(
          `SELECT index_version, snapshot_end_version
           FROM "${DOCUMENT_SEARCH_CONTENT_TABLE}"
           WHERE local_id = ?
           LIMIT 1`,
          [localId],
        );
        if (
          current[0] &&
          readNumber(current[0], "index_version") ===
            DOCUMENT_SEARCH_INDEX_VERSION &&
          readStringOrEmpty(current[0], "snapshot_end_version") ===
            capturedVersion
        ) {
          return "skipped";
        }
        if (projection === null) {
          await deleteDocumentSearchIndexInTransaction(lockedExecSql, localId);
          return "skipped";
        }
        await upsertDocumentSearchIndexInTransaction({
          execSql: lockedExecSql,
          indexVersion: DOCUMENT_SEARCH_INDEX_VERSION,
          localId,
          projection,
          snapshotEndVersion: capturedVersion,
        });
        return "indexed";
      },
      { behavior: "immediate" },
    ),
  );
}

export async function indexOnePersistedDocument(input: {
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
  readonly execSql: ExecSql;
  readonly localId: string;
  readonly shouldAbort: () => boolean;
}): Promise<boolean> {
  for (let attempt = 0; attempt <= MAX_CONCURRENT_VERSION_RETRIES; attempt++) {
    if (input.shouldAbort()) {
      return false;
    }
    const outcome = await attemptIndexPersistedDocument(input);
    if (outcome === "indexed") {
      return true;
    }
    if (outcome === "skipped") {
      return false;
    }
  }
  return false;
}
