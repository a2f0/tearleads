import type { ExecSql } from "../sqlExec";
import type { LocalSchemaMigrationContext } from "./localSchemaMigrationTypes";

/**
 * Project each document's optional custom icon slug from its Loro metadata
 * map so listings, search results, and info panels can render it without
 * opening every document snapshot. Nullable and unindexed.
 */
export async function migrateAddDocumentProjectionIcon(
  execSql: ExecSql,
  context: LocalSchemaMigrationContext,
): Promise<void> {
  if (!(await context.hasTable("document_projection"))) return;
  const columns = new Set(
    (await execSql("SELECT name FROM pragma_table_info('document_projection')"))
      .map(({ name }) => name)
      .filter((name): name is string => typeof name === "string"),
  );
  if (!columns.has("icon")) {
    await execSql('ALTER TABLE "document_projection" ADD COLUMN "icon" TEXT');
  }
}
