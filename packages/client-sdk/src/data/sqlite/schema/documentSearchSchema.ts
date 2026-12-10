import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

/**
 * Local full-text search backing table for hydrated Loro documents.
 *
 * Each row stores normalized, secret-filtered searchable text extracted by the
 * active document projector registry. An explicit `INTEGER PRIMARY KEY` column
 * (`search_rowid`) anchors both external-content FTS5 virtual tables
 * (`document_search_fts_word` with `unicode61` and `document_search_fts_trigram`
 * with `trigram`) so SQLite `VACUUM` never renumbers rowids under FTS5.
 *
 * Because the FTS5 virtual tables are purely derived, local database backups
 * export this regular table and rebuild both FTS5 indexes on restore.
 */
export const documentSearchContent = sqliteTable(
  "document_search_content",
  {
    /**
     * Integer primary key (an alias of the SQLite rowid) assigned on insert.
     * Both FTS5 indexes use it as their rowid.
     */
    searchRowId: integer("search_rowid"),
    /** `local_id` of the indexed document's `documents` row. */
    localId: text("local_id").notNull().unique(),
    /** The document's title, at most 1,024 characters. */
    title: text("title").notNull().default(""),
    /**
     * Text of the document's structured fields and rows, at most 32,768
     * characters. The default extraction skips secret fields such as card
     * numbers, CVV codes, and passwords.
     */
    structuredText: text("structured_text").notNull().default(""),
    /**
     * Attachment text, at most 8,192 characters: by default the attachments'
     * names.
     */
    attachmentText: text("attachment_text").notNull().default(""),
    /**
     * The document's body text, at most 65,536 characters. The default
     * extraction leaves it empty for `env_file` documents.
     */
    bodyText: text("body_text").notNull().default(""),
    /**
     * Searchable document type labels and aliases (e.g. `"to-do list todo list
     * todos lists"`), at most 256 characters. Indexed in the word FTS5 table
     * only so typing a document type matches matching kinds without substring
     * trigram false positives.
     */
    typeText: text("type_text").notNull().default(""),
    /**
     * Version of the extraction rules (`DOCUMENT_SEARCH_INDEX_VERSION`) that
     * wrote the row. The backfill reindexes a row at any other version.
     */
    indexVersion: integer("index_version").notNull().default(1),
    /**
     * The document's `snapshot_end_version` when the row was indexed. The
     * backfill reindexes the row once the document's value differs.
     */
    snapshotEndVersion: text("snapshot_end_version").notNull().default(""),
  },
  (table) => [
    primaryKey({ columns: [table.searchRowId] }),
    index("document_search_content_version_idx").on(table.indexVersion),
  ],
);

export const DOCUMENT_SEARCH_CONTENT_TABLE = "document_search_content";
export const DOCUMENT_SEARCH_FTS_WORD_TABLE = "document_search_fts_word";
export const DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE = "document_search_fts_trigram";

export const DOCUMENT_SEARCH_FTS_TABLES = [
  DOCUMENT_SEARCH_FTS_WORD_TABLE,
  DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE,
] as const;

/**
 * Word index over `document_search_content`: an external-content FTS5 table
 * keyed by `search_rowid`, tokenized with `unicode61` (diacritics removed). It
 * keeps no copy of the text. Search persistence writes it with each content
 * row and rebuilds it when it is created over existing rows, such as after a
 * local backup restore.
 *
 * Columns:
 * - `title` / `structured_text` / `attachment_text` / `body_text` /
 *   `type_text`: Word index of the same-named `document_search_content`
 *   column. A match reads the text back from that table's row.
 */
export const DOCUMENT_SEARCH_FTS_WORD_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "${DOCUMENT_SEARCH_FTS_WORD_TABLE}" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  type_text,
  content='${DOCUMENT_SEARCH_CONTENT_TABLE}',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)`;

/**
 * Substring index over `document_search_content`: the content columns with the
 * `trigram` tokenizer, so a query can match inside words. Excludes `type_text`
 * so short substrings never match unrelated document type names.
 *
 * Columns:
 * - `title` / `structured_text` / `attachment_text` / `body_text`: Trigram
 *   index of the same-named `document_search_content` column. A match reads
 *   the text back from that table's row.
 */
export const DOCUMENT_SEARCH_FTS_TRIGRAM_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "${DOCUMENT_SEARCH_FTS_TRIGRAM_TABLE}" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  content='${DOCUMENT_SEARCH_CONTENT_TABLE}',
  content_rowid='search_rowid',
  tokenize='trigram remove_diacritics 1'
)`;

export const documentSearchTables: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(documentSearchContent),
    requiredColumns: ["type_text"],
  },
];
