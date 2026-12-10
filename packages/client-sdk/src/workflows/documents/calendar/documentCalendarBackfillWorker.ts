import { extractStoredDocumentCalendarProjection } from "../../../data/documents/documentCalendarExtractor";
import {
  DOCUMENT_CALENDAR_INDEX_VERSION,
  type NormalizedDocumentCalendarProjection,
} from "../../../data/documents/documentCalendarProjection";
import type {
  resolveDocumentProjectorRegistry,
  StoredDocumentKind,
} from "../../../data/documents/documentKinds";
import { HIDDEN_DOCUMENT_SUMMARY_KINDS } from "../../../data/documents/documentSummary";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  readDocumentCalendarIndexEntryState,
  removeDocumentCalendarIndexEntryInTransaction,
  writeDocumentCalendarIndexEntryInTransaction,
} from "../../../data/persistence/documents/internal/documentCalendarIndexPersistence";
import {
  readRowNonEmptyString,
  readRowNumber,
} from "../../../data/sqlite/rows/sqlRowReaders";
import { DOCUMENT_CALENDAR_INDEX_TABLE } from "../../../data/sqlite/schema/documentCalendarSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  runSerializedSqlMutation,
} from "../../../data/sqlite/sqlSchema";
import { restorePersistedDocumentContent } from "../historyContent";

export interface DocumentCalendarBackfillProgress {
  readonly indexedCount: number;
  readonly totalCount: number;
}

export const CALENDAR_BACKFILL_BATCH_SIZE = 16;
const MAX_CONCURRENT_VERSION_RETRIES = 2;

const EMPTY_CALENDAR_PROJECTION: NormalizedDocumentCalendarProjection = {
  items: [],
  source: null,
};

const HIDDEN_KIND_SET: ReadonlySet<string> = new Set(
  HIDDEN_DOCUMENT_SUMMARY_KINDS,
);

const HYDRATED_DOCUMENTS_FROM = `
  FROM document_projection d
  INNER JOIN documents doc
    ON doc.app_kind = 'documents'
   AND doc.local_id = d.local_id
`;

function buildIndexableKindsWhere(
  indexableKinds: ReadonlyArray<StoredDocumentKind>,
): { readonly bind: string[]; readonly sql: string } {
  const placeholders = indexableKinds.map(() => "?").join(", ");
  return {
    bind: [...indexableKinds],
    sql: `
      d.document_kind IN (${placeholders})
      AND NOT (doc.document_id IS NOT NULL AND doc.snapshot_end_version = '')
    `,
  };
}

function readEntryState(
  lockedExecSql: ExecSql,
  indexableKinds: ReadonlyArray<StoredDocumentKind>,
  localId: string,
) {
  const where = buildIndexableKindsWhere(indexableKinds);
  return readDocumentCalendarIndexEntryState({
    execSql: lockedExecSql,
    liveVersionBind: [localId, ...where.bind],
    // Scalar subquery: the live version of one hydrated, indexable document.
    liveVersionSql: `
      SELECT doc.snapshot_end_version
      ${HYDRATED_DOCUMENTS_FROM}
      WHERE d.local_id = ?
        AND ${where.sql}
      LIMIT 1`,
    localId,
  });
}

