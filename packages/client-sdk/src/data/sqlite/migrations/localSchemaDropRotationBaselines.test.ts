import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { documentLoroWindowTables } from "../schema/documentLoroWindowSchema";
import { localSchemaMigrations } from "./localSchemaMigrations";
import { migrateLocalSchema } from "./migrateLocalSchema";

const VERSION_21_STEPS = localSchemaMigrations.filter(
  ({ version }) => version <= 21,
);

test("migration v22 drops retired rotation-baseline tables and clears legacy rotation Loro windows", async () => {
  const { close, execSql } = await createTestExecSql(
    "local-schema-v22-drop-rotation-baselines",
  );
  try {
    await migrateLocalSchema(execSql, { migrations: VERSION_21_STEPS });
    const loroWindowsTable = documentLoroWindowTables.find(
      ({ name }) => name === "document_loro_windows",
    );
    if (!loroWindowsTable) {
      throw new Error("Expected document_loro_windows schema");
    }
    await execSql(loroWindowsTable.createSql);
    await execSql(`
      CREATE TABLE "document_rotation_availability" (
        "app_kind" text NOT NULL,
        "local_id" text NOT NULL,
        "document_id" text NOT NULL,
        "judge" text NOT NULL,
        "status" text NOT NULL,
        "deaths" integer NOT NULL,
        "left_out" text,
        "trying" text,
        "changed_at" text NOT NULL,
        PRIMARY KEY ("app_kind", "local_id")
      )
    `);
    await execSql(`
      CREATE TABLE "document_staged_baseline_uploads" (
        "document_id" text PRIMARY KEY NOT NULL,
        "baseline_id" text NOT NULL
      )
    `);
    await execSql(`
      INSERT INTO "document_loro_windows"
        ("app_kind", "local_id", "lifetime_id", "window_id", "document_id", "update_ids", "counts", "judge", "opened_at", "kind")
      VALUES
        ('documents', 'local-1', 'life-1', 'win-1', 'doc-1', '["u1"]', 1, 'judge', '2026-12-04T00:00:00.000Z', 'rotation'),
        ('documents', 'local-1', 'life-2', 'win-2', 'doc-1', '["u2"]', 1, 'judge', '2026-12-04T00:00:00.000Z', 'read')
    `);

    await migrateLocalSchema(execSql);

    const remainingTables = await execSql(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('document_rotation_availability', 'document_staged_baseline_uploads')`,
    );
    expect(remainingTables).toEqual([]);

    const windows = await execSql(
      `SELECT lifetime_id, kind FROM "document_loro_windows" ORDER BY lifetime_id`,
    );
    expect(windows).toEqual([{ kind: "read", lifetime_id: "life-2" }]);
  } finally {
    close();
  }
});
