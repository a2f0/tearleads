import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { documentProjectionTables } from "../schema/documentProjectionSchema";
import { ensureSqlTables } from "../sqlSchema";
import { localSchemaMigrations } from "./localSchemaMigrations";
import { migrateLocalSchema } from "./migrateLocalSchema";

const CREATED_AT = "2026-11-01T00:00:00.000Z";

test("step 19 adds nullable icon to document_projection and keeps existing rows", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-document-projection-icon",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.filter((step) => step.version < 19),
    });
    const projection = documentProjectionTables.find(
      ({ name }) => name === "document_projection",
    );
    if (!projection) {
      throw new Error("Document projection table schema is missing");
    }
    const previous = projection.createSql.replace(/\s*"icon"[^,\n]+,\n/u, "\n");
    expect(previous).not.toContain('"icon"');
    await execSql(previous);
    await execSql(
      `INSERT INTO document_projection (local_id, document_id, container_id, document_kind, title, updated_at)
       VALUES ('note-1', 'doc-1', 'root-1', 'note', 'Existing note', ?)`,
      [CREATED_AT],
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");

    expect(
      await execSql(
        "SELECT local_id, icon, title FROM document_projection ORDER BY local_id ASC",
      ),
    ).toEqual([{ icon: null, local_id: "note-1", title: "Existing note" }]);
    await ensureSqlTables(execSql, documentProjectionTables);
  } finally {
    close();
  }
});

test("step 19 skips a database that never created document_projection", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-document-projection-icon-absent",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: localSchemaMigrations.filter((step) => step.version < 19),
    });
    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    await ensureSqlTables(execSql, documentProjectionTables);
  } finally {
    close();
  }
});
