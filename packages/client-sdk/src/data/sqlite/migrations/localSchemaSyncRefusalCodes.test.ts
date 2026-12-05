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

    expect(documentColumns).toEqual(["sync_failure_code"]);
    expect(intentColumns).toEqual(["failure_code"]);
    expect(noticeTables).toEqual([{ name: "local_sync_notices" }]);
  } finally {
    close();
  }
});
