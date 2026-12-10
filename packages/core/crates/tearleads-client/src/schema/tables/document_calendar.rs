//! Canonical SQLite tables for document calendar projections and FTS5 search indexes.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Per-document index ledger and calendar source metadata for hydrated Loro
/// documents that participate in calendar queries.
///
/// Rows are stamped with `(index_version, snapshot_end_version)` so incremental
/// backfill skips already-indexed documents (including calendars with zero
/// events or dated document types whose date fields are currently blank).
///
/// Columns:
/// - `local_id`: Local document id, matching `documents.localId` for rows
///   whose `appKind` is `documents`.
/// - `index_version`: Projection format version the row was built with.
///   Backfill re-indexes a document whose version differs from the current
///   one.
/// - `snapshot_end_version`: The document's `snapshotEndVersion` when it was
///   indexed. Backfill re-indexes a document whose current value differs.
/// - `is_calendar_source`: 1 when the document is a calendar (its projection
///   supplies calendar metadata), otherwise 0. The calendar list reads only
///   rows with 1.
/// - `calendar_color`: Calendar color as the document's projector supplies it,
///   such as `blue`; null for documents that are not calendars.
/// - `calendar_description`: Calendar description on one line, at most 1,024
///   characters; null when empty or not a calendar.
/// - `calendar_time_zone`: The calendar's default time zone name; null when
///   unset or not a calendar.
const DOCUMENT_CALENDAR_INDEX: TableDefinition = TableDefinition {
    name: "document_calendar_index",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_calendar_index" (
  "local_id" TEXT NOT NULL PRIMARY KEY,
  "index_version" INTEGER NOT NULL DEFAULT 1,
  "snapshot_end_version" TEXT NOT NULL DEFAULT '',
  "is_calendar_source" INTEGER NOT NULL DEFAULT 0,
  "calendar_color" TEXT,
  "calendar_description" TEXT,
  "calendar_time_zone" TEXT
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "document_calendar_index_version_idx" ON "document_calendar_index" ("index_version")"#,
        r#"CREATE INDEX IF NOT EXISTS "document_calendar_index_source_idx" ON "document_calendar_index" ("is_calendar_source")"#,
    ],
    required_columns: &[],
};

