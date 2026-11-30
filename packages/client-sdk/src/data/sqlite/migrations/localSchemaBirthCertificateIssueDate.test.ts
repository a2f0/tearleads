import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { localSchemaMigrations } from "./localSchemaMigrations";
import { migrateLocalSchema } from "./migrateLocalSchema";

const UPDATED_AT = "2026-11-01T00:00:00.000Z";

test("step 20 renames birth_certificate_projection.date_issued to issue_date", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-birth-certificate-issue-date",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.filter((step) => step.version < 20),
    });
    await execSql(`
      CREATE TABLE "birth_certificate_projection" (
        "local_id" text PRIMARY KEY NOT NULL,
        "document_id" text,
        "container_id" text,
        "certificate_number" text DEFAULT '' NOT NULL,
        "full_name" text DEFAULT '' NOT NULL,
        "date_of_birth" text DEFAULT '' NOT NULL,
        "place_of_birth" text DEFAULT '' NOT NULL,
        "parent_names" text DEFAULT '' NOT NULL,
        "issuing_authority" text DEFAULT '' NOT NULL,
        "date_issued" text DEFAULT '' NOT NULL,
        "updated_at" text NOT NULL
      )
    `);
    await execSql(
      `INSERT INTO birth_certificate_projection (
         local_id, document_id, container_id, full_name, date_issued, updated_at
       ) VALUES ('bc-1', 'doc-1', 'root-1', 'Maya Reyes', '1991-03-20', ?)`,
      [UPDATED_AT],
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");

    expect(
      await execSql(
        "SELECT local_id, full_name, issue_date FROM birth_certificate_projection",
      ),
    ).toEqual([
      { full_name: "Maya Reyes", issue_date: "1991-03-20", local_id: "bc-1" },
    ]);
  } finally {
    close();
  }
});

test("step 20 skips a database that never created birth_certificate_projection", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-birth-certificate-issue-date-absent",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.filter((step) => step.version < 20),
    });
    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    expect(
      await execSql(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'birth_certificate_projection'",
      ),
    ).toEqual([]);
  } finally {
    close();
  }
});

test("step 20 is a no-op when birth_certificate_projection already has issue_date", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-birth-certificate-issue-date-already-migrated",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.filter((step) => step.version < 20),
    });
    await execSql(`
      CREATE TABLE "birth_certificate_projection" (
        "local_id" text PRIMARY KEY NOT NULL,
        "issue_date" text DEFAULT '' NOT NULL,
        "updated_at" text NOT NULL
      )
    `);
    await execSql(
      `INSERT INTO birth_certificate_projection (local_id, issue_date, updated_at)
       VALUES ('bc-2', '2001-06-15', ?)`,
      [UPDATED_AT],
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    expect(
      await execSql(
        "SELECT local_id, issue_date FROM birth_certificate_projection",
      ),
    ).toEqual([{ issue_date: "2001-06-15", local_id: "bc-2" }]);
  } finally {
    close();
  }
});
