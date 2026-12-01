import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { documentProjectionTables } from "../schema/documentProjectionSchema";
import { ensureSqlTables } from "../sqlSchema";
import { localSchemaMigrations } from "./localSchemaMigrations";
import { migrateLocalSchema } from "./migrateLocalSchema";

const CREATED_AT = "2026-11-01T00:00:00.000Z";
const VERSION_18_STEPS = localSchemaMigrations.filter(
  ({ version }) => version < 19,
);
const VERSION_19_STEPS = localSchemaMigrations.filter(
  ({ version }) => version < 20,
);

test("step 19 adds nullable icon to document_projection and keeps existing rows", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-document-projection-icon",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: VERSION_18_STEPS,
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
      migrations: VERSION_18_STEPS,
    });
    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    await ensureSqlTables(execSql, documentProjectionTables);
  } finally {
    close();
  }
});

test("step 20 drops legacy single-column document_projection_container_idx and ensure creates widened index", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-document-projection-container-idx",
  );
  try {
    await migrateLocalSchema(execSql, {
      migrations: VERSION_19_STEPS,
    });
    const projection = documentProjectionTables.find(
      ({ name }) => name === "document_projection",
    );
    if (!projection) {
      throw new Error("Document projection table schema is missing");
    }
    await execSql(projection.createSql);
    await execSql(
      'CREATE INDEX "document_projection_container_idx" ON "document_projection" ("container_id") WHERE "container_id" IS NOT NULL',
    );

    expect((await migrateLocalSchema(execSql)).status).toBe("behind");
    await ensureSqlTables(execSql, documentProjectionTables);

    const indexes = await execSql(
      `SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'document_projection'`,
    );
    const names = indexes.map(({ name }) => String(name));
    expect(names).not.toContain("document_projection_container_idx");
    expect(names).toContain("document_projection_container_updated_idx");

    const cols = await execSql(
      `PRAGMA index_info('document_projection_container_updated_idx')`,
    );
    expect(cols.map(({ name }) => String(name))).toEqual([
      "container_id",
      "updated_at",
      "local_id",
    ]);
  } finally {
    close();
  }
});
