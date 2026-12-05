import type { ExecSql } from "../sqlExec";
import type { LocalSchemaMigrationContext } from "./localSchemaMigrationTypes";

/** Step 21 helper: drop legacy `document_projection_container_idx` and retired app projections. */
export async function migrateDropLegacyProjectionIndex(
  execSql: ExecSql,
  context: LocalSchemaMigrationContext,
): Promise<void> {
  if (await context.hasTable("document_projection")) {
    await execSql('DROP INDEX IF EXISTS "document_projection_container_idx"');
  }
  for (const kind of [
    "birth_certificate",
    "credit_card",
    "driver_license",
    "passport",
  ]) {
    await execSql(`DROP TABLE IF EXISTS "${kind}_projection"`);
  }
}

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
