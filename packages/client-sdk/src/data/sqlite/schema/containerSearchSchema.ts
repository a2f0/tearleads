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

export const containerSearchTables: ReadonlyArray<SqlTableSchema> = [
  {
    ...defineSqlTableSchema(containerSearchContent),
    requiredColumns: ["type_text"],
  },
];
