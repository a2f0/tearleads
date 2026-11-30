import {
  DOCUMENT_CALENDAR_INDEX_VERSION,
  type NormalizedDocumentCalendarItem,
  type NormalizedDocumentCalendarProjection,
  serializeCalendarExdates,
} from "../../../documents/documentCalendarProjection";
import {
  DOCUMENT_CALENDAR_INDEX_TABLE,
  DOCUMENT_CALENDAR_ITEMS_TABLE,
  documentCalendarTables,
} from "../../../sqlite/schema/documentCalendarSchema";
import { sqliteRowsPerStatement } from "../../../sqlite/sqliteBindBudget";
import {
  type ExecSql,
  ensureSqlTables,
  runOncePerConnection,
} from "../../../sqlite/sqlSchema";

const CALENDAR_ITEM_COLUMN_COUNT = 17;
const CALENDAR_ITEMS_PER_INSERT = sqliteRowsPerStatement(
  CALENDAR_ITEM_COLUMN_COUNT,
);
const CALENDAR_ITEM_ROW_PLACEHOLDERS = `(${Array.from(
  { length: CALENDAR_ITEM_COLUMN_COUNT },
  () => "?",
).join(", ")})`;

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
 * Ensure the local calendar projection index and item tables exist on the
 * active SQLite connection.
 */
export async function ensureDocumentCalendarSchema(
  execSql: ExecSql,
): Promise<void> {
  await runOncePerConnection(execSql, "ensure:document-calendar", () =>
    ensureSqlTables(execSql, documentCalendarTables),
  );
}

/**
 * Atomically replace a document's calendar index metadata and projected items
 * inside an already-open write transaction.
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
}

/**
 * Atomically remove a document's calendar index metadata and projected items
 * inside an already-open write transaction. Safe when tables are absent.
 */
export async function deleteDocumentCalendarIndexInTransaction(
  execSql: ExecSql,
  localId: string,
): Promise<void> {
  if (!(await hasCalendarIndexTables(execSql))) {
    return;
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
