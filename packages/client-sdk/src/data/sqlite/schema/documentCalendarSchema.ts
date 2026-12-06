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
 *
 * Columns:
 * - `localId`: Local document id, matching `documents.localId` for rows
 *   whose `appKind` is `documents`.
 * - `indexVersion`: Projection format version the row was built with.
 *   Backfill re-indexes a document whose version differs from the current
 *   one.
 * - `snapshotEndVersion`: The document's `snapshotEndVersion` when it was
 *   indexed. Backfill re-indexes a document whose current value differs.
 * - `isCalendarSource`: 1 when the document is a calendar (its projection
 *   supplies calendar metadata), otherwise 0. The calendar list reads only
 *   rows with 1.
 * - `calendarColor`: Calendar color as the document's projector supplies it,
 *   such as `blue`; null for documents that are not calendars.
 * - `calendarDescription`: Calendar description on one line, at most 1,024
 *   characters; null when empty or not a calendar.
 * - `calendarTimeZone`: The calendar's default time zone name; null when
 *   unset or not a calendar.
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
 *
 * Re-indexing a document deletes its items and inserts the new projection.
 * Text fields are trimmed, dates are `YYYY-MM-DD`, and clock times are 24-hour
 * `HH:MM`.
 *
 * Columns:
 * - `calendarItemRowId`: Rowid assigned by SQLite on insert; the FTS5 tables
 *   key their entries by it.
 * - `localId`: Local document id the item was projected from.
 * - `itemKey`: Item key, unique within the document, that the document's
 *   projector supplies, such as `event:<row id>` or `field:<field key>`.
 * - `category`: `event`, `expiration`, `birthday`, or `todo_due`.
 * - `title`: Title on one line, at most 512 characters.
 * - `allDay`: 1 for an all-day item, 0 for a timed one. An item without a
 *   valid start time is all-day.
 * - `startDate`: First date of the item.
 * - `startTime`: Start time; null for an all-day item.
 * - `endDate`: Last date of the item; never before `startDate`, and equal to
 *   it when the source gives none.
 * - `endTime`: End time; null for an all-day item, when unset, or when it
 *   falls before the start time on a single-day item.
 * - `timeZone`: Time zone name for the item's times; null when none is set.
 * - `location`: Location on one line, at most 512 characters; empty when
 *   none.
 * - `notes`: Notes, which keep line breaks, at most 4,096 characters; empty
 *   when none.
 * - `repeat`: Recurrence: empty for none, or `daily`, `weekdays`, `weekly`,
 *   `monthly`, or `yearly`.
 * - `repeatInterval`: Repeat every this many periods, 1 to 999; 1 when the
 *   item does not repeat.
 * - `repeatUntil`: Last date an occurrence may start on, never before
 *   `startDate`; null when the recurrence has no end or the item does not
 *   repeat.
 * - `exdates`: Comma-separated, sorted, distinct dates the recurrence skips;
 *   empty when none.
 * - `rowId`: Id of the document row the item came from, such as an event or
 *   to-do row; null for items taken from a document field.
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
 *
 * Columns:
 * - `title` / `location` / `notes`: The item's title, location, and notes,
 *   indexed by word; the text is read from `document_calendar_items`.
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
 *
 * Columns:
 * - `title` / `location` / `notes`: The item's title, location, and notes,
 *   indexed by three-character sequences; the text is read from
 *   `document_calendar_items`.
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
