import { expect, test } from "bun:test";
import {
  ensureLocalSchemaMigrated,
  ensureSqlTables,
} from "@tearleads/client-sdk/sqlite";
import { createTestExecSql } from "@tearleads/test-utils";
import { contactClientProjection } from "./contactClientProjection";
import {
  dropRetiredAppClientProjectionTables,
  RETIRED_APP_CLIENT_PROJECTION_TABLES,
} from "./retiredClientProjections";

test("retired app client projection tables and sensitive rows are dropped on upgrade and projector ensure while preserving active tables", async () => {
  const { close, execSql } = await createTestExecSql(
    "retired-client-projections",
  );
  try {
    await ensureLocalSchemaMigrated(execSql);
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

    await ensureSqlTables(execSql, contactClientProjection.tables);

    const remaining = await execSql(
      `SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN (${RETIRED_APP_CLIENT_PROJECTION_TABLES.map(() => "?").join(", ")})`,
      [...RETIRED_APP_CLIENT_PROJECTION_TABLES],
    );
    expect(remaining).toEqual([]);

    const contactsPresent = await execSql(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'contact_projection'`,
    );
    expect(contactsPresent).toEqual([{ name: "contact_projection" }]);

    // Idempotent when already absent.
    await dropRetiredAppClientProjectionTables(execSql);
  } finally {
    close();
  }
});
