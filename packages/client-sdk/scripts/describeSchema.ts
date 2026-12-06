/**
 * Prints the client SDK's SQLite tables as JSON for the database schema
 * reference (scripts/docs/generateDatabaseReference.ts), which joins this with
 * the schema source's comments. Run as `bun run schema:describe`.
 *
 * Drizzle tables are described from their definitions, with the statements
 * `defineSqlTableSchema` renders for them. Tables the SDK creates from raw
 * DDL (the FTS5 indexes and the migration ledger) are created in an in-memory
 * database and read back with `pragma_table_xinfo`.
 */
import { Database } from "bun:sqlite";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getTableColumns, is, SQL } from "drizzle-orm";
import {
  getTableConfig,
  type IndexColumn,
  type SQLiteColumn,
  SQLiteSyncDialect,
  SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { localSchemaMigrations } from "../src/data/sqlite/migrations/localSchemaMigrations";
import { LOCAL_SCHEMA_MIGRATIONS_DDL } from "../src/data/sqlite/migrations/migrateLocalSchema";
import { defineSqlTableSchema } from "../src/data/sqlite/sqlTableSchema";

const dialect = new SQLiteSyncDialect();
const schemaDirectory = new URL("../src/data/sqlite/schema/", import.meta.url);
const rawDdlPattern = /^CREATE (?:VIRTUAL )?TABLE IF NOT EXISTS "([^"]+)"/;
/** Any statement that creates a table, whether or not its name is readable. */
const tableDdlPattern = /^\s*CREATE\s+(?:VIRTUAL\s+)?TABLE\b/i;

function renderSql(value: SQL): string {
  return dialect.sqlToQuery(value, "indexes").sql;
}

function renderDefault(column: SQLiteColumn): string | null {
  if (!column.hasDefault || column.default === undefined) return null;
  const value: unknown = column.default;
  if (is(value, SQL)) return renderSql(value);
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  if (typeof value === "boolean") return value ? "1" : "0";
  return JSON.stringify(value);
}

function indexColumn(column: IndexColumn): string {
  return is(column, SQL) ? renderSql(column) : column.name;
}

function describeTable(exportName: string, table: SQLiteTable) {
  const config = getTableConfig(table);
  const keys = new Map(
    Object.entries(getTableColumns(table)).map(([key, column]) => [
      column,
      key,
    ]),
  );
  // defineSqlTableSchema renders neither, so a declared one would not exist.
  if (config.foreignKeys.length > 0 || config.checks.length > 0) {
    throw new Error(
      `${config.name} declares a foreign key or check the client never creates`,
    );
  }
  const statements = defineSqlTableSchema(table);
  return {
    exportName,
    name: config.name,
    kind: "table",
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
      name: index.name,
      unique: index.unique,
      columns: index.columns.map(indexColumn),
      where: index.where === undefined ? null : renderSql(index.where),
      method: null,
    })),
    foreignKeys: [],
    checks: [],
    ddl: [statements.createSql, ...(statements.indexes ?? [])],
  };
}

interface TableInfoRow {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
  readonly hidden: number;
}

/** A table created from raw DDL, read back from an in-memory database. */
function describeRawTable(exportName: string, ddl: string) {
  const name = rawDdlPattern.exec(ddl)?.[1];
  if (name === undefined) throw new Error(`${exportName} is not table DDL`);
  const database = new Database(":memory:");
  try {
    // External-content FTS5 tables only name their content table here. The
    // tokenizer does not change the columns, and on macOS Bun uses the system
    // SQLite, which may predate options such as `remove_diacritics` for
    // `trigram` (SQLite 3.45), so it is left out of this introspection.
    database.run(ddl.replace(/,\s*tokenize\s*=\s*'[^']*'/i, ""));
    const columns = database
      .query<TableInfoRow, [string]>(
        'SELECT name, type, "notnull", dflt_value, pk, hidden FROM pragma_table_xinfo(?) ORDER BY cid',
      )
      .all(name)
      .filter((column) => column.hidden === 0);
    return {
      exportName,
      name,
      kind: ddl.startsWith("CREATE VIRTUAL TABLE") ? "virtual" : "table",
      columns: columns.map((column) => ({
        key: column.name,
        name: column.name,
        type: column.type.toLowerCase(),
        notNull: column.notnull === 1,
        default: column.dflt_value,
        primaryKey: column.pk === 1,
        unique: false,
        uniqueName: null,
        enumValues: null,
      })),
      primaryKeys: [],
      uniqueConstraints: [],
      indexes: [],
      foreignKeys: [],
      checks: [],
      ddl: [ddl],
    };
  } finally {
    database.close();
  }
}

const tables = new Map<unknown, ReturnType<typeof describeTable>>();
const moduleUrls = [
  ...readdirSync(schemaDirectory)
    .filter((file) => file.endsWith(".ts") && !/\.test(Utils)?\.ts$/.test(file))
    .sort()
    .map((file) => new URL(file, schemaDirectory).href),
  ...process.argv.slice(2).map((file) => pathToFileURL(resolve(file)).href),
];
for (const moduleUrl of moduleUrls) {
  const module: Record<string, unknown> = await import(moduleUrl);
  for (const [exportName, value] of Object.entries(module)) {
    if (tables.has(value)) continue;
    if (is(value, SQLiteTable)) {
      tables.set(value, describeTable(exportName, value));
    } else if (
      exportName.endsWith("_DDL") &&
      typeof value === "string" &&
      tableDdlPattern.test(value)
    ) {
      // describeRawTable refuses DDL whose table name it cannot read, so a
      // table-creating constant never drops out of the reference unnoticed.
      tables.set(value, describeRawTable(exportName, value));
    }
  }
}
tables.set(
  LOCAL_SCHEMA_MIGRATIONS_DDL,
  describeRawTable("LOCAL_SCHEMA_MIGRATIONS_DDL", LOCAL_SCHEMA_MIGRATIONS_DDL),
);

process.stdout.write(
  `${JSON.stringify({
    migrations: [
      "baseline",
      ...localSchemaMigrations.map((migration) => migration.name),
    ],
    tables: [...tables.values()],
  })}\n`,
);
