/**
 * Prints the API's Postgres tables as JSON for the database schema reference
 * (scripts/docs/generateDatabaseReference.ts), which joins this with the
 * schema source's comments. Run as `bun run schema:describe`.
 */
import { getTableColumns, is, SQL } from "drizzle-orm";
import {
  getTableConfig,
  type IndexedColumn,
  type PgColumn,
  PgDialect,
  PgTable,
} from "drizzle-orm/pg-core";
import * as schema from "../src/schema";

const dialect = new PgDialect();
const journalUrl = new URL("../drizzle/meta/_journal.json", import.meta.url);

function renderSql(value: SQL): string {
  return dialect.sqlToQuery(value, "indexes").sql;
}

function renderDefault(column: PgColumn): string | null {
  if (column.generatedIdentity !== undefined) {
    return `generated ${column.generatedIdentity.type === "always" ? "always" : "by default"} as identity`;
  }
  if (!column.hasDefault || column.default === undefined) return null;
  const value: unknown = column.default;
  if (is(value, SQL)) return renderSql(value);
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  const literal = JSON.stringify(value);
  // Drizzle writes a JSON column's default as a cast string literal.
  const type = column.getSQLType();
  return type === "json" || type === "jsonb"
    ? `'${literal.replaceAll("'", "''")}'::${type}`
    : literal;
}

function indexColumn(column: Partial<IndexedColumn | SQL>): string {
  if (is(column, SQL)) return renderSql(column);
  if ("name" in column && typeof column.name === "string") return column.name;
  throw new Error("Unrecognized index column");
}

function describeTable(exportName: string, table: PgTable) {
  const config = getTableConfig(table);
  const keys = new Map(
    Object.entries(getTableColumns(table)).map(([key, column]) => [
      column,
      key,
    ]),
  );
  return {
    exportName,
    name: config.name,
    columns: config.columns.map((column) => ({
      key: keys.get(column) ?? column.name,
      name: column.name,
      type: column.getSQLType(),
      notNull: column.notNull,
      default: renderDefault(column),
      primaryKey: column.primary,
      unique: column.isUnique,
      uniqueName: column.isUnique ? (column.uniqueName ?? null) : null,
      enumValues: column.enumValues ?? null,
    })),
    primaryKeys: config.primaryKeys.map((key) => ({
      name: key.getName(),
      columns: key.columns.map((column) => column.name),
    })),
    uniqueConstraints: config.uniqueConstraints.map((constraint) => ({
      name: constraint.getName() ?? null,
      columns: constraint.columns.map((column) => column.name),
    })),
    indexes: config.indexes.map(({ config: index }) => ({
      name: index.name ?? null,
      unique: index.unique,
      columns: index.columns.map(indexColumn),
      where: index.where === undefined ? null : renderSql(index.where),
      method: index.method ?? "btree",
    })),
    foreignKeys: config.foreignKeys.map((key) => {
      const reference = key.reference();
      return {
        name: key.getName(),
        columns: reference.columns.map((column) => column.name),
        foreignTable: getTableConfig(reference.foreignTable).name,
        foreignColumns: reference.foreignColumns.map((column) => column.name),
        onDelete: key.onDelete ?? null,
        onUpdate: key.onUpdate ?? null,
      };
    }),
    checks: config.checks.map((check) => ({
      name: check.name,
      expression: renderSql(check.value),
    })),
  };
}

interface Journal {
  readonly entries: readonly { readonly tag: string }[];
}

const journal: Journal = await Bun.file(journalUrl).json();
const exports: Record<string, unknown> = schema;
const tables = Object.entries(exports)
  .filter((entry): entry is [string, PgTable] => is(entry[1], PgTable))
  .map(([exportName, table]) => describeTable(exportName, table));

process.stdout.write(
  `${JSON.stringify({
    migrations: journal.entries.map((entry) => entry.tag),
    tables,
  })}\n`,
);