/** Removes a document's entry unless the document is indexable again. */
async function removeEntryUnlessIndexable(input: {
  readonly execSql: ExecSql;
  readonly indexableKinds: ReadonlyArray<StoredDocumentKind>;
  readonly localId: string;
}): Promise<void> {
  const { indexableKinds, localId } = input;
  await runSerializedSqlMutation(input.execSql, async (lockedExecSql) =>
    getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async () => {
        const state = await readEntryState(
          lockedExecSql,
          indexableKinds,
          localId,
        );
        if (state.liveVersion === null) {
          await removeDocumentCalendarIndexEntryInTransaction(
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

export function resolveIndexableCalendarKinds(
  documentProjectors: ReturnType<typeof resolveDocumentProjectorRegistry>,
): StoredDocumentKind[] {
  return documentProjectors
    .getCalendarDocumentKinds()
    .filter((kind) => !HIDDEN_KIND_SET.has(kind));
}

export async function readCalendarIndexCounts(
  execSql: ExecSql,
  indexableKinds: ReadonlyArray<StoredDocumentKind>,
): Promise<DocumentCalendarBackfillProgress> {
  if (indexableKinds.length === 0) {
    return { indexedCount: 0, totalCount: 0 };
  }
  const where = buildIndexableKindsWhere(indexableKinds);
  const rows = await execSql(
    `SELECT
       COUNT(*) AS total_count,
       COALESCE(
         SUM(
           CASE
             WHEN ci.index_version = ?
               AND ci.snapshot_end_version = doc.snapshot_end_version
             THEN 1
             ELSE 0
           END
         ),
         0
       ) AS indexed_count
     ${HYDRATED_DOCUMENTS_FROM}
     LEFT JOIN "${DOCUMENT_CALENDAR_INDEX_TABLE}" ci
       ON ci.local_id = d.local_id
     WHERE ${where.sql}`,
    [DOCUMENT_CALENDAR_INDEX_VERSION, ...where.bind],
  );
  return {
    indexedCount: readRowNumber(rows[0], "indexed_count"),
    totalCount: readRowNumber(rows[0], "total_count"),
  };
}

export interface DocumentCalendarIndexPassState
  extends DocumentCalendarBackfillProgress {
  /** Stored entries whose document is no longer indexable. */
  readonly orphanCount: number;
}

/**
 * What a pass starts from, in one scan: the progress counts and how many
 * stored entries no indexable document claims. Every stored entry joins at
 * most one indexable document, so the entries the scan did not reach are the
 * orphans.
 */
export async function readCalendarIndexPassState(
  execSql: ExecSql,
  indexableKinds: ReadonlyArray<StoredDocumentKind>,
): Promise<DocumentCalendarIndexPassState> {
  const where = buildIndexableKindsWhere(indexableKinds);
  const rows = await execSql(
    `SELECT
       COUNT(*) AS total_count,
       COALESCE(
         SUM(
           CASE
             WHEN ci.index_version = ?
               AND ci.snapshot_end_version = doc.snapshot_end_version
             THEN 1
             ELSE 0
           END
         ),
         0
       ) AS indexed_count,
       (SELECT COUNT(*) FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}")
         - COUNT(ci.local_id) AS orphan_count
     ${HYDRATED_DOCUMENTS_FROM}
     LEFT JOIN "${DOCUMENT_CALENDAR_INDEX_TABLE}" ci
       ON ci.local_id = d.local_id
     WHERE ${where.sql}`,
    [DOCUMENT_CALENDAR_INDEX_VERSION, ...where.bind],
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
 * `readCalendarIndexPassState` counted orphans: it scans every stored entry.
 */
export async function pruneOrphanedCalendarEntries(
  execSql: ExecSql,
  indexableKinds: ReadonlyArray<StoredDocumentKind>,
  shouldAbort: () => boolean,
): Promise<boolean> {
  if (shouldAbort()) {
    return true;
  }
  if (indexableKinds.length === 0) {
    return false;
  }
  const where = buildIndexableKindsWhere(indexableKinds);
  const orphanRows = await execSql(
    `SELECT ci.local_id AS local_id
     FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}" ci
     WHERE NOT EXISTS (
       SELECT 1
       ${HYDRATED_DOCUMENTS_FROM}
       WHERE d.local_id = ci.local_id
         AND ${where.sql}
     )`,
    where.bind,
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
    await removeEntryUnlessIndexable({ execSql, indexableKinds, localId });
  }
  return false;
}

export async function listUnindexedCalendarCandidateIds(
  execSql: ExecSql,
  indexableKinds: ReadonlyArray<StoredDocumentKind>,
  afterLocalId: string | null,
): Promise<string[]> {
  if (indexableKinds.length === 0) {
    return [];
  }
  const where = buildIndexableKindsWhere(indexableKinds);
  const bind: Array<string | number> = [
    ...where.bind,
    DOCUMENT_CALENDAR_INDEX_VERSION,
  ];
  const cursorSql = afterLocalId === null ? "" : "AND d.local_id > ?";
  if (afterLocalId !== null) {
    bind.push(afterLocalId);
  }
  bind.push(CALENDAR_BACKFILL_BATCH_SIZE);

  const rows = await execSql(
    `SELECT d.local_id AS local_id
     ${HYDRATED_DOCUMENTS_FROM}
     LEFT JOIN "${DOCUMENT_CALENDAR_INDEX_TABLE}" ci
       ON ci.local_id = d.local_id
     WHERE ${where.sql}
       AND (
         ci.local_id IS NULL
         OR ci.index_version != ?
         OR ci.snapshot_end_version != doc.snapshot_end_version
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

type IndexCalendarAttemptOutcome = "indexed" | "retry" | "skipped";

async function commitCalendarProjectionInTransaction(input: {
  readonly capturedVersion: string;
  readonly indexableKinds: ReadonlyArray<StoredDocumentKind>;
  readonly localId: string;
  readonly lockedExecSql: ExecSql;
  readonly projection: ReturnType<
    typeof extractStoredDocumentCalendarProjection
  >;
}): Promise<IndexCalendarAttemptOutcome> {
  const {
    capturedVersion,
    indexableKinds,
    localId,
    lockedExecSql,
    projection,
  } = input;
  // One read under the lock: the live version, the stored entry, whether it
  // has items, and the FTS5 tables to keep in step.
  const state = await readEntryState(lockedExecSql, indexableKinds, localId);
  if (state.liveVersion === null) {
    await removeDocumentCalendarIndexEntryInTransaction(
      lockedExecSql,
      localId,
      state,
    );
    return "skipped";
  }
  if (state.liveVersion !== capturedVersion) {
    return "retry";
  }
  if (
    state.entry?.indexVersion === DOCUMENT_CALENDAR_INDEX_VERSION &&
    state.entry.snapshotEndVersion === capturedVersion
  ) {
    return "skipped";
  }
  // Even when `extractCalendarItems` dynamically returns `null`, stamp an empty
  // ledger row for the current `(index_version, snapshot_end_version)` so later
  // backfill passes do not repeatedly restore this document's history.
  await writeDocumentCalendarIndexEntryInTransaction({
    execSql: lockedExecSql,
    indexVersion: DOCUMENT_CALENDAR_INDEX_VERSION,
    localId,
    projection: projection ?? EMPTY_CALENDAR_PROJECTION,
    snapshotEndVersion: capturedVersion,
    state,
  });
  return "indexed";
}

async function attemptIndexPersistedCalendarDocument(input: {
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
  readonly execSql: ExecSql;
  readonly indexableKinds: ReadonlyArray<StoredDocumentKind>;
  readonly localId: string;
}): Promise<IndexCalendarAttemptOutcome> {
  const { documentProjectors, execSql, indexableKinds, localId } = input;
  const { document, historyRestoreState } =
    await sqlDocumentsPersistence.loadDocumentWithHistoryRestoreState(
      execSql,
      localId,
    );
  if (!document || !historyRestoreState) {
    await removeEntryUnlessIndexable({ execSql, indexableKinds, localId });
    return "skipped";
  }

  const capturedVersion = document.snapshotEndVersion;
  const doc = await restorePersistedDocumentContent(historyRestoreState).catch(
    () => null,
  );
  if (!doc) {
    return "skipped";
  }

  let projection: ReturnType<typeof extractStoredDocumentCalendarProjection>;
  try {
    projection = extractStoredDocumentCalendarProjection(
      doc,
      documentProjectors,
    );
  } catch {
    return "skipped";
  } finally {
    doc.free();
  }

  return runSerializedSqlMutation(execSql, async (lockedExecSql) =>
    getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      () =>
        commitCalendarProjectionInTransaction({
          capturedVersion,
          indexableKinds,
          localId,
          lockedExecSql,
          projection,
        }),
      { behavior: "immediate" },
    ),
  );
}

export async function indexOnePersistedCalendarDocument(input: {
  readonly documentProjectors: ReturnType<
    typeof resolveDocumentProjectorRegistry
  >;
  readonly execSql: ExecSql;
  readonly indexableKinds: ReadonlyArray<StoredDocumentKind>;
  readonly localId: string;
  readonly shouldAbort: () => boolean;
}): Promise<boolean> {
  for (let attempt = 0; attempt <= MAX_CONCURRENT_VERSION_RETRIES; attempt++) {
    if (input.shouldAbort()) {
      return false;
    }
    const outcome = await attemptIndexPersistedCalendarDocument(input);
    if (outcome === "indexed") {
      return true;
    }
    if (outcome === "skipped") {
      return false;
    }
  }
  return false;
}
