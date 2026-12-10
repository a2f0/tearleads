//! Canonical SQLite tables for hybrid container FTS5 search.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Local full-text search backing table for containers (folders).
///
/// Each row mirrors a `containers` row's resolved display name, normalized for
/// search. An explicit `INTEGER PRIMARY KEY` column (`search_rowid`) anchors
/// both external-content FTS5 virtual tables (`container_search_fts_word` with
/// `unicode61` and `container_search_fts_trigram` with `trigram`) so SQLite
/// `VACUUM` never renumbers rowids under FTS5.
///
/// Because the FTS5 virtual tables are purely derived, local database backups
/// export this regular table and rebuild both FTS5 indexes on restore.
///
/// Columns:
/// - `search_rowid`: Integer primary key (an alias of the SQLite rowid) assigned on insert.
///   Both FTS5 indexes use it as their rowid.
/// - `container_id`: Container id matching `containers.id`.
/// - `source_name`: Raw resolved display name (`COALESCE(display_name, ...)` from
///   `containers`) when the row was indexed, used to detect renames in SQL
///   without re-normalizing unchanged rows.
/// - `name`: The container's normalized display name, at most 1,024 characters.
/// - `type_text`: Searchable container type terms (e.g. `"folder folders"`). Indexed in the
///   word FTS5 table only so typing `"folder"` matches visible folders without
///   substring trigram false positives.
const CONTAINER_SEARCH_CONTENT: TableDefinition = TableDefinition {
    name: "container_search_content",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "container_search_content" (
  "search_rowid" INTEGER PRIMARY KEY,
  "container_id" TEXT NOT NULL UNIQUE,
  "source_name" TEXT NOT NULL DEFAULT '',
  "name" TEXT NOT NULL DEFAULT '',
  "type_text" TEXT NOT NULL DEFAULT ''
)"#,
    indexes: &[],
    required_columns: &["type_text"],
};

/// Substring index over `container_search_content`: the word index's shape with
/// the `trigram` tokenizer, so a query can match inside folder names.
///
/// Columns:
/// - `name`: Trigram index of the same-named `container_search_content` column.
///   A match reads the text back from that table's row.
const CONTAINER_SEARCH_FTS_TRIGRAM: TableDefinition = TableDefinition {
    name: "container_search_fts_trigram",
    kind: TableKind::Virtual,
    category: TableCategory::Fts5Virtual,
    create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "container_search_fts_trigram" USING fts5(
  name,
  content='container_search_content',
  content_rowid='search_rowid',
  tokenize='trigram remove_diacritics 1'
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Word index over `container_search_content`: an external-content FTS5 table
/// keyed by `search_rowid`, tokenized with `unicode61` (diacritics removed). It
/// keeps no copy of the text. Search persistence writes it with each content
/// row and rebuilds it when it is created over existing rows, such as after a
/// local backup restore.
///
/// Columns:
/// - `name` / `type_text`: Word index of the same-named
///   `container_search_content` columns. A match reads the text back from that
///   table's row.
const CONTAINER_SEARCH_FTS_WORD: TableDefinition = TableDefinition {
    name: "container_search_fts_word",
    kind: TableKind::Virtual,
    category: TableCategory::Fts5Virtual,
    create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "container_search_fts_word" USING fts5(
  name,
  type_text,
  content='container_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    CONTAINER_SEARCH_CONTENT,
    CONTAINER_SEARCH_FTS_TRIGRAM,
    CONTAINER_SEARCH_FTS_WORD,
];
