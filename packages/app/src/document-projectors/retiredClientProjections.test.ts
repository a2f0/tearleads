import { expect, test } from "bun:test";
import {
  ensureLocalSchemaMigrated,
  ensureSqlTables,
  type SQLiteRuntime,
} from "@tearleads/client-sdk/sqlite";
import { createTestExecSql } from "@tearleads/test-utils";
import { bootSQLiteRuntime } from "../providers/db/bootSQLiteRuntime";
import { restoreBackupDatabase } from "../providers/db/localBackupDatabase";
import { contactClientProjection } from "./contactClientProjection";
import {
  dropRetiredAppClientProjectionTables,
  RETIRED_APP_CLIENT_PROJECTION_TABLES,
} from "./retiredClientProjections";

async function seedRetiredProjectionTables(
  execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"],
): Promise<void> {
  await execSql(
    `CREATE TABLE "credit_card_projection" (
       "local_id" text PRIMARY KEY NOT NULL,
       "card_last4" text NOT NULL
     )`,
  );
  await execSql(
    `INSERT INTO "credit_card_projection" ("local_id", "card_last4")
     VALUES ('cc-1', '4242')`,
  );
  for (const table of RETIRED_APP_CLIENT_PROJECTION_TABLES) {
    if (table === "credit_card_projection") continue;
    await execSql(
      `CREATE TABLE "${table}" ("local_id" text PRIMARY KEY NOT NULL)`,
    );
    await execSql(`INSERT INTO "${table}" ("local_id") VALUES ('row-1')`);
  }
}

async function listRemainingRetiredTables(
  execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"],
) {
  return execSql(
    `SELECT name FROM sqlite_master
      WHERE type = 'table'
        AND name IN (${RETIRED_APP_CLIENT_PROJECTION_TABLES.map(() => "?").join(", ")})`,
    [...RETIRED_APP_CLIENT_PROJECTION_TABLES],
  );
}

test("dropRetiredAppClientProjectionTables removes retired tables while preserving active tables", async () => {
  const { close, execSql } = await createTestExecSql(
    "retired-client-projections-ensure",
  );
  try {
    await ensureLocalSchemaMigrated(execSql);
    await ensureSqlTables(execSql, contactClientProjection.tables);
    await seedRetiredProjectionTables(execSql);

    await dropRetiredAppClientProjectionTables(execSql);

    expect(await listRemainingRetiredTables(execSql)).toEqual([]);
    const contactsPresent = await execSql(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'contact_projection'`,
    );
    expect(contactsPresent).toEqual([{ name: "contact_projection" }]);
    // Idempotent when no retired tables remain.
    await dropRetiredAppClientProjectionTables(execSql);
  } finally {
    close();
  }
});

test("bootSQLiteRuntime drops retired client projection tables once via step 21 migration on upgrade boot", async () => {
  const { close, execSql } = await createTestExecSql(
    "retired-client-projections-boot",
  );
  try {
    await ensureLocalSchemaMigrated(execSql);
    await execSql("DELETE FROM local_schema_migrations WHERE version = 21");
    await seedRetiredProjectionTables(execSql);

    const client: SQLiteRuntime["client"] = {
      close: async () => ({ ok: true }),
      delete: async () => ({ ok: true }),
      destroy() {},
      exec: async ({ bind, sql }) => ({
        ok: true,
        rows: await execSql(sql, bind),
      }),
      init: async () => ({ ok: true }),
      ping: async () => ({ ok: true, message: "pong" }),
      wipeStorage: async () => ({ ok: true }),
    };
    const runtime: SQLiteRuntime = {
      client,
      deleteData: async () => {},
      destroy: () => {},
      id: "boot-test-runtime",
      terminateNow: () => {},
    };

    await bootSQLiteRuntime(
      runtime,
      "upgrade-db",
      "memory",
      async () => "test-key",
      () => {},
    );
    expect(await listRemainingRetiredTables(execSql)).toEqual([]);
  } finally {
    close();
  }
});

test("restoreBackupDatabase drops retired client projection tables from restored backups", async () => {
  const { close, execSql } = await createTestExecSql(
    "retired-client-projections-restore",
  );
  try {
    await ensureLocalSchemaMigrated(execSql);
    await restoreBackupDatabase({
      execSql,
      indexes: [],
      tables: [
        {
          columns: ["local_id", "card_last4"],
          name: "credit_card_projection",
          rows: [{ card_last4: "4242", local_id: "cc-backup-1" }],
          sql: 'CREATE TABLE "credit_card_projection" ("local_id" text PRIMARY KEY NOT NULL, "card_last4" text NOT NULL)',
        },
        {
          columns: ["local_id"],
          name: "passport_projection",
          rows: [{ local_id: "pp-backup-1" }],
          sql: 'CREATE TABLE "passport_projection" ("local_id" text PRIMARY KEY NOT NULL)',
        },
      ],
    });
    expect(await listRemainingRetiredTables(execSql)).toEqual([]);
  } finally {
    close();
  }
});