/// Normalized calendar items projected from hydrated Loro documents (both
/// calendar events and virtual dates such as expirations, birthdays, and to-do
/// due dates).
///
/// An explicit `INTEGER PRIMARY KEY` column (`calendar_item_rowid`) anchors both
/// external-content FTS5 virtual tables (`document_calendar_items_fts_word` with
/// `unicode61` and `document_calendar_items_fts_trigram` with `trigram`) so
/// SQLite `VACUUM` never renumbers rowids under FTS5.
///
/// Re-indexing a document deletes its items and inserts the new projection.
/// Text fields are trimmed, dates are `YYYY-MM-DD`, and clock times are 24-hour
/// `HH:MM`.
///
/// Columns:
/// - `calendar_item_rowid`: Rowid assigned by SQLite on insert; the FTS5 tables
///   key their entries by it.
/// - `local_id`: Local document id the item was projected from.
/// - `item_key`: Item key, unique within the document, that the document's
///   projector supplies, such as `event:<row id>` or `field:<field key>`.
/// - `category`: `event`, `expiration`, `birthday`, or `todo_due`.
/// - `title`: Title on one line, at most 512 characters.
/// - `all_day`: 1 for an all-day item, 0 for a timed one. An item without a
///   valid start time is all-day.
/// - `start_date`: First date of the item.
/// - `start_time`: Start time; null for an all-day item.
/// - `end_date`: Last date of the item; never before `startDate`, and equal to
///   it when the source gives none.
/// - `end_time`: End time; null for an all-day item, when unset, or when it
///   falls before the start time on a single-day item.
/// - `time_zone`: Time zone name for the item's times; null when none is set.
/// - `location`: Location on one line, at most 512 characters; empty when
///   none.
/// - `notes`: Notes, which keep line breaks, at most 4,096 characters; empty
///   when none.
/// - `repeat`: Recurrence: empty for none, or `daily`, `weekdays`, `weekly`,
///   `monthly`, or `yearly`.
/// - `repeat_interval`: Repeat every this many periods, 1 to 999; 1 when the
///   item does not repeat.
/// - `repeat_until`: Last date an occurrence may start on, never before
///   `startDate`; null when the recurrence has no end or the item does not
///   repeat.
/// - `exdates`: Comma-separated, sorted, distinct dates the recurrence skips;
///   empty when none.
/// - `row_id`: Id of the document row the item came from, such as an event or
///   to-do row; null for items taken from a document field.
const DOCUMENT_CALENDAR_ITEMS: TableDefinition = TableDefinition {
    name: "document_calendar_items",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_calendar_items" (
  "calendar_item_rowid" INTEGER PRIMARY KEY,
  "local_id" TEXT NOT NULL,
  "item_key" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "title" TEXT NOT NULL DEFAULT '',
  "all_day" INTEGER NOT NULL DEFAULT 1,
  "start_date" TEXT NOT NULL,
  "start_time" TEXT,
  "end_date" TEXT NOT NULL,
  "end_time" TEXT,
  "time_zone" TEXT,
  "location" TEXT NOT NULL DEFAULT '',
  "notes" TEXT NOT NULL DEFAULT '',
  "repeat" TEXT NOT NULL DEFAULT '',
  "repeat_interval" INTEGER NOT NULL DEFAULT 1,
  "repeat_until" TEXT,
  "exdates" TEXT NOT NULL DEFAULT '',
  "row_id" TEXT,
  UNIQUE ("local_id", "item_key")
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "document_calendar_items_repeat_dates_idx" ON "document_calendar_items" ("repeat", "start_date", "end_date")"#,
        r#"CREATE INDEX IF NOT EXISTS "document_calendar_items_category_dates_idx" ON "document_calendar_items" ("category", "start_date")"#,
    ],
    required_columns: &["calendar_item_rowid"],
};

/// Substring index over `document_calendar_items`: the word index's shape with
/// the `trigram` tokenizer, so a query can match inside words.
///
/// Columns:
/// - `title` / `location` / `notes`: The item's title, location, and notes,
///   indexed by three-character sequences; the text is read from
///   `document_calendar_items`.
const DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM: TableDefinition = TableDefinition {
    name: "document_calendar_items_fts_trigram",
    kind: TableKind::Virtual,
    category: TableCategory::Fts5Virtual,
    create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_calendar_items_fts_trigram" USING fts5(
  title,
  location,
  notes,
  content='document_calendar_items',
  content_rowid='calendar_item_rowid',
  tokenize='trigram remove_diacritics 1'
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Word index over the title, location, and notes of `document_calendar_items`:
/// an external-content FTS5 table keyed by `calendar_item_rowid`, tokenized with
/// `unicode61` (diacritics removed). It keeps no copy of the text and is rebuilt
/// when it is created over existing rows.
///
/// Columns:
/// - `title` / `location` / `notes`: The item's title, location, and notes,
///   indexed by word; the text is read from `document_calendar_items`.
const DOCUMENT_CALENDAR_ITEMS_FTS_WORD: TableDefinition = TableDefinition {
    name: "document_calendar_items_fts_word",
    kind: TableKind::Virtual,
    category: TableCategory::Fts5Virtual,
    create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_calendar_items_fts_word" USING fts5(
  title,
  location,
  notes,
  content='document_calendar_items',
  content_rowid='calendar_item_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    DOCUMENT_CALENDAR_INDEX,
    DOCUMENT_CALENDAR_ITEMS,
    DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM,
    DOCUMENT_CALENDAR_ITEMS_FTS_WORD,
];
