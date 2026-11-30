import { SQL } from "drizzle-orm";
import {
  getTableConfig,
  type Index,
  type IndexColumn,
  type SQLiteColumn,
  SQLiteSyncDialect,
  type SQLiteTable,
} from "drizzle-orm/sqlite-core";
import { ensureLocalSchemaMigrated } from "./migrations/migrateLocalSchema";
import type { ExecSql } from "./sqlExec";
import {
  hasCompletedConnectionOnce,
  markCompletedConnectionOnce,
  rollbackSqlSavepoint,
  runSerializedSqlMutation,
} from "./sqlExec";
import { sqliteRowsPerStatement } from "./sqliteBindBudget";

export interface SqlTableSchema {
  name: string;
  createSql: string;
  indexes?: ReadonlyArray<string>;
  requiredColumns?: ReadonlyArray<string>;
  /**
   * Optional idempotent upgrade hook for host-owned tables (such as app-defined
   * document projections) that do not belong in the SDK's append-only local
   * schema migration registry.
   *
   * Contract:
   * - Runs on a connection's first ensure of this table, inside a savepoint on
   *   the serialized mutation executor (which also acquires the worker's
   *   cross-tab transaction lease), right before `requiredColumns` verification
   *   and `CREATE TABLE`.
   * - Must be idempotent and must never issue `BEGIN`, `COMMIT`, `ROLLBACK`,
   *   or `PRAGMA foreign_keys`.
   * - Unledgered: older builds do not refuse the database as `ahead`, so
   *   prefer additive changes or rebuilding derived projections.
   */
  migrate?: ((execSql: ExecSql) => Promise<void>) | undefined;
}

const sqliteDialect = new SQLiteSyncDialect();

function renderIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function renderDefaultValue(value: unknown): string {
  if (value === null) {
    return "NULL";
  }

  if (typeof value === "boolean") {
    return value ? "1" : "0";
  }

  if (value instanceof SQL) {
    return sqliteDialect.sqlToQuery(value).sql;
  }

  if (typeof value === "number") {
    return String(value);
  }

  if (typeof value === "string") {
    return `'${value.replaceAll("'", "''")}'`;
  }

  throw new Error(`Unsupported SQLite default value: ${String(value)}`);
}

function renderColumn(
  column: SQLiteColumn,
  inlinePrimaryKeyColumnName?: string,
): string {
  const parts = [
    renderIdentifier(column.name),
    column.getSQLType().toUpperCase(),
  ];

  if (column.notNull) {
    parts.push("NOT NULL");
  }

  if (column.hasDefault) {
    parts.push("DEFAULT", renderDefaultValue(column.default));
  }

  if (column.primary || column.name === inlinePrimaryKeyColumnName) {
    parts.push("PRIMARY KEY");
  }

  if (column.isUnique) {
    parts.push("UNIQUE");
  }

  return parts.join(" ");
}

function renderPrimaryKey(columns: ReadonlyArray<SQLiteColumn>): string {
  const columnNames = columns.map((column) => renderIdentifier(column.name));
  return `PRIMARY KEY (${columnNames.join(", ")})`;
}

function renderUniqueConstraint(columns: ReadonlyArray<SQLiteColumn>): string {
  const columnNames = columns.map((column) => renderIdentifier(column.name));
  return `UNIQUE (${columnNames.join(", ")})`;
}

function isSQLiteColumn(value: IndexColumn): value is SQLiteColumn {
  return (
    "name" in value && typeof value.name === "string" && "getSQLType" in value
  );
}

function renderIndexColumn(column: IndexColumn): string {
  if (isSQLiteColumn(column)) {
    return renderIdentifier(column.name);
  }

  return sqliteDialect.sqlToQuery(column.getSQL(), "indexes").sql;
}

function renderIndex(indexDefinition: Index): string {
  const config = indexDefinition.config;
  const unique = config.unique ? "UNIQUE " : "";
  const columns = config.columns.map(renderIndexColumn).join(", ");
  const where = config.where
    ? ` WHERE ${sqliteDialect.sqlToQuery(config.where, "indexes").sql}`
    : "";

  return `CREATE ${unique}INDEX IF NOT EXISTS ${renderIdentifier(
    config.name,
  )} ON ${renderIdentifier(getTableConfig(config.table).name)} (${columns})${where}`;
}

/**
 * Render a Drizzle SQLite table definition into executable schema SQL.
 *
 * The client runtime creates local tables through `ensureSqlTables`, which works
 * with raw SQL strings rather than Drizzle migrations. This helper keeps the
 * Drizzle table definitions as the source of truth while preserving primary
 * keys, table-level unique constraints, partial indexes, default values, and
 * identifier quoting.
 */
