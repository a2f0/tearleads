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
    searchRowId: integer("search_rowid"),
    localId: text("local_id").notNull().unique(),
    title: text("title").notNull().default(""),
    structuredText: text("structured_text").notNull().default(""),
    attachmentText: text("attachment_text").notNull().default(""),
    bodyText: text("body_text").notNull().default(""),
    indexVersion: integer("index_version").notNull().default(1),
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
 */
export const DOCUMENT_SEARCH_FTS_WORD_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "${DOCUMENT_SEARCH_FTS_WORD_TABLE}" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  content='${DOCUMENT_SEARCH_CONTENT_TABLE}',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)`;

/**
 * Substring index over `document_search_content`: the word index's shape with
 * the `trigram` tokenizer, so a query can match inside words.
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
  defineSqlTableSchema(documentSearchContent),
];
