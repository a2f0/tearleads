import type { ExecSql } from "../sqlExec";
import type { LocalSchemaMigrationContext } from "./localSchemaMigrationTypes";

const STEP_26_DOCUMENT_FTS_WORD_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "document_search_fts_word" USING fts5(
  title,
  structured_text,
  attachment_text,
  body_text,
  type_text,
  content='document_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)`;

const STEP_26_CONTAINER_FTS_WORD_DDL = `CREATE VIRTUAL TABLE IF NOT EXISTS "container_search_fts_word" USING fts5(
  name,
  type_text,
  content='container_search_content',
  content_rowid='search_rowid',
  tokenize='unicode61 remove_diacritics 2'
)`;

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
 * in word search. Rebuilds any pre-existing word FTS5 virtual table in place
 * with the new `type_text` column so existing content rows stay searchable and
 * consistent with external-content FTS5 `'delete'` operations before the v2
 * backfill or container sync rewrites them.
 */
export async function migrateAddSearchTypeText(
  execSql: ExecSql,
  context: LocalSchemaMigrationContext,
): Promise<void> {
  const hadDocumentWordFts = await context.hasTable("document_search_fts_word");
  const hadContainerWordFts = await context.hasTable(
    "container_search_fts_word",
  );
  await execSql('DROP TABLE IF EXISTS "document_search_fts_word"');
  await execSql('DROP TABLE IF EXISTS "container_search_fts_word"');
  if (await context.hasTable("document_search_content")) {
    await addTextColumnIfMissing(execSql, "document_search_content");
    if (hadDocumentWordFts) {
      await execSql(STEP_26_DOCUMENT_FTS_WORD_DDL);
      await execSql(
        'INSERT INTO "document_search_fts_word"("document_search_fts_word") VALUES(\'rebuild\')',
      );
    }
  }
  if (await context.hasTable("container_search_content")) {
    await addTextColumnIfMissing(execSql, "container_search_content");
    if (hadContainerWordFts) {
      await execSql(STEP_26_CONTAINER_FTS_WORD_DDL);
      await execSql(
        'INSERT INTO "container_search_fts_word"("container_search_fts_word") VALUES(\'rebuild\')',
      );
    }
  }
}
