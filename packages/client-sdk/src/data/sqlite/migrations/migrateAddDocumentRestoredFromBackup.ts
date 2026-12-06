import type { ExecSql } from "../sqlExec";

/**
 * Step 25: add `documents.restored_from_backup` so remote-backed documents
 * restored from a `.tbu` local backup are preserved read-only in Recovery
 * instead of auto-wiped if they were already purged remotely before syncing.
 */
export async function migrateAddDocumentRestoredFromBackup(
  execSql: ExecSql,
): Promise<void> {
  const table = await execSql(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'documents'",
  );
  if (table.length === 0) return;
  const column = await execSql(
    "SELECT name FROM pragma_table_info('documents') WHERE name = 'restored_from_backup'",
  );
  if (column.length > 0) return;
  await execSql(
    'ALTER TABLE "documents" ADD COLUMN "restored_from_backup" INTEGER NOT NULL DEFAULT 0',
  );
}
