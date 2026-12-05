import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { readBackupDatabase, restoreBackupDatabase } from "./backupDatabase";

test("backups preserve persisted document and intent refusal codes across restore", async () => {
  const source = await createTestExecSql("v23-backup-source");
  const target = await createTestExecSql("v23-backup-target");
  try {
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

    const backup = await readBackupDatabase({ execSql: source.execSql });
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
  } finally {
    source.close();
    target.close();
  }
});
