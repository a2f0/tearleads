//! Canonical SQLite tables for hybrid document FTS5 search.

use super::super::{TableCategory, TableDefinition, TableKind};

/// Local full-text search backing table for hydrated Loro documents.
///
/// Each row stores normalized, secret-filtered searchable text extracted by the
/// active document projector registry. An explicit `INTEGER PRIMARY KEY` column
/// (`search_rowid`) anchors both external-content FTS5 virtual tables
/// (`document_search_fts_word` with `unicode61` and `document_search_fts_trigram`
/// with `trigram`) so SQLite `VACUUM` never renumbers rowids under FTS5.
///
/// Because the FTS5 virtual tables are purely derived, local database backups
/// export this regular table and rebuild both FTS5 indexes on restore.
///
/// Columns:
/// - `search_rowid`: Integer primary key (an alias of the SQLite rowid) assigned on insert.
///   Both FTS5 indexes use it as their rowid.
/// - `local_id`: `local_id` of the indexed document's `documents` row.
/// - `title`: The document's title, at most 1,024 characters.
/// - `structured_text`: Text of the document's structured fields and rows, at most 32,768
///   characters. The default extraction skips secret fields such as card
///   numbers, CVV codes, and passwords.
/// - `attachment_text`: Attachment text, at most 8,192 characters: by default the attachments'
///   names.
/// - `body_text`: The document's body text, at most 65,536 characters. The default
///   extraction leaves it empty for `env_file` documents.
/// - `type_text`: Searchable document type labels and aliases (e.g. `"to-do list todo list
///   todos lists"`), at most 256 characters. Indexed in the word FTS5 table
///   only so typing a document type matches matching kinds without substring
///   trigram false positives.
/// - `index_version`: Version of the extraction rules (`DOCUMENT_SEARCH_INDEX_VERSION`) that
///   wrote the row. The backfill reindexes a row at any other version.
/// - `snapshot_end_version`: The document's `snapshot_end_version` when the row was indexed. The
///   backfill reindexes the row once the document's value differs.
const DOCUMENT_SEARCH_CONTENT: TableDefinition = TableDefinition {
    name: "document_search_content",
    kind: TableKind::Table,
    category: TableCategory::ClientSdk,
    create_sql: r#"CREATE TABLE IF NOT EXISTS "document_search_content" (
  "search_rowid" INTEGER PRIMARY KEY,
  "local_id" TEXT NOT NULL UNIQUE,
  "title" TEXT NOT NULL DEFAULT '',
  "structured_text" TEXT NOT NULL DEFAULT '',
  "attachment_text" TEXT NOT NULL DEFAULT '',
  "body_text" TEXT NOT NULL DEFAULT '',
  "type_text" TEXT NOT NULL DEFAULT '',
  "index_version" INTEGER NOT NULL DEFAULT 1,
  "snapshot_end_version" TEXT NOT NULL DEFAULT ''
)"#,
    indexes: &[
        r#"CREATE INDEX IF NOT EXISTS "document_search_content_version_idx" ON "document_search_content" ("index_version")"#,
    ],
    required_columns: &["type_text"],
};

/// Substring index over `document_search_content`: the content columns with the
/// `trigram` tokenizer, so a query can match inside words. Excludes `type_text`
/// so short substrings never match unrelated document type names.
///
/// Columns:
/// - `title` / `structured_text` / `attachment_text` / `body_text`: Trigram
///   index of the same-named `document_search_content` column. A match reads
///   the text back from that table's row.
const DOCUMENT_SEARCH_FTS_TRIGRAM: TableDefinition = TableDefinition {
    name: "document_search_fts_trigram",
    kind: TableKind::Virtual,
    category: TableCategory::Fts5Virtual,
    create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_search_fts_trigram" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  content='document_search_content',
  content_rowid='search_rowid',
  tokenize='trigram remove_diacritics 1'
)"#,
    indexes: &[],
    required_columns: &[],
};

/// Word index over `document_search_content`: an external-content FTS5 table
/// keyed by `search_rowid`, tokenized with `unicode61` (diacritics removed). It
/// keeps no copy of the text. Search persistence writes it with each content
/// row and rebuilds it when it is created over existing rows, such as after a
/// local backup restore.
///
/// Columns:
/// - `title` / `structured_text` / `attachment_text` / `body_text` / `type_text`: Word index of the same-named `document_search_content`
///   column. A match reads the text back from that table's row.
const DOCUMENT_SEARCH_FTS_WORD: TableDefinition = TableDefinition {
    name: "document_search_fts_word",
    kind: TableKind::Virtual,
    category: TableCategory::Fts5Virtual,
    create_sql: r#"CREATE VIRTUAL TABLE IF NOT EXISTS "document_search_fts_word" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  type_text,
  content='document_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)"#,
    indexes: &[],
    required_columns: &[],
};

pub(super) const TABLES: &[TableDefinition] = &[
    DOCUMENT_SEARCH_CONTENT,
    DOCUMENT_SEARCH_FTS_TRIGRAM,
    DOCUMENT_SEARCH_FTS_WORD,
];
