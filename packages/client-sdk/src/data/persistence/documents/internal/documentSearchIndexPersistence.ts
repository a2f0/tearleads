import {
  DOCUMENT_SEARCH_INDEX_VERSION,
  type DocumentSearchProjection,
} from "../../../documents/documentSearchProjection";
import { readRowString } from "../../../sqlite/rows/sqlRowReaders";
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

type SearchFtsTableName = (typeof DOCUMENT_SEARCH_FTS_TABLES)[number];

// Unlike readRowNumber, a missing rowid reads as null rather than 0, so the
// caller can tell "no row" from a real rowid.
function readNumber(row: SqlRow, key: string): number | null {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function listExistingFtsTables(
  execSql: ExecSql,
): Promise<SearchFtsTableName[]> {
  const rows = await execSql(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN (?, ?)`,
    [DOCUMENT_SEARCH_FTS_WORD_TABLE, DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE],
  );
  const found = new Set(rows.map((row) => readRowString(row, "name")));
  return DOCUMENT_SEARCH_FTS_TABLES.filter((table) => found.has(table));
}

async function hasSearchContentTable(execSql: ExecSql): Promise<boolean> {
  const rows = await execSql(
    `SELECT 1 AS present FROM sqlite_master
      WHERE type = 'table' AND name = ? LIMIT 1`,
    [DOCUMENT_SEARCH_CONTENT_TABLE],
  );
  return rows.length > 0;
}

async function loadExistingSearchContentRow(
  execSql: ExecSql,
  localId: string,
): Promise<StoredSearchContentRow | null> {
  const rows = await execSql(
    `SELECT search_rowid, title, structured_text, attachment_text, body_text, type_text
      FROM "${DOCUMENT_SEARCH_CONTENT_TABLE}"
      WHERE local_id = ?
      LIMIT 1`,
    [localId],
  );
  const row = rows[0];
  if (!row) {
    return null;
  }
  const rowid = readNumber(row, "search_rowid");
  if (rowid === null) {
    return null;
  }
  return {
    attachmentText: readRowString(row, "attachment_text"),
    bodyText: readRowString(row, "body_text"),
    rowid,
    structuredText: readRowString(row, "structured_text"),
    title: readRowString(row, "title"),
    typeText: readRowString(row, "type_text"),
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
 * Atomically upsert a document's search content and any present FTS5 virtual
 * indexes inside an already-open write transaction.
 */
export async function upsertDocumentSearchIndexInTransaction(input: {
  readonly execSql: ExecSql;
  readonly indexVersion?: number | undefined;
  readonly localId: string;
  readonly projection: DocumentSearchProjection;
  readonly snapshotEndVersion?: string | undefined;
}): Promise<void> {
  const { execSql, localId, projection } = input;
  const indexVersion = input.indexVersion ?? DOCUMENT_SEARCH_INDEX_VERSION;
  const snapshotEndVersion = input.snapshotEndVersion ?? "";
  if (!(await hasSearchContentTable(execSql))) {
    return;
  }

  const ftsTables = await listExistingFtsTables(execSql);
  const existing = await loadExistingSearchContentRow(execSql, localId);
  if (existing) {
    if (ftsTables.length > 0) {
      await deleteFtsEntries(execSql, ftsTables, existing);
    }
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
        indexVersion,
        snapshotEndVersion,
        localId,
      ],
    );
    if (ftsTables.length > 0) {
      await insertFtsEntries(execSql, ftsTables, existing.rowid, projection);
    }
    return;
  }

  await execSql(
    `INSERT INTO "${DOCUMENT_SEARCH_CONTENT_TABLE}"
       (local_id, title, structured_text, attachment_text, body_text, type_text, index_version, snapshot_end_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      localId,
      projection.title,
      projection.structuredText,
      projection.attachmentText,
      projection.bodyText,
      projection.typeText,
      indexVersion,
      snapshotEndVersion,
    ],
  );
  if (ftsTables.length === 0) {
    return;
  }
  const inserted = await loadExistingSearchContentRow(execSql, localId);
  if (inserted) {
    await insertFtsEntries(execSql, ftsTables, inserted.rowid, projection);
  }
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
  if (!(await hasSearchContentTable(execSql))) {
    return;
  }

  const existing = await loadExistingSearchContentRow(execSql, localId);
  if (!existing) {
    return;
  }

  const ftsTables = await listExistingFtsTables(execSql);
  if (ftsTables.length > 0) {
    await deleteFtsEntries(execSql, ftsTables, existing);
  }
  await execSql(
    `DELETE FROM "${DOCUMENT_SEARCH_CONTENT_TABLE}" WHERE local_id = ?`,
    [localId],
  );
}
