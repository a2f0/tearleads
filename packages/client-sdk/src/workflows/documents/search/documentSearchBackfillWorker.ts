import type { resolveDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import { extractStoredDocumentSearchProjection } from "../../../data/documents/documentSearchExtractor";
import { DOCUMENT_SEARCH_INDEX_VERSION } from "../../../data/documents/documentSearchProjection";
import { HIDDEN_DOCUMENT_SUMMARY_KINDS } from "../../../data/documents/documentSummary";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  readDocumentSearchIndexEntryState,
  removeDocumentSearchIndexEntryInTransaction,
  writeDocumentSearchIndexEntryInTransaction,
} from "../../../data/persistence/documents/internal/documentSearchIndexPersistence";
import {
  readRowNonEmptyString,
  readRowNumber,
} from "../../../data/sqlite/rows/sqlRowReaders";
import { DOCUMENT_SEARCH_CONTENT_TABLE } from "../../../data/sqlite/schema/documentSearchSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  runSerializedSqlMutation,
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

// Scalar subquery: the live version of one hydrated, indexable document.
const LIVE_VERSION_SQL = `
  SELECT doc.snapshot_end_version
  ${HYDRATED_INDEXABLE_DOCUMENTS_FROM}
  WHERE d.local_id = ?
    AND ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}
  LIMIT 1`;

function readEntryState(lockedExecSql: ExecSql, localId: string) {
  return readDocumentSearchIndexEntryState({
    execSql: lockedExecSql,
    liveVersionBind: [localId],
    liveVersionSql: LIVE_VERSION_SQL,
    localId,
  });
}

/** Removes a document's entry unless the document is indexable again. */
async function removeEntryUnlessIndexable(
  execSql: ExecSql,
  localId: string,
): Promise<void> {
  await runSerializedSqlMutation(execSql, async (lockedExecSql) =>
    getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async () => {
        const state = await readEntryState(lockedExecSql, localId);
        if (state.liveVersion === null) {
          await removeDocumentSearchIndexEntryInTransaction(
            lockedExecSql,
            localId,
            state,
          );
        }
      },
      { behavior: "immediate" },
    ),
  );
}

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
    indexedCount: readRowNumber(rows[0], "indexed_count"),
    totalCount: readRowNumber(rows[0], "total_count"),
  };
}

export interface DocumentSearchIndexPassState
  extends DocumentSearchBackfillProgress {
  /** Stored entries whose document is no longer indexable. */
  readonly orphanCount: number;
}

/**
 * What a pass starts from, in one scan: the progress counts and how many
 * stored entries no indexable document claims. Every stored entry joins at
 * most one indexable document, so the entries the scan did not reach are the
 * orphans.
 */
export async function readSearchIndexPassState(
  execSql: ExecSql,
): Promise<DocumentSearchIndexPassState> {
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
       ) AS indexed_count,
       (SELECT COUNT(*) FROM "${DOCUMENT_SEARCH_CONTENT_TABLE}")
         - COUNT(s.local_id) AS orphan_count
     ${HYDRATED_INDEXABLE_DOCUMENTS_FROM}
     LEFT JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" s
       ON s.local_id = d.local_id
     WHERE ${HYDRATED_INDEXABLE_DOCUMENTS_WHERE}`,
    [DOCUMENT_SEARCH_INDEX_VERSION],
  );
  return {
    indexedCount: readRowNumber(rows[0], "indexed_count"),
    orphanCount: readRowNumber(rows[0], "orphan_count"),
    totalCount: readRowNumber(rows[0], "total_count"),
  };
}

/**
 * Removes the stored entries whose document is no longer indexable. Returns
 * true when the run was aborted first. Call it only when
 * `readSearchIndexPassState` counted orphans: it scans every stored entry.
 */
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
    const localId = readRowNonEmptyString(row, "local_id");
    return localId ? [localId] : [];
  });
  for (const localId of orphanIds) {
    if (shouldAbort()) {
      return true;
    }
    await removeEntryUnlessIndexable(execSql, localId);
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
    const localId = readRowNonEmptyString(row, "local_id");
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
    await removeEntryUnlessIndexable(execSql, localId);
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
        // One read under the lock: the live version, the stored entry, and
        // the FTS5 tables to keep in step.
        const state = await readEntryState(lockedExecSql, localId);
        if (state.liveVersion === null) {
          await removeDocumentSearchIndexEntryInTransaction(
            lockedExecSql,
            localId,
            state,
          );
          return "skipped";
        }
        // A newer edit committed while we were restoring history: retry against
        // the latest snapshot instead of stamping stale text with a newer version.
        if (state.liveVersion !== capturedVersion) {
          return "retry";
        }
        if (
          state.entry?.indexVersion === DOCUMENT_SEARCH_INDEX_VERSION &&
          state.entry.snapshotEndVersion === capturedVersion
        ) {
          return "skipped";
        }
        if (projection === null) {
          await removeDocumentSearchIndexEntryInTransaction(
            lockedExecSql,
            localId,
            state,
          );
          return "skipped";
        }
        await writeDocumentSearchIndexEntryInTransaction({
          execSql: lockedExecSql,
          indexVersion: DOCUMENT_SEARCH_INDEX_VERSION,
          localId,
          projection,
          snapshotEndVersion: capturedVersion,
          state,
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
