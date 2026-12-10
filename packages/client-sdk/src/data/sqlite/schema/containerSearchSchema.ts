import {
  integer,
  primaryKey,
  sqliteTable,
  text,
} from "drizzle-orm/sqlite-core";
import { defineSqlTableSchema, type SqlTableSchema } from "../sqlTableSchema";

/**
 * Local full-text search backing table for containers (folders).
 *
 * Each row mirrors a `containers` row's resolved display name, normalized for
 * search. An explicit `INTEGER PRIMARY KEY` column (`search_rowid`) anchors
 * both external-content FTS5 virtual tables (`container_search_fts_word` with
 * `unicode61` and `container_search_fts_trigram` with `trigram`) so SQLite
 * `VACUUM` never renumbers rowids under FTS5.
 *
 * Because the FTS5 virtual tables are purely derived, local database backups
 * export this regular table and rebuild both FTS5 indexes on restore.
 */
export const containerSearchContent = sqliteTable(
  "container_search_content",
  {
    /**
     * Integer primary key (an alias of the SQLite rowid) assigned on insert.
     * Both FTS5 indexes use it as their rowid.
     */
    searchRowId: integer("search_rowid"),
    /** Container id matching `containers.id`. */
    containerId: text("container_id").notNull().unique(),
    /**
     * Raw resolved display name (`COALESCE(display_name, ...)` from
     * `containers`) when the row was indexed, used to detect renames in SQL
     * without re-normalizing unchanged rows.
     */
    sourceName: text("source_name").notNull().default(""),
    /** The container's normalized display name, at most 1,024 characters. */
    name: text("name").notNull().default(""),
    /**
     * Searchable container type terms (e.g. `"folder folders"`). Indexed in the
     * word FTS5 table only so typing `"folder"` matches visible folders without
     * substring trigram false positives.
     */
    typeText: text("type_text").notNull().default(""),
  },
  (table) => [primaryKey({ columns: [table.searchRowId] })],
);

export const CONTAINER_SEARCH_CONTENT_TABLE = "container_search_content";
export const CONTAINER_SEARCH_FTS_WORD_TABLE = "container_search_fts_word";
export const CONTAINER_SEARCH_FTS_TRIGRAM_TABLE =
  "container_search_fts_trigram";

export const CONTAINER_SEARCH_FTS_TABLES = [
  CONTAINER_SEARCH_FTS_WORD_TABLE,
  CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
] as const;

/**
 * Word index over `container_search_content`: an external-content FTS5 table
 * keyed by `search_rowid`, tokenized with `unicode61` (diacritics removed). It
 * keeps no copy of the text. Search persistence writes it with each content
 * row and rebuilds it when it is created over existing rows, such as after a
 * local backup restore.
 *
 * Columns:
 * - `name` / `type_text`: Word index of the same-named
 *   `container_search_content` columns. A match reads the text back from that
 *   table's row.
 */
export const CONTAINER_SEARCH_FTS_WORD_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "${CONTAINER_SEARCH_FTS_WORD_TABLE}" USING fts5(
  name,
  type_text,
  content='${CONTAINER_SEARCH_CONTENT_TABLE}',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)`;

/**
 * Substring index over `container_search_content`: the word index's shape with
 * the `trigram` tokenizer, so a query can match inside folder names.
 *
 * Columns:
 * - `name`: Trigram index of the same-named `container_search_content` column.
 *   A match reads the text back from that table's row.
 */
export const CONTAINER_SEARCH_FTS_TRIGRAM_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "${CONTAINER_SEARCH_FTS_TRIGRAM_TABLE}" USING fts5(
  name,
  content='${CONTAINER_SEARCH_CONTENT_TABLE}',
  content_rowid='search_rowid',
  tokenize='trigram remove_diacritics 1'
)`;

export const containerSearchTables: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(containerSearchContent),
    requiredColumns: ["type_text"],
  },
];
