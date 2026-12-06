import { validateBackupSchema } from "../../data/backup/backupSchemaValidation";
import type {
  BackupIndex,
  BackupSqlValue,
  BackupTable,
} from "../../data/backup/backupTypes";
import {
  isSecurityAnchorTableName,
  mergeSecurityAnchorBackupIndexes,
  mergeSecurityAnchorBackupTables,
} from "../../data/backup/securityAnchorBackupMerge";
import { DEVICE_LOCAL_TABLE_NAMES } from "../../data/sqlite/schema/userDeviceEnrollmentSchema";
import {
  type ExecSql,
  migrateLocalSchema,
  resetConnectionSchemaMemo,
  runSerializedSqlMutation,
  type SqlRow,
  type SqlRowValue,
  withLocalSchemaMigrationLock,
} from "../../data/sqlite/sqlSchema";
import { reconcileRestoredBackupDocuments } from "./reconcileRestoredDocuments";

interface UserTableDefinition {
  readonly name: string;
  readonly sql: string;
}

interface UserIndexDefinition {
  readonly name: string;
  readonly sql: string;
  readonly tableName: string;
}

interface DatabaseBackupProgress {
  readonly current: number;
  readonly item: string;
  readonly phase: "database";
  readonly total: number;
}

function readString(row: SqlRow, key: string): string {
  const value = row[key];
  return typeof value === "string" ? value : "";
}

function readNumber(row: SqlRow | undefined, key: string): number {
  const value = row?.[key];
  return typeof value === "number" ? value : 0;
}

export function quoteSqlIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function normalizeSqlValue(value: SqlRowValue | undefined): BackupSqlValue {
  return value === undefined ? null : value;
}

function normalizeBackupSqlValue(value: BackupSqlValue): SqlRowValue {
  return value;
}

const VIRTUAL_TABLE_SQL_PATTERN = /^CREATE\s+VIRTUAL\s+TABLE\b/iu;
const FTS5_SHADOW_TABLE_SUFFIXES = [
  "_data",
  "_idx",
  "_content",
  "_docsize",
  "_config",
] as const;

function isVirtualTableDefinition(table: UserTableDefinition): boolean {
  return VIRTUAL_TABLE_SQL_PATTERN.test(table.sql.trim());
}

function collectFtsShadowTableNames(
  tables: ReadonlyArray<UserTableDefinition>,
): Set<string> {
  const shadows = new Set<string>();
  for (const table of tables) {
    if (!isVirtualTableDefinition(table)) {
      continue;
    }
    const lowerName = table.name.toLowerCase();
    for (const suffix of FTS5_SHADOW_TABLE_SUFFIXES) {
      shadows.add(`${lowerName}${suffix}`);
    }
  }
  return shadows;
}

/**
 * Tables that belong to this install alone. A backup carries data to another
 * device, and these hold what must never leave this one, so an export skips
 * them, and a restore neither drops the live table nor accepts one from a
 * backup under the same name.
 */
function isDeviceLocalTableName(name: string): boolean {
  return DEVICE_LOCAL_TABLE_NAMES.has(name.toLowerCase());
}

function filterRegularBackupTables(
  tables: ReadonlyArray<UserTableDefinition>,
): UserTableDefinition[] {
  const shadowNames = collectFtsShadowTableNames(tables);
  return tables.filter(
    (table) =>
      !isVirtualTableDefinition(table) &&
      !shadowNames.has(table.name.toLowerCase()) &&
      !isDeviceLocalTableName(table.name),
  );
}

async function listUserTableDefinitions(
  execSql: ExecSql,
): Promise<UserTableDefinition[]> {
  const rows = await execSql(`
    SELECT name, sql
    FROM sqlite_master
    WHERE type = 'table'
      AND name NOT LIKE 'sqlite_%'
      AND sql IS NOT NULL
    ORDER BY name ASC
  `);

  return rows
    .map((row) => ({
      name: readString(row, "name"),
      sql: readString(row, "sql"),
    }))
    .filter((table) => table.name);
}

