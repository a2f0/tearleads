import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { localSyncNoticeTables } from "../../data/sqlite/schema/localSyncNoticeSchema";
import { ensureSqlTables } from "../../data/sqlite/sqlSchema";
import { readBackupDatabase, restoreBackupDatabase } from "./backupDatabase";

test("backups preserve refusal codes while keeping local_sync_notices device-local", async () => {
  const source = await createTestExecSql("v24-backup-source");
  const target = await createTestExecSql("v24-backup-target");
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
    await source.execSql(`
      CREATE TABLE "local_intents" (
        "id" text PRIMARY KEY NOT NULL,
        "lane" text NOT NULL,
        "subject_id" text NOT NULL,
        "intent_type" text NOT NULL,
        "sync_status" text NOT NULL,
        "failure_code" text,
        "last_error" text,
        "created_at" text NOT NULL,
        "updated_at" text NOT NULL
      )
    `);
    await source.execSql(
      `INSERT INTO "documents" (
        "app_kind", "local_id", "sync_failure_code", "sync_failure_message",
        "sync_failure_attempted_at", "updated_at"
      ) VALUES ('documents', 'doc-1', 'write_access_denied', 'Write access denied (403)', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`,
    );
    await source.execSql(
      `INSERT INTO "local_intents" (
        "id", "lane", "subject_id", "intent_type", "sync_status",
        "failure_code", "last_error", "created_at", "updated_at"
      ) VALUES ('intent-1', 'document.placement', 'remote-doc-1', 'document.move', 'unavailable', 'destination_deleted', 'Target deleted', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')`,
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
    expect(backup.tableNames.has("local_intents")).toBe(true);

    await restoreBackupDatabase({ execSql: target.execSql, ...backup });

    expect(
      await target.execSql(
        `SELECT local_id, sync_failure_code FROM "documents"`,
      ),
    ).toEqual([
      { local_id: "doc-1", sync_failure_code: "write_access_denied" },
    ]);
    expect(
      await target.execSql(`SELECT id, failure_code FROM "local_intents"`),
    ).toEqual([{ failure_code: "destination_deleted", id: "intent-1" }]);
    expect(await target.execSql(`SELECT id FROM "local_sync_notices"`)).toEqual(
      [{ id: "target-notice" }],
    );
  } finally {
    source.close();
    target.close();
  }
});
