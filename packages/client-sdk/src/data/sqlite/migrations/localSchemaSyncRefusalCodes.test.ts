import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { localSchemaMigrations } from "./localSchemaMigrations";
import { migrateLocalSchema } from "./migrateLocalSchema";

const VERSION_22_STEPS = localSchemaMigrations.filter(
  ({ version }) => version <= 22,
);

test("migration v23 adds typed refusal code columns and local_sync_notices", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-v23-refusal-codes",
  );
  try {
    await migrateLocalSchema(execSql, { migrations: VERSION_22_STEPS });
    await execSql(`
      CREATE TABLE "documents" (
        "app_kind" text NOT NULL,
        "local_id" text NOT NULL,
        "sync_failure_message" text,
        "sync_failure_attempted_at" text,
        "updated_at" text NOT NULL,
        PRIMARY KEY ("app_kind", "local_id")
      )
    `);
    await execSql(`
      CREATE TABLE "local_intents" (
        "id" text PRIMARY KEY NOT NULL,
        "lane" text NOT NULL,
        "subject_id" text NOT NULL,
        "intent_type" text NOT NULL,
        "sync_status" text NOT NULL,
        "last_error" text,
        "created_at" text NOT NULL,
        "updated_at" text NOT NULL
      )
    `);
    await execSql(`
      INSERT INTO "local_intents" (
        "id", "lane", "subject_id", "intent_type", "sync_status", "last_error", "created_at", "updated_at"
      ) VALUES
        ('parked-foreign', 'container.create', 'folder-foreign', 'container.create', 'pending', 'Container create adoption was refused: signed by another user', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z'),
        ('normal-error', 'container.create', 'folder-normal', 'container.create', 'pending', 'Remote container create was rejected or unavailable', '2026-12-05T00:00:00.000Z', '2026-12-05T00:00:00.000Z')
    `);

    await migrateLocalSchema(execSql);

    const documentColumns = (await execSql('PRAGMA table_info("documents")'))
      .map((row) => String(Reflect.get(row, "name")))
      .filter((name) => name === "sync_failure_code");
    const intentColumns = (await execSql('PRAGMA table_info("local_intents")'))
      .map((row) => String(Reflect.get(row, "name")))
      .filter((name) => name === "failure_code");
    const noticeTables = await execSql(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'local_sync_notices'`,
    );
    const backfilledIntents = await execSql(
      `SELECT id, failure_code FROM "local_intents" ORDER BY id ASC`,
    );

    expect(documentColumns).toEqual(["sync_failure_code"]);
    expect(intentColumns).toEqual(["failure_code"]);
    expect(noticeTables).toEqual([{ name: "local_sync_notices" }]);
    expect(backfilledIntents).toEqual([
      { failure_code: null, id: "normal-error" },
      { failure_code: "foreign_container_create", id: "parked-foreign" },
    ]);
  } finally {
    close();
  }
});
