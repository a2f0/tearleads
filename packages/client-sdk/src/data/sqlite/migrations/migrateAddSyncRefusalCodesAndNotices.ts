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
 * `local_intents`, and create the device-local `local_sync_notices` table.
 */
export async function migrateAddSyncRefusalCodesAndNotices(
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
  await execSql(`
    CREATE TABLE IF NOT EXISTS "local_sync_notices" (
      "id" text PRIMARY KEY NOT NULL,
      "kind" text NOT NULL,
      "organization_id" text,
      "object_id" text NOT NULL,
      "refusal_code" text NOT NULL,
      "message" text NOT NULL,
      "created_at" text NOT NULL
    )
  `);
  await execSql(
    'CREATE INDEX IF NOT EXISTS "local_sync_notices_created_at_idx" ON "local_sync_notices" ("created_at")',
  );
}
