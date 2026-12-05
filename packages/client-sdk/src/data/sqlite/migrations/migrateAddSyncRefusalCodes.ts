import type { ExecSql } from "../sqlExec";
import type { LocalSchemaMigrationContext } from "./localSchemaMigrationTypes";

async function addTextColumnIfMissing(
  execSql: ExecSql,
  context: LocalSchemaMigrationContext,
  table: string,
  column: string,
): Promise<void> {
  if (!(await context.hasTable(table))) {
    return;
  }
  const info = await execSql(`PRAGMA table_info("${table}")`);
  if (info.some((row) => Reflect.get(row, "name") === column)) {
    return;
  }
  await execSql(`ALTER TABLE "${table}" ADD COLUMN "${column}" text`);
}

/**
 * Step 23 schema helper: add typed refusal code columns to `documents` and
 * `local_intents`.
 */
export async function migrateAddSyncRefusalCodes(
  execSql: ExecSql,
  context: LocalSchemaMigrationContext,
): Promise<void> {
  await addTextColumnIfMissing(
    execSql,
    context,
    "documents",
    "sync_failure_code",
  );
  await addTextColumnIfMissing(
    execSql,
    context,
    "local_intents",
    "failure_code",
  );
}
