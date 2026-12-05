import type { ExecSql } from "../sqlExec";

/** Step 24: add the device-local `local_sync_notices` table and timestamp index. */
export async function migrateAddLocalSyncNotices(
  execSql: ExecSql,
): Promise<void> {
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
