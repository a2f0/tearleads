import type { DocumentSearchProjection } from "../../../documents/documentSearchProjection";
import {
  readRowNullableString,
  readRowNumber,
  readRowString,
} from "../../../sqlite/rows/sqlRowReaders";
import {
  DOCUMENT_SEARCH_CONTENT_TABLE,
  DOCUMENT_SEARCH_FTS_TABLES,
  DOCUMENT_SEARCH_FTS_TRIGRAM_DDL,
  DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  DOCUMENT_SEARCH_FTS_WORD_DDL,
  DOCUMENT_SEARCH_FTS_WORD_TABLE,
  documentSearchTables,
} from "../../../sqlite/schema/documentSearchSchema";
import { getClientSQLitePersistenceRuntime } from "../../../sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  ensureSqlTables,
  runOncePerConnection,
  runSerializedSqlMutation,
  type SqlRow,
} from "../../../sqlite/sqlSchema";

interface StoredSearchContentRow {
  readonly attachmentText: string;
  readonly bodyText: string;
  readonly rowid: number;
  readonly structuredText: string;
  readonly title: string;
  readonly typeText: string;
}

/** A stored content row with the versions it was indexed at. */
interface StoredSearchIndexEntry extends StoredSearchContentRow {
  readonly indexVersion: number;
  readonly snapshotEndVersion: string;
}

type SearchFtsTableName = (typeof DOCUMENT_SEARCH_FTS_TABLES)[number];

/**
 * What one write to a document's search entry needs, read in one statement
 * inside the transaction that writes it.
 */
export interface DocumentSearchIndexEntryState {
  /** The stored entry, or null when the document has none. */
  readonly entry: StoredSearchIndexEntry | null;
  /**
   * The FTS5 tables that exist now. A local backup restore drops them until
   * the next schema ensure rebuilds them from the content table, so a write
   * reads the list under its own transaction instead of trusting an earlier
   * one.
   */
  readonly ftsTables: ReadonlyArray<SearchFtsTableName>;
  /**
   * The `snapshot_end_version` of the hydrated, indexable document, or null
   * when the document is not one.
   */
  readonly liveVersion: string | null;
}

