import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { migrateLocalSchema } from "./migrateLocalSchema";

test("migrateLocalSchema detects uppercase table names and applies pending column migrations", async () => {
  const { close, execSql } = await createTestExecSql("migrate-case-documents");
  try {
    await execSql(`
      CREATE TABLE "DOCUMENTS" (
        app_kind TEXT NOT NULL,
        local_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (app_kind, local_id)
      )
    `);

    await migrateLocalSchema(execSql);

    const columns = (await execSql("PRAGMA table_info('documents')")).map(
      ({ name }) => String(name),
    );
    expect(columns).toContain("peer_salt");
    expect(columns).toContain("committed_version");
  } finally {
    close();
  }
});
