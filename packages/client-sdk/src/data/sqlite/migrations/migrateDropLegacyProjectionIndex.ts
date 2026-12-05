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