// Unlike readRowNumber, a missing rowid reads as null rather than 0, so the
// caller can tell "no row" from a real rowid.
function readNumber(row: SqlRow, key: string): number | null {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

// The table names are constants of this build, so they are inlined: the
// subquery then folds into any statement without shifting its binds.
const EXISTING_FTS_TABLES_SQL = `(
  SELECT group_concat(name) FROM sqlite_master
   WHERE type = 'table'
     AND name IN ('${DOCUMENT_SEARCH_FTS_WORD_TABLE}', '${DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE}')
)`;

function readFtsTables(row: SqlRow | undefined): SearchFtsTableName[] {
  const found = new Set(readRowString(row, "fts_tables").split(","));
  return DOCUMENT_SEARCH_FTS_TABLES.filter((table) => found.has(table));
}

async function listExistingFtsTables(
  execSql: ExecSql,
): Promise<SearchFtsTableName[]> {
  const rows = await execSql(`SELECT ${EXISTING_FTS_TABLES_SQL} AS fts_tables`);
  return readFtsTables(rows[0]);
}

const ENTRY_COLUMNS_SQL = `s.search_rowid AS search_rowid,
       s.title AS title,
       s.structured_text AS structured_text,
       s.attachment_text AS attachment_text,
       s.body_text AS body_text,
       s.type_text AS type_text,
       s.index_version AS index_version,
       s.snapshot_end_version AS snapshot_end_version`;

function readEntry(row: SqlRow | undefined): StoredSearchIndexEntry | null {
  const rowid = row ? readNumber(row, "search_rowid") : null;
  if (!row || rowid === null) {
    return null;
  }
  return {
    attachmentText: readRowString(row, "attachment_text"),
    bodyText: readRowString(row, "body_text"),
    indexVersion: readRowNumber(row, "index_version"),
    rowid,
    snapshotEndVersion: readRowString(row, "snapshot_end_version"),
    structuredText: readRowString(row, "structured_text"),
    title: readRowString(row, "title"),
    typeText: readRowString(row, "type_text"),
  };
}

/**
 * Reads a document's search entry state inside an already-open write
 * transaction: whether the document is still indexable and at which version,
 * its stored entry, and the FTS5 tables to keep in step. `liveVersionSql` is
 * a scalar subquery selecting the document's live `snapshot_end_version`, and
 * no row when the document is not indexable.
 */
export async function readDocumentSearchIndexEntryState(input: {
  readonly execSql: ExecSql;
  readonly liveVersionBind: ReadonlyArray<string | number>;
  readonly liveVersionSql: string;
  readonly localId: string;
}): Promise<DocumentSearchIndexEntryState> {
  const rows = await input.execSql(
    `SELECT
       (${input.liveVersionSql}) AS live_version,
       ${EXISTING_FTS_TABLES_SQL} AS fts_tables,
       ${ENTRY_COLUMNS_SQL}
     FROM (SELECT 1) AS one
     LEFT JOIN "${DOCUMENT_SEARCH_CONTENT_TABLE}" s
       ON s.local_id = ?`,
    [...input.liveVersionBind, input.localId],
  );
  const row = rows[0];
  return {
    entry: readEntry(row),
    ftsTables: readFtsTables(row),
    liveVersion: readRowNullableString(row, "live_version"),
  };
}

async function deleteFtsEntries(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<SearchFtsTableName>,
  row: StoredSearchContentRow,
): Promise<void> {
  for (const table of ftsTables) {
    if (table === DOCUMENT_SEARCH_FTS_WORD_TABLE) {
      await execSql(
        `INSERT INTO "${table}"("${table}", rowid, title, structured_text, attachment_text, body_text, type_text)
         VALUES('delete', ?, ?, ?, ?, ?, ?)`,
        [
          row.rowid,
          row.title,
          row.structuredText,
          row.attachmentText,
          row.bodyText,
          row.typeText,
        ],
      );
      continue;
    }
    await execSql(
      `INSERT INTO "${table}"("${table}", rowid, title, structured_text, attachment_text, body_text)
       VALUES('delete', ?, ?, ?, ?, ?)`,
      [
        row.rowid,
        row.title,
        row.structuredText,
        row.attachmentText,
        row.bodyText,
      ],
    );
  }
}

async function insertFtsEntries(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<SearchFtsTableName>,
  rowid: number,
  projection: DocumentSearchProjection,
): Promise<void> {
  for (const table of ftsTables) {
    if (table === DOCUMENT_SEARCH_FTS_WORD_TABLE) {
      await execSql(
        `INSERT INTO "${table}"(rowid, title, structured_text, attachment_text, body_text, type_text)
         VALUES(?, ?, ?, ?, ?, ?)`,
        [
          rowid,
          projection.title,
          projection.structuredText,
          projection.attachmentText,
          projection.bodyText,
          projection.typeText,
        ],
      );
      continue;
    }
    await execSql(
      `INSERT INTO "${table}"(rowid, title, structured_text, attachment_text, body_text)
       VALUES(?, ?, ?, ?, ?)`,
      [
        rowid,
        projection.title,
        projection.structuredText,
        projection.attachmentText,
        projection.bodyText,
      ],
    );
  }
}

const FTS_TABLE_SPECS: ReadonlyArray<{
  readonly ddl: string;
  readonly table: SearchFtsTableName;
}> = [
  { ddl: DOCUMENT_SEARCH_FTS_WORD_DDL, table: DOCUMENT_SEARCH_FTS_WORD_TABLE },
  {
    ddl: DOCUMENT_SEARCH_FTS_TRIGRAM_DDL,
    table: DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
  },
];

async function ensureMissingFtsTablesInTransaction(
  lockedExecSql: ExecSql,
): Promise<void> {
  const existing = new Set(await listExistingFtsTables(lockedExecSql));
  const missing = FTS_TABLE_SPECS.filter((spec) => !existing.has(spec.table));
  if (missing.length === 0) {
    return;
  }

  for (const spec of missing) {
    await lockedExecSql(spec.ddl);
  }

  const countRows = await lockedExecSql(
    `SELECT 1 AS has_rows FROM "${DOCUMENT_SEARCH_CONTENT_TABLE}" LIMIT 1`,
  );
  if (countRows.length === 0) {
    return;
  }

  for (const spec of missing) {
    await lockedExecSql(
      `INSERT INTO "${spec.table}"("${spec.table}") VALUES('rebuild')`,
    );
  }
}

/**
 * Ensure the regular search backing table and both external-content FTS5
 * virtual tables exist. When either FTS5 virtual table is created over an
 * already-populated `document_search_content` table (e.g., on first search
 * or after a local backup restore), rebuild that virtual table immediately.
 */
export async function ensureDocumentSearchSchema(
  execSql: ExecSql,
): Promise<void> {
  await runOncePerConnection(
    execSql,
    "ensure:document-search-fts",
    async () => {
      await ensureSqlTables(execSql, documentSearchTables);
      await runSerializedSqlMutation(execSql, async (lockedExecSql) =>
        getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
          async () => {
            await ensureMissingFtsTablesInTransaction(lockedExecSql);
          },
          { behavior: "immediate" },
        ),
      );
    },
  );
}

