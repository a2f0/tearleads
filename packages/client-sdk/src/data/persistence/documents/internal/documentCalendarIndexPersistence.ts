import {
  type NormalizedDocumentCalendarItem,
  type NormalizedDocumentCalendarProjection,
  serializeCalendarExdates,
} from "../../../documents/documentCalendarProjection";
import {
  readRowNonEmptyString,
  readRowNullableString,
  readRowNumber,
  readRowString,
} from "../../../sqlite/rows/sqlRowReaders";
import {
  DOCUMENT_CALENDAR_INDEX_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_TABLES,
  DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_DDL,
  DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_WORD_DDL,
  DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
  DOCUMENT_CALENDAR_ITEMS_TABLE,
  documentCalendarTables,
} from "../../../sqlite/schema/documentCalendarSchema";
import { sqliteRowsPerStatement } from "../../../sqlite/sqliteBindBudget";
import { getClientSQLitePersistenceRuntime } from "../../../sqlite/sqlitePersistenceRuntime";
import {
  type ExecSql,
  ensureSqlTables,
  runOncePerConnection,
  runSerializedSqlMutation,
  type SqlRow,
} from "../../../sqlite/sqlSchema";

const CALENDAR_ITEM_COLUMN_COUNT = 17;
const CALENDAR_ITEMS_PER_INSERT = sqliteRowsPerStatement(
  CALENDAR_ITEM_COLUMN_COUNT,
);
const CALENDAR_ITEM_ROW_PLACEHOLDERS = `(${Array.from(
  { length: CALENDAR_ITEM_COLUMN_COUNT },
  () => "?",
).join(", ")})`;

type CalendarFtsTableName = (typeof DOCUMENT_CALENDAR_ITEMS_FTS_TABLES)[number];

const CALENDAR_FTS_TABLE_SPECS: ReadonlyArray<{
  readonly ddl: string;
  readonly table: CalendarFtsTableName;
}> = [
  {
    ddl: DOCUMENT_CALENDAR_ITEMS_FTS_WORD_DDL,
    table: DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
  },
  {
    ddl: DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_DDL,
    table: DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
  },
];

/**
 * What one write to a document's calendar entry needs, read in one statement
 * inside the transaction that writes it.
 */
export interface DocumentCalendarIndexEntryState {
  /** The versions the stored entry was indexed at, or null without one. */
  readonly entry: {
    readonly indexVersion: number;
    readonly snapshotEndVersion: string;
  } | null;
  /**
   * The FTS5 tables that exist now. A local backup restore drops them until
   * the next schema ensure rebuilds them from the items table, so a write
   * reads the list under its own transaction instead of trusting an earlier
   * one.
   */
  readonly ftsTables: ReadonlyArray<CalendarFtsTableName>;
  /** Whether the document has projected items, and so FTS5 entries. */
  readonly hasItems: boolean;
  /**
   * The `snapshot_end_version` of the hydrated, indexable document, or null
   * when the document is not one.
   */
  readonly liveVersion: string | null;
}

// The table names are constants of this build, so they are inlined: the
// subquery then folds into any statement without shifting its binds.
const EXISTING_CALENDAR_FTS_TABLES_SQL = `(
  SELECT group_concat(name) FROM sqlite_master
   WHERE type = 'table'
     AND name IN ('${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}', '${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}')
)`;

function readCalendarFtsTables(
  row: SqlRow | undefined,
): CalendarFtsTableName[] {
  const found = new Set(readRowString(row, "fts_tables").split(","));
  return DOCUMENT_CALENDAR_ITEMS_FTS_TABLES.filter((table) => found.has(table));
}

async function listExistingCalendarFtsTables(
  execSql: ExecSql,
): Promise<CalendarFtsTableName[]> {
  const rows = await execSql(
    `SELECT ${EXISTING_CALENDAR_FTS_TABLES_SQL} AS fts_tables`,
  );
  return readCalendarFtsTables(rows[0]);
}

/**
 * Reads a document's calendar entry state inside an already-open write
 * transaction: whether the document is still indexable and at which version,
 * its stored entry, whether it has items, and the FTS5 tables to keep in
 * step. `liveVersionSql` is a scalar subquery selecting the document's live
 * `snapshot_end_version`, and no row when the document is not indexable.
 */