export function defineSqlTableSchema(table: SQLiteTable): SqlTableSchema {
  const config = getTableConfig(table);
  const inlinePrimaryKeyColumnName =
    config.primaryKeys.length === 1 &&
    config.primaryKeys[0]?.columns.length === 1
      ? config.primaryKeys[0].columns[0]?.name
      : undefined;
  const columns = config.columns.map((column) =>
    renderColumn(column, inlinePrimaryKeyColumnName),
  );
  const primaryKeys = inlinePrimaryKeyColumnName
    ? []
    : config.primaryKeys.map((key) => renderPrimaryKey(key.columns));
  const uniqueConstraints = config.uniqueConstraints.map((constraint) =>
    renderUniqueConstraint(constraint.columns),
  );
  const columnDefinitions = [...columns, ...primaryKeys, ...uniqueConstraints];

  return {
    name: config.name,
    createSql: `CREATE TABLE IF NOT EXISTS ${renderIdentifier(config.name)} (
  ${columnDefinitions.join(",\n  ")}
)`,
    indexes: config.indexes.map(renderIndex),
  };
}

function getTableEnsureKey(table: SqlTableSchema): string {
  return `sql-table:${table.name}`;
}

// Two binds per table; the schema has far fewer tables than this.
const REQUIRED_COLUMN_TABLES_PER_STATEMENT = sqliteRowsPerStatement(2);

// One read of every checked table's stored columns. The first obsolete table,
// in ensure order, fails before any DDL runs; absent lazy tables are allowed.
async function assertRequiredColumns(
  execSql: ExecSql,
  tables: ReadonlyArray<SqlTableSchema>,
): Promise<void> {
  const checked = tables.filter(
    (table) => (table.requiredColumns?.length ?? 0) > 0,
  );
  const storedColumns = new Map<string, Set<string>>();
  for (
    let offset = 0;
    offset < checked.length;
    offset += REQUIRED_COLUMN_TABLES_PER_STATEMENT
  ) {
    const batch = checked.slice(
      offset,
      offset + REQUIRED_COLUMN_TABLES_PER_STATEMENT,
    );
    const rows = await execSql(
      batch
        .map(() => "SELECT ? AS table_name, name FROM pragma_table_info(?)")
        .join(" UNION ALL "),
      batch.flatMap((table) => [table.name, table.name]),
    );
    for (const { name, table_name: tableName } of rows) {
      const tableKey = String(tableName);
      const columns = storedColumns.get(tableKey) ?? new Set<string>();
      columns.add(String(name).toLowerCase());
      storedColumns.set(tableKey, columns);
    }
  }
  for (const table of checked) {
    const stored = storedColumns.get(table.name);
    if (
      stored &&
      table.requiredColumns?.some((column) => !stored.has(column.toLowerCase()))
    ) {
      throw new Error(
        `Local database schema for ${table.name} is obsolete; reset the local database before continuing`,
      );
    }
  }
}

const TABLE_MIGRATE_SAVEPOINT = "sql_table_schema_migrate";

async function migrateAndVerifyTables(
  execSql: ExecSql,
  tables: ReadonlyArray<SqlTableSchema>,
): Promise<void> {
  const migratable = tables.filter((table) => table.migrate !== undefined);
  if (migratable.length === 0) {
    await assertRequiredColumns(execSql, tables);
    return;
  }
  await execSql(`SAVEPOINT ${TABLE_MIGRATE_SAVEPOINT}`);
  try {
    for (const table of migratable) {
      await table.migrate?.(execSql);
    }
    await assertRequiredColumns(execSql, tables);
    await execSql(`RELEASE SAVEPOINT ${TABLE_MIGRATE_SAVEPOINT}`);
  } catch (error) {
    await rollbackSqlSavepoint(execSql, TABLE_MIGRATE_SAVEPOINT).catch(
      () => undefined,
    );
    throw error;
  }
}

// Table ensures run on every query path, so completed ones are
// remembered per connection: a re-ensure of an already-ensured table skips the
// DDL round-trips AND the serialized mutation lock, keeping diagnostic reads
// from queueing behind bulk-import writes just to re-issue CREATE IF NOT
// EXISTS no-ops. `resetConnectionSchemaMemo` forgets the memo when the schema
// is rebuilt out from under the runtime (local backup restore).
export async function ensureSqlTables(
  execSql: ExecSql,
  tables: ReadonlyArray<SqlTableSchema>,
): Promise<void> {
  const pendingByName = new Map<string, SqlTableSchema>();
  for (const table of tables) {
    if (
      !pendingByName.has(table.name) &&
      !hasCompletedConnectionOnce(execSql, getTableEnsureKey(table))
    ) {
      pendingByName.set(table.name, table);
    }
  }
  const pendingTables = [...pendingByName.values()];
  if (pendingTables.length === 0) {
    return;
  }

  // Each statement is a worker message, so the DDL travels in three: every
  // required-column read, then every CREATE TABLE, then every CREATE INDEX.
  // Obsolete tables fail before any schema or data effects: the connection's
  // first ensure migrates the database to this build's version and checks the
  // required columns before those steps commit.
  await runSerializedSqlMutation(execSql, async (lockedExecSql) => {
    await ensureLocalSchemaMigrated(lockedExecSql, (migratedExecSql) =>
      migrateAndVerifyTables(migratedExecSql, pendingTables),
    );
    await lockedExecSql(
      pendingTables.map((table) => table.createSql).join(";\n"),
    );
    const indexSql = pendingTables.flatMap((table) => table.indexes ?? []);
    if (indexSql.length > 0) {
      await lockedExecSql(indexSql.join(";\n"));
    }
  });
  for (const table of pendingTables) {
    markCompletedConnectionOnce(execSql, getTableEnsureKey(table));
  }
}
