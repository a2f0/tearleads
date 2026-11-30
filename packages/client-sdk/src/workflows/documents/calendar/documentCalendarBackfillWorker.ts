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
  deleteDocumentCalendarIndexInTransaction,
  upsertDocumentCalendarIndexInTransaction,
} from "../../../data/persistence/documents/internal/documentCalendarIndexPersistence";
import { DOCUMENT_CALENDAR_INDEX_TABLE } from "../../../data/sqlite/schema/documentCalendarSchema";
import { getClientSQLitePersistenceRuntime } from "../../../data/sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  runSerializedSqlMutation,
  type SqlRow,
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
    indexedCount: readNumber(rows[0], "indexed_count"),
    totalCount: readNumber(rows[0], "total_count"),
  };
}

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
             ${HYDRATED_DOCUMENTS_FROM}
             WHERE d.local_id = ?
               AND ${where.sql}
             LIMIT 1`,
            [localId, ...where.bind],
          );
          if (stillIndexable.length === 0) {
            await deleteDocumentCalendarIndexInTransaction(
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
    const localId = readString(row, "local_id");
    return localId ? [localId] : [];
  });
}

type IndexCalendarAttemptOutcome = "indexed" | "retry" | "skipped";

async function cleanupMissingCalendarCandidate(input: {
  readonly execSql: ExecSql;
  readonly indexableKinds: ReadonlyArray<StoredDocumentKind>;
  readonly localId: string;
}): Promise<void> {
  const where = buildIndexableKindsWhere(input.indexableKinds);
  await runSerializedSqlMutation(input.execSql, async (lockedExecSql) =>
    getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
      async () => {
        const stillIndexable = await lockedExecSql(
          `SELECT 1 AS present
           ${HYDRATED_DOCUMENTS_FROM}
           WHERE d.local_id = ?
             AND ${where.sql}
           LIMIT 1`,
          [input.localId, ...where.bind],
        );
        if (stillIndexable.length === 0) {
          await deleteDocumentCalendarIndexInTransaction(
            lockedExecSql,
            input.localId,
          );
        }
      },
      { behavior: "immediate" },
    ),
  );
}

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
  const where = buildIndexableKindsWhere(indexableKinds);
  const liveRows = await lockedExecSql(
    `SELECT doc.snapshot_end_version AS snapshot_end_version
     ${HYDRATED_DOCUMENTS_FROM}
     WHERE d.local_id = ?
       AND ${where.sql}
     LIMIT 1`,
    [localId, ...where.bind],
  );
  const liveRow = liveRows[0];
  if (!liveRow) {
    await deleteDocumentCalendarIndexInTransaction(lockedExecSql, localId);
    return "skipped";
  }
  const liveVersion = readStringOrEmpty(liveRow, "snapshot_end_version");
  if (liveVersion !== capturedVersion) {
    return "retry";
  }
  const current = await lockedExecSql(
    `SELECT index_version, snapshot_end_version
     FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}"
     WHERE local_id = ?
     LIMIT 1`,
    [localId],
  );
  if (
    current[0] &&
    readNumber(current[0], "index_version") ===
      DOCUMENT_CALENDAR_INDEX_VERSION &&
    readStringOrEmpty(current[0], "snapshot_end_version") === capturedVersion
  ) {
    return "skipped";
  }
  // Even when `extractCalendarItems` dynamically returns `null`, stamp an empty
  // ledger row for the current `(index_version, snapshot_end_version)` so later
  // backfill passes do not repeatedly restore this document's history.
  await upsertDocumentCalendarIndexInTransaction({
    execSql: lockedExecSql,
    indexVersion: DOCUMENT_CALENDAR_INDEX_VERSION,
    localId,
    projection: projection ?? EMPTY_CALENDAR_PROJECTION,
    snapshotEndVersion: capturedVersion,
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
    await cleanupMissingCalendarCandidate({ execSql, indexableKinds, localId });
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