export async function readDocumentCalendarIndexEntryState(input: {
  readonly execSql: ExecSql;
  readonly liveVersionBind: ReadonlyArray<string | number>;
  readonly liveVersionSql: string;
  readonly localId: string;
}): Promise<DocumentCalendarIndexEntryState> {
  const rows = await input.execSql(
    `SELECT
       (${input.liveVersionSql}) AS live_version,
       ${EXISTING_CALENDAR_FTS_TABLES_SQL} AS fts_tables,
       EXISTS (
         SELECT 1 FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}" i
          WHERE i.local_id = ?
       ) AS has_items,
       ci.local_id AS entry_local_id,
       ci.index_version AS index_version,
       ci.snapshot_end_version AS snapshot_end_version
     FROM (SELECT 1) AS one
     LEFT JOIN "${DOCUMENT_CALENDAR_INDEX_TABLE}" ci
       ON ci.local_id = ?`,
    [...input.liveVersionBind, input.localId, input.localId],
  );
  const row = rows[0];
  return {
    entry:
      readRowNonEmptyString(row, "entry_local_id") === null
        ? null
        : {
            indexVersion: readRowNumber(row, "index_version"),
            snapshotEndVersion: readRowString(row, "snapshot_end_version"),
          },
    ftsTables: readCalendarFtsTables(row),
    hasItems: readRowNumber(row, "has_items") === 1,
    liveVersion: readRowNullableString(row, "live_version"),
  };
}

/** Removes a document's items with their FTS5 entries. */
async function deleteCalendarItemsForDocument(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<CalendarFtsTableName>,
  localId: string,
): Promise<void> {
  await deleteCalendarFtsEntriesForDocument(execSql, ftsTables, localId);
  await execSql(
    `DELETE FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}" WHERE local_id = ?`,
    [localId],
  );
}