async function listUserIndexDefinitions(
  execSql: ExecSql,
): Promise<UserIndexDefinition[]> {
  const rows = await execSql(`
    SELECT name, tbl_name, sql
    FROM sqlite_master
    WHERE type = 'index'
      AND name NOT LIKE 'sqlite_%'
      AND sql IS NOT NULL
    ORDER BY name ASC
  `);

  return rows
    .map((row) => ({
      name: readString(row, "name"),
      sql: readString(row, "sql"),
      tableName: readString(row, "tbl_name"),
    }))
    .filter((index) => index.name && index.sql);
}

async function readTableBackup(
  execSql: ExecSql,
  table: UserTableDefinition,
): Promise<BackupTable> {
  const columnRows = await execSql(
    `PRAGMA table_info(${quoteSqlIdentifier(table.name)})`,
  );
  const columns = columnRows
    .map((row) => readString(row, "name"))
    .filter(Boolean);
  const columnSql = columns.map(quoteSqlIdentifier).join(", ");
  const rows =
    columns.length === 0
      ? []
      : await execSql(
          `SELECT ${columnSql} FROM ${quoteSqlIdentifier(table.name)}`,
        );

  return {
    columns,
    name: table.name,
    rows: rows.map((row) =>
      Object.fromEntries(
        columns.map((column) => [column, normalizeSqlValue(row[column])]),
      ),
    ),
    sql: table.sql,
  };
}

async function readSecurityAnchorTableBackups(input: {
  readonly execSql: ExecSql;
  readonly tables: ReadonlyArray<UserTableDefinition>;
}): Promise<BackupTable[]> {
  const backups: BackupTable[] = [];
  for (const table of input.tables) {
    if (isSecurityAnchorTableName(table.name)) {
      backups.push(await readTableBackup(input.execSql, table));
    }
  }
  return backups;
}

export async function readBackupDatabase(input: {
  readonly execSql: ExecSql;
  readonly onProgress?:
    | ((progress: DatabaseBackupProgress) => void)
    | undefined;
}): Promise<{
  readonly indexes: BackupIndex[];
  readonly tableNames: ReadonlySet<string>;
  readonly tables: BackupTable[];
}> {
  const allTableDefinitions = await listUserTableDefinitions(input.execSql);
  const tableDefinitions = filterRegularBackupTables(allTableDefinitions);
  const regularTableNames = new Set(
    tableDefinitions.map((table) => table.name),
  );
  const regularLowerTableNames = new Set(
    tableDefinitions.map((table) => table.name.toLowerCase()),
  );
  const indexDefinitions = (
    await listUserIndexDefinitions(input.execSql)
  ).filter((index) =>
    regularLowerTableNames.has(index.tableName.toLowerCase()),
  );
  const tables: BackupTable[] = [];
  for (const [index, table] of tableDefinitions.entries()) {
    input.onProgress?.({
      current: index + 1,
      item: table.name,
      phase: "database",
      total: tableDefinitions.length,
    });
    tables.push(await readTableBackup(input.execSql, table));
  }

  return {
    indexes: indexDefinitions.map((index): BackupIndex => ({ ...index })),
    tableNames: regularTableNames,
    tables,
  };
}

export async function preflightSecurityAnchorRestore(input: {
  readonly execSql: ExecSql;
  readonly restoredTables: ReadonlyArray<BackupTable>;
}): Promise<void> {
  await runSerializedSqlMutation(input.execSql, async (execSql) => {
    await execSql("BEGIN");
    try {
      const currentDefinitions = await listUserTableDefinitions(execSql);
      const current = await readSecurityAnchorTableBackups({
        execSql,
        tables: currentDefinitions,
      });
      await mergeSecurityAnchorBackupTables({
        current,
        restored: input.restoredTables,
      });
      await execSql("COMMIT");
    } catch (error) {
      await execSql("ROLLBACK").catch(() => undefined);
      throw error;
    }
  });
}

