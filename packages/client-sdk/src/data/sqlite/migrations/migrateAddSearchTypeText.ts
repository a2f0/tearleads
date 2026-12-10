import type { ExecSql } from "../sqlExec";
import type { LocalSchemaMigrationContext } from "./localSchemaMigrationTypes";

async function addTextColumnIfMissing(
  execSql: ExecSql,
  table: "document_search_content" | "container_search_content",
): Promise<void> {
  const columns = await execSql(
    `SELECT name FROM pragma_table_info('${table}') WHERE name = 'type_text'`,
  );
  if (columns.length > 0) return;
  await execSql(
    `ALTER TABLE "${table}" ADD COLUMN "type_text" TEXT NOT NULL DEFAULT ''`,
  );
}

/**
 * Step 26: add `type_text` to `document_search_content` and
 * `container_search_content` so typing document or folder type strings matches
 * in word search. Drops the derived word FTS5 virtual tables so the next search
 * schema ensure recreates and rebuilds them with the `type_text` column;
 * existing document rows reindex on the next backfill pass via
 * `DOCUMENT_SEARCH_INDEX_VERSION`, and containers reconcile on the next sync.
 */
export async function migrateAddSearchTypeText(
  execSql: ExecSql,
  context: LocalSchemaMigrationContext,
): Promise<void> {
  await execSql('DROP TABLE IF EXISTS "document_search_fts_word"');
  await execSql('DROP TABLE IF EXISTS "container_search_fts_word"');
  if (await context.hasTable("document_search_content")) {
    await addTextColumnIfMissing(execSql, "document_search_content");
  }
  if (await context.hasTable("container_search_content")) {
    await addTextColumnIfMissing(execSql, "container_search_content");
  }
}
