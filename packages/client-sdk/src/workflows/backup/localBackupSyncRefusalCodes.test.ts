import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { localSyncNoticeTables } from "../../data/sqlite/schema/localSyncNoticeSchema";
import { ensureSqlTables } from "../../data/sqlite/sqlSchema";
import { readBackupDatabase, restoreBackupDatabase } from "./backupDatabase";

test("backups preserve refusal codes while keeping local_sync_notices device-local", async () => {
  const source = await createTestExecSql("v23-backup-source");
  const target = await createTestExecSql("v23-backup-target");
  try {
    await ensureSqlTables(source.execSql, localSyncNoticeTables);
    await ensureSqlTables(target.execSql, localSyncNoticeTables);
    await source.execSql(`
      CREATE TABLE "documents" (
        "app_kind" text NOT NULL,
        "local_id" text NOT NULL,
        "sync_failure_code" text,
        "sync_failure_message" text,
        "sync_failure_attempted_at" text,
        "updated_at" text NOT NULL,
        PRIMARY KEY ("app_kind", "local_id")
      )
    `);
    await source.execSql(
      `INSERT INTO "documents" (
        "app_kind", "local_id", "sync_failure_code", "sync_failure_message",
        "sync_failure_attempted_at", "updated_at"
      ) VALUES ('documents', 'doc-1', 'write_access_denied', 'Write access denied (403)', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`,
    );
    await source.execSql(
      `INSERT INTO "local_sync_notices" (
        "id", "kind", "organization_id", "object_id", "refusal_code", "message", "created_at"
      ) VALUES ('source-notice', 'container_move_reverted', 'org-1', 'folder-1', 'path_too_deep', 'Moved back', '2026-12-05T00:00:00.000Z')`,
    );
    await target.execSql(
      `INSERT INTO "local_sync_notices" (
        "id", "kind", "organization_id", "object_id", "refusal_code", "message", "created_at"
      ) VALUES ('target-notice', 'container_move_reverted', 'org-1', 'folder-2', 'carried_rekey_limit_reached', 'Target notice', '2026-12-05T00:00:01.000Z')`,
    );

    const backup = await readBackupDatabase({ execSql: source.execSql });
    expect(backup.tableNames.has("local_sync_notices")).toBe(false);
    expect(backup.tableNames.has("documents")).toBe(true);

    await restoreBackupDatabase({ execSql: target.execSql, ...backup });

    expect(
      await target.execSql(
        `SELECT local_id, sync_failure_code FROM "documents"`,
      ),
    ).toEqual([
      { local_id: "doc-1", sync_failure_code: "write_access_denied" },
    ]);
    expect(await target.execSql(`SELECT id FROM "local_sync_notices"`)).toEqual(
      [{ id: "target-notice" }],
    );
  } finally {
    source.close();
    target.close();
  }
});