// A merged anchor row may omit a live-only column (see `projectBackupRow`);
// leaving it out of the INSERT lets SQLite apply the column default.
async function insertBackupTable(input: {
  readonly execSql: ExecSql;
  readonly table: BackupTable;
}): Promise<void> {
  const tableName = quoteSqlIdentifier(input.table.name);
  for (const row of input.table.rows) {
    const columns = input.table.columns.filter((column) =>
      Object.hasOwn(row, column),
    );
    if (columns.length === 0) {
      await input.execSql(`INSERT INTO ${tableName} DEFAULT VALUES`);
      continue;
    }
    await input.execSql(
      `INSERT INTO ${tableName} (${columns
        .map(quoteSqlIdentifier)
        .join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      columns.map((column) => normalizeBackupSqlValue(row[column] ?? null)),
    );
  }
}

async function replaceDatabaseFromBackup(
  execSql: ExecSql,
  input: {
    readonly indexes: ReadonlyArray<BackupIndex>;
    readonly tables: ReadonlyArray<BackupTable>;
  },
): Promise<void> {
  await execSql("BEGIN IMMEDIATE");
  try {
    const allCurrentTables = await listUserTableDefinitions(execSql);
    const virtualTables = allCurrentTables.filter(isVirtualTableDefinition);
    const currentTables = filterRegularBackupTables(allCurrentTables);
    const currentTableNames = new Set(currentTables.map((table) => table.name));
    const currentLowerTableNames = new Set(
      currentTables.map((table) => table.name.toLowerCase()),
    );
    const currentSecurityAnchors = await readSecurityAnchorTableBackups({
      execSql,
      tables: currentTables,
    });
    // Repeating the merge under the write transaction closes the gap
    // between the side-effect-free preflight and the authoritative write.
    const restoredTables = await mergeSecurityAnchorBackupTables({
      current: currentSecurityAnchors,
      restored: input.tables.filter(
        (table) => !isDeviceLocalTableName(table.name),
      ),
    });
    const restoredIndexes = mergeSecurityAnchorBackupIndexes({
      current: (await listUserIndexDefinitions(execSql)).filter((index) =>
        currentLowerTableNames.has(index.tableName.toLowerCase()),
      ),
      currentTableNames,
      restored: input.indexes.filter(
        (index) => !isDeviceLocalTableName(index.tableName),
      ),
    });
    // Drop virtual tables first; SQLite automatically drops their shadow tables.
    for (const table of [...virtualTables].reverse()) {
      await execSql(`DROP TABLE IF EXISTS ${quoteSqlIdentifier(table.name)}`);
    }
    for (const table of [...currentTables].reverse()) {
      await execSql(`DROP TABLE IF EXISTS ${quoteSqlIdentifier(table.name)}`);
    }
    for (const table of restoredTables) {
      await execSql(table.sql);
    }
    for (const table of restoredTables) {
      await insertBackupTable({ execSql, table });
    }
    for (const index of restoredIndexes) {
      await execSql(index.sql);
    }
    // Bring an older backup to this build's schema before committing.
    // It reads the ledger as SQLite stored it under the backup's own DDL
    // (which can coerce or constrain the payload's rows), so a backup
    // this build cannot migrate never replaces the live data.
    await migrateLocalSchema(execSql, { crossTabLockHeld: true });
    await reconcileRestoredBackupDocuments(execSql);
    await execSql("COMMIT");
  } catch (error) {
    await execSql("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

export async function restoreBackupDatabase(input: {
  readonly execSql: ExecSql;
  readonly indexes: ReadonlyArray<BackupIndex>;
  readonly tables: ReadonlyArray<BackupTable>;
}): Promise<void> {
  validateBackupSchema(input);
  await runSerializedSqlMutation(input.execSql, async (execSql) => {
    const wasForeignKeysEnabled =
      readNumber((await execSql("PRAGMA foreign_keys"))[0], "foreign_keys") ===
      1;
    if (wasForeignKeysEnabled) {
      await execSql("PRAGMA foreign_keys = OFF");
    }

    try {
      // Held from BEGIN through COMMIT or ROLLBACK, so another tab's
      // migration check reads the ledger only once the restore settles. The
      // worker's transaction lease also holds that tab's statements back
      // while the restore's transaction is open, but a migration check waits
      // here rather than being refused at the lease's wait bound.
      await withLocalSchemaMigrationLock(async () => {
        try {
          await replaceDatabaseFromBackup(execSql, input);
        } finally {
          // The restore rebuilt every user table, so completed schema-ensure
          // memos and read caches across this tab and sibling tabs are stale.
          // Broadcast invalidation before releasing the cross-tab lock; other
          // tabs apply it once their BroadcastChannel message is delivered.
          resetConnectionSchemaMemo(input.execSql);
        }
      });
    } finally {
      if (wasForeignKeysEnabled) {
        await execSql("PRAGMA foreign_keys = ON").catch(() => undefined);
      }
    }
  });
}
