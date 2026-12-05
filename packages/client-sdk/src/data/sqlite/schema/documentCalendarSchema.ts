import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

/**
 * Per-document index ledger and calendar source metadata for hydrated Loro
 * documents that participate in calendar queries.
 *
 * Rows are stamped with `(index_version, snapshot_end_version)` so incremental
 * backfill skips already-indexed documents (including calendars with zero
 * events or dated document types whose date fields are currently blank).
 */
export const documentCalendarIndex = sqliteTable(
  "document_calendar_index",
  {
    localId: text("local_id").primaryKey(),
    indexVersion: integer("index_version").notNull().default(1),
    snapshotEndVersion: text("snapshot_end_version").notNull().default(""),
    isCalendarSource: integer("is_calendar_source").notNull().default(0),
    calendarColor: text("calendar_color"),
    calendarDescription: text("calendar_description"),
    calendarTimeZone: text("calendar_time_zone"),
  },
  (table) => [
    index("document_calendar_index_version_idx").on(table.indexVersion),
    index("document_calendar_index_source_idx").on(table.isCalendarSource),
  ],
);

/**
 * Normalized calendar items projected from hydrated Loro documents (both
 * calendar events and virtual dates such as expirations, birthdays, and to-do
 * due dates).
 *
 * An explicit `INTEGER PRIMARY KEY` column (`calendar_item_rowid`) anchors both
 * external-content FTS5 virtual tables (`document_calendar_items_fts_word` with
 * `unicode61` and `document_calendar_items_fts_trigram` with `trigram`) so
 * SQLite `VACUUM` never renumbers rowids under FTS5.
 */
export const documentCalendarItems = sqliteTable(
  "document_calendar_items",
  {
    calendarItemRowId: integer("calendar_item_rowid"),
    localId: text("local_id").notNull(),
    itemKey: text("item_key").notNull(),
    category: text("category").notNull(),
    title: text("title").notNull().default(""),
    allDay: integer("all_day").notNull().default(1),
    startDate: text("start_date").notNull(),
    startTime: text("start_time"),
    endDate: text("end_date").notNull(),
    endTime: text("end_time"),
    timeZone: text("time_zone"),
    location: text("location").notNull().default(""),
    notes: text("notes").notNull().default(""),
    repeat: text("repeat").notNull().default(""),
    repeatInterval: integer("repeat_interval").notNull().default(1),
    repeatUntil: text("repeat_until"),
    exdates: text("exdates").notNull().default(""),
    rowId: text("row_id"),
  },
  (table) => [
    primaryKey({ columns: [table.calendarItemRowId] }),
    unique().on(table.localId, table.itemKey),
    index("document_calendar_items_repeat_dates_idx").on(
      table.repeat,
      table.startDate,
      table.endDate,
    ),
    index("document_calendar_items_category_dates_idx").on(
      table.category,
      table.startDate,
    ),
  ],
);

export const DOCUMENT_CALENDAR_INDEX_TABLE = "document_calendar_index";
export const DOCUMENT_CALENDAR_ITEMS_TABLE = "document_calendar_items";
export const DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE =
  "document_calendar_items_fts_word";
export const DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE =
  "document_calendar_items_fts_trigram";

export const DOCUMENT_CALENDAR_ITEMS_FTS_TABLES = [
  DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
] as const;

/**
 * Word index over the title, location, and notes of `document_calendar_items`:
 * an external-content FTS5 table keyed by `calendar_item_rowid`, tokenized with
 * `unicode61` (diacritics removed). It keeps no copy of the text and is rebuilt
 * when it is created over existing rows.
 */
export const DOCUMENT_CALENDAR_ITEMS_FTS_WORD_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}" USING fts5(
  title,
  location,
  notes,
  content='${DOCUMENT_CALENDAR_ITEMS_TABLE}',
  content_rowid='calendar_item_rowid',
  tokenize='unicode61 remove_diacritics 2'
)`;

/**
 * Substring index over `document_calendar_items`: the word index's shape with
 * the `trigram` tokenizer, so a query can match inside words.
 */
export const DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}" USING fts5(
  title,
  location,
  notes,
  content='${DOCUMENT_CALENDAR_ITEMS_TABLE}',
  content_rowid='calendar_item_rowid',
  tokenize='trigram remove_diacritics 1'
)`;

export const documentCalendarTables: ReadonlyArray<SqlTableSchema> = [
  defineSqlTableSchema(documentCalendarIndex),
  {
    ...defineSqlTableSchema(documentCalendarItems),
    requiredColumns: ["calendar_item_rowid"],
  },
];