/**
 * Atomically write a document's search content and the FTS5 indexes `state`
 * lists, inside the write transaction that read `state`.
 */
export async function writeDocumentSearchIndexEntryInTransaction(input: {
  readonly execSql: ExecSql;
  readonly indexVersion: number;
  readonly localId: string;
  readonly projection: DocumentSearchProjection;
  readonly snapshotEndVersion: string;
  readonly state: Pick<DocumentSearchIndexEntryState, "entry" | "ftsTables">;
}): Promise<void> {
  const { execSql, localId, projection } = input;
  const { entry, ftsTables } = input.state;
  if (entry) {
    await deleteFtsEntries(execSql, ftsTables, entry);
    await execSql(
      `UPDATE "${DOCUMENT_SEARCH_CONTENT_TABLE}"
          SET title = ?,
              structured_text = ?,
              attachment_text = ?,
              body_text = ?,
              type_text = ?,
              index_version = ?,
              snapshot_end_version = ?
        WHERE local_id = ?`,
      [
        projection.title,
        projection.structuredText,
        projection.attachmentText,
        projection.bodyText,
        projection.typeText,
        input.indexVersion,
        input.snapshotEndVersion,
        localId,
      ],
    );
    await insertFtsEntries(execSql, ftsTables, entry.rowid, projection);
    return;
  }

  const inserted = await execSql(
    `INSERT INTO "${DOCUMENT_SEARCH_CONTENT_TABLE}"
       (local_id, title, structured_text, attachment_text, body_text, type_text, index_version, snapshot_end_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING search_rowid`,
    [
      localId,
      projection.title,
      projection.structuredText,
      projection.attachmentText,
      projection.bodyText,
      projection.typeText,
      input.indexVersion,
      input.snapshotEndVersion,
    ],
  );
  const rowid = inserted[0] ? readNumber(inserted[0], "search_rowid") : null;
  if (rowid === null) {
    throw new Error("Search: the inserted content row returned no rowid.");
  }
  await insertFtsEntries(execSql, ftsTables, rowid, projection);
}

/**
 * Atomically remove the search entry `state` holds, with its FTS5 entries,
 * inside the write transaction that read `state`.
 */
export async function removeDocumentSearchIndexEntryInTransaction(
  execSql: ExecSql,
  localId: string,
  state: Pick<DocumentSearchIndexEntryState, "entry" | "ftsTables">,
): Promise<void> {
  if (!state.entry) {
    return;
  }
  await deleteFtsEntries(execSql, state.ftsTables, state.entry);
  await execSql(
    `DELETE FROM "${DOCUMENT_SEARCH_CONTENT_TABLE}" WHERE local_id = ?`,
    [localId],
  );
}

/**
 * Atomically remove a document's search content and any present FTS5 entries
 * inside an already-open write transaction. Safe to call even if search tables
 * have not yet been initialized.
 */
export async function deleteDocumentSearchIndexInTransaction(
  execSql: ExecSql,
  localId: string,
): Promise<void> {
  // One probe answers for the content table and both FTS5 tables.
  const tables = await execSql(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN (?, ?, ?)`,
    [
      DOCUMENT_SEARCH_CONTENT_TABLE,
      DOCUMENT_SEARCH_FTS_WORD_TABLE,
      DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
    ],
  );
  const found = new Set(tables.map((row) => readRowString(row, "name")));
  if (!found.has(DOCUMENT_SEARCH_CONTENT_TABLE)) {
    return;
  }
  const rows = await execSql(
    `SELECT ${ENTRY_COLUMNS_SQL}
       FROM "${DOCUMENT_SEARCH_CONTENT_TABLE}" s
      WHERE s.local_id = ?
      LIMIT 1`,
    [localId],
  );
  await removeDocumentSearchIndexEntryInTransaction(execSql, localId, {
    entry: readEntry(rows[0]),
    ftsTables: DOCUMENT_SEARCH_FTS_TABLES.filter((table) => found.has(table)),
  });
}
