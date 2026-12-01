import {
  DOCUMENT_CALENDAR_INDEX_VERSION,
  type NormalizedDocumentCalendarItem,
  type NormalizedDocumentCalendarProjection,
  serializeCalendarExdates,
} from "../../../documents/documentCalendarProjection";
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

function readString(row: SqlRow, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

async function hasCalendarIndexTables(execSql: ExecSql): Promise<boolean> {
  const rows = await execSql(
    `SELECT COUNT(*) AS table_count
       FROM sqlite_master
      WHERE type = 'table'
        AND name IN (?, ?)`,
    [DOCUMENT_CALENDAR_INDEX_TABLE, DOCUMENT_CALENDAR_ITEMS_TABLE],
  );
  const { table_count: tableCount } = rows[0] ?? {};
  return Number(tableCount) === 2;
}

async function listExistingCalendarFtsTables(
  execSql: ExecSql,
): Promise<CalendarFtsTableName[]> {
  const rows = await execSql(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN (?, ?)`,
    [
      DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
      DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
    ],
  );
  const found = new Set(rows.map((row) => readString(row, "name")));
  return DOCUMENT_CALENDAR_ITEMS_FTS_TABLES.filter((table) => found.has(table));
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
 * and any present FTS5 virtual indexes inside an already-open write
 * transaction.
 */
export async function upsertDocumentCalendarIndexInTransaction(input: {
  readonly execSql: ExecSql;
  readonly indexVersion?: number | undefined;
  readonly localId: string;
  readonly projection: NormalizedDocumentCalendarProjection;
  readonly snapshotEndVersion?: string | undefined;
}): Promise<void> {
  const { execSql, localId, projection } = input;
  const indexVersion = input.indexVersion ?? DOCUMENT_CALENDAR_INDEX_VERSION;
  const snapshotEndVersion = input.snapshotEndVersion ?? "";
  if (!(await hasCalendarIndexTables(execSql))) {
    return;
  }

  const ftsTables = await listExistingCalendarFtsTables(execSql);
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
      indexVersion,
      snapshotEndVersion,
      isCalendarSource,
      projection.source?.color ?? null,
      projection.source?.description ?? null,
      projection.source?.timeZone ?? null,
    ],
  );

  if (ftsTables.length > 0) {
    await deleteCalendarFtsEntriesForDocument(execSql, ftsTables, localId);
  }

  await execSql(
    `DELETE FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}" WHERE local_id = ?`,
    [localId],
  );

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

  if (ftsTables.length > 0 && projection.items.length > 0) {
    await insertCalendarFtsEntriesForDocument(execSql, ftsTables, localId);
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
  if (!(await hasCalendarIndexTables(execSql))) {
    return;
  }

  const ftsTables = await listExistingCalendarFtsTables(execSql);
  if (ftsTables.length > 0) {
    await deleteCalendarFtsEntriesForDocument(execSql, ftsTables, localId);
  }
  await execSql(
    `DELETE FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}" WHERE local_id = ?`,
    [localId],
  );
  await execSql(
    `DELETE FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}" WHERE local_id = ?`,
    [localId],
  );
}