async function ensureMissingCalendarFtsTablesInTransaction(
  lockedExecSql: ExecSql,
): Promise<void> {
  const existing = new Set(await listExistingCalendarFtsTables(lockedExecSql));
  const missing = CALENDAR_FTS_TABLE_SPECS.filter(
    (spec) => !existing.has(spec.table),
  );
  if (missing.length === 0) {
    return;
  }

  for (const spec of missing) {
    await lockedExecSql(spec.ddl);
  }

  const countRows = await lockedExecSql(
    `SELECT 1 AS has_rows FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}" LIMIT 1`,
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

async function deleteCalendarFtsEntriesForDocument(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<CalendarFtsTableName>,
  localId: string,
): Promise<void> {
  for (const table of ftsTables) {
    await execSql(
      `INSERT INTO "${table}"("${table}", rowid, title, location, notes)
       SELECT 'delete', calendar_item_rowid, title, location, notes
         FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}"
        WHERE local_id = ?`,
      [localId],
    );
  }
}

async function insertCalendarFtsEntriesForDocument(
  execSql: ExecSql,
  ftsTables: ReadonlyArray<CalendarFtsTableName>,
  localId: string,
): Promise<void> {
  for (const table of ftsTables) {
    await execSql(
      `INSERT INTO "${table}"(rowid, title, location, notes)
       SELECT calendar_item_rowid, title, location, notes
         FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}"
        WHERE local_id = ?`,
      [localId],
    );
  }
}

function calendarItemBindValues(
  localId: string,
  item: NormalizedDocumentCalendarItem,
): Array<string | number | null> {
  return [
    localId,
    item.itemKey,
    item.category,
    item.title,
    item.allDay ? 1 : 0,
    item.startDate,
    item.startTime,
    item.endDate,
    item.endTime,
    item.timeZone,
    item.location,
    item.notes,
    item.repeat,
    item.repeatInterval,
    item.repeatUntil,
    serializeCalendarExdates(item.exdates),
    item.rowId,
  ];
}

/**
 * Ensure the local calendar projection index, item table, and external-content
 * FTS5 virtual tables exist on the active SQLite connection. When either FTS5
 * virtual table is created over an already-populated `document_calendar_items`
 * table (e.g., after upgrading from v19 or restoring a local backup), rebuild
 * that virtual table immediately.
 */
export async function ensureDocumentCalendarSchema(
  execSql: ExecSql,
): Promise<void> {
  await runOncePerConnection(
    execSql,
    "ensure:document-calendar-fts",
    async () => {
      await ensureSqlTables(execSql, documentCalendarTables);
      await runSerializedSqlMutation(execSql, async (lockedExecSql) =>
        getClientSQLitePersistenceRuntime(lockedExecSql).transaction(
          async () => {
            await ensureMissingCalendarFtsTablesInTransaction(lockedExecSql);
          },
          { behavior: "immediate" },
        ),
      );
    },
  );
}

/**
 * Atomically replace a document's calendar index metadata, projected items,
 * and the FTS5 indexes `state` lists, inside the write transaction that read
 * `state`.
 */
export async function writeDocumentCalendarIndexEntryInTransaction(input: {
  readonly execSql: ExecSql;
  readonly indexVersion: number;
  readonly localId: string;
  readonly projection: NormalizedDocumentCalendarProjection;
  readonly snapshotEndVersion: string;
  readonly state: Pick<
    DocumentCalendarIndexEntryState,
    "ftsTables" | "hasItems"
  >;
}): Promise<void> {
  const { execSql, localId, projection } = input;
  const { ftsTables, hasItems } = input.state;
  const isCalendarSource = projection.source !== null ? 1 : 0;
  await execSql(
    `INSERT INTO "${DOCUMENT_CALENDAR_INDEX_TABLE}"
       (local_id, index_version, snapshot_end_version, is_calendar_source,
        calendar_color, calendar_description, calendar_time_zone)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(local_id) DO UPDATE SET
       index_version = excluded.index_version,
       snapshot_end_version = excluded.snapshot_end_version,
       is_calendar_source = excluded.is_calendar_source,
       calendar_color = excluded.calendar_color,
       calendar_description = excluded.calendar_description,
       calendar_time_zone = excluded.calendar_time_zone`,
    [
      localId,
      input.indexVersion,
      input.snapshotEndVersion,
      isCalendarSource,
      projection.source?.color ?? null,
      projection.source?.description ?? null,
      projection.source?.timeZone ?? null,
    ],
  );

  // A document without items has no rows and no FTS5 entries to replace.
  if (hasItems) {
    await deleteCalendarItemsForDocument(execSql, ftsTables, localId);
  }

  for (
    let offset = 0;
    offset < projection.items.length;
    offset += CALENDAR_ITEMS_PER_INSERT
  ) {
    const batch = projection.items.slice(
      offset,
      offset + CALENDAR_ITEMS_PER_INSERT,
    );
    const valuesSql = batch
      .map(() => CALENDAR_ITEM_ROW_PLACEHOLDERS)
      .join(", ");
    await execSql(
      `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_TABLE}"
         (local_id, item_key, category, title, all_day, start_date, start_time,
          end_date, end_time, time_zone, location, notes, repeat,
          repeat_interval, repeat_until, exdates, row_id)
       VALUES ${valuesSql}`,
      batch.flatMap((item) => calendarItemBindValues(localId, item)),
    );
  }

  if (projection.items.length > 0) {
    await insertCalendarFtsEntriesForDocument(execSql, ftsTables, localId);
  }
}

/**
 * Atomically remove the calendar entry `state` describes, with its items and
 * FTS5 entries, inside the write transaction that read `state`.
 */
export async function removeDocumentCalendarIndexEntryInTransaction(
  execSql: ExecSql,
  localId: string,
  state: Pick<
    DocumentCalendarIndexEntryState,
    "entry" | "ftsTables" | "hasItems"
  >,
): Promise<void> {
  if (state.hasItems) {
    await deleteCalendarItemsForDocument(execSql, state.ftsTables, localId);
  }
  if (state.entry) {
    await execSql(
      `DELETE FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}" WHERE local_id = ?`,
      [localId],
    );
  }
}

/**
 * Atomically remove a document's calendar index metadata, projected items, and
 * any present FTS5 entries inside an already-open write transaction. Safe when
 * tables are absent.
 */
export async function deleteDocumentCalendarIndexInTransaction(
  execSql: ExecSql,
  localId: string,
): Promise<void> {
  // One probe answers for both regular tables and both FTS5 tables.
  const tables = await execSql(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN (?, ?, ?, ?)`,
    [
      DOCUMENT_CALENDAR_INDEX_TABLE,
      DOCUMENT_CALENDAR_ITEMS_TABLE,
      DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
      DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
    ],
  );
  const found = new Set(tables.map((row) => readRowString(row, "name")));
  if (
    !found.has(DOCUMENT_CALENDAR_INDEX_TABLE) ||
    !found.has(DOCUMENT_CALENDAR_ITEMS_TABLE)
  ) {
    return;
  }
  await deleteCalendarItemsForDocument(
    execSql,
    DOCUMENT_CALENDAR_ITEMS_FTS_TABLES.filter((table) => found.has(table)),
    localId,
  );
  await execSql(
    `DELETE FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}" WHERE local_id = ?`,
    [localId],
  );
}
