import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { unexpectedSecurityIncidents } from "../../../test/helpers/workflows/unexpectedSecurityIncidents";
import { BACKUP_FORMAT_VERSION } from "../../data/backup/backupConstants";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import { localSchemaMigrations } from "../../data/sqlite/migrations/localSchemaMigrations";
import { migrateLocalSchema } from "../../data/sqlite/migrations/migrateLocalSchema";
import { documentLoroWindowTables } from "../../data/sqlite/schema/documentLoroWindowSchema";
import { documentTables } from "../../data/sqlite/schema/documentRecordSchema";
import { LOCAL_SCHEMA_MIGRATIONS_TABLE } from "../../data/sqlite/sqlSchema";
import { exportLocalBackupBytes } from "./exportBackup";
import { restoreLocalBackupBytes } from "./restoreBackup";

const VERSION_21_STEPS = localSchemaMigrations.filter(
  ({ version }) => version <= 21,
);

const DOCUMENTS_TABLE_SQL = documentTables.find(
  ({ name }) => name === "documents",
)?.createSql;

const LORO_WINDOWS_TABLE_SQL = documentLoroWindowTables.find(
  ({ name }) => name === "document_loro_windows",
)?.createSql;

test("restoring a pre-v22 .tbu v19 backup forward-migrates to v22 and drops retired rotation-baseline state", async () => {
  if (!DOCUMENTS_TABLE_SQL || !LORO_WINDOWS_TABLE_SQL) {
    throw new Error("Expected documents and document_loro_windows schemas");
  }
  const source = await createTestExecSql("backup-pre-v22-source");
  const target = await createTestExecSql("backup-pre-v22-target");
  try {
    await migrateLocalSchema(source.execSql, { migrations: VERSION_21_STEPS });
    await source.execSql(DOCUMENTS_TABLE_SQL);
    await source.execSql(LORO_WINDOWS_TABLE_SQL);
    await source.execSql(`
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
    await source.execSql(`
      CREATE TABLE "document_staged_baseline_uploads" (
        "document_id" text PRIMARY KEY NOT NULL,
        "baseline_id" text NOT NULL,
        "payload" text NOT NULL
      )
    `);

    const now = "2026-12-04T12:00:00.000Z";
    await source.execSql(
      `INSERT INTO "documents"
         ("app_kind", "local_id", "document_id", "access_epoch",
          "effective_access_level", "snapshot_end_version", "updated_at")
       VALUES ('documents', 'local-doc-1', 'remote-doc-1', 2, 'admin', 'vv-1', ?)`,
      [now],
    );
    await source.execSql(
      `INSERT INTO "document_rotation_availability"
         ("app_kind", "local_id", "document_id", "judge", "status", "deaths", "changed_at")
       VALUES ('documents', 'local-doc-1', 'remote-doc-1', 'judge-v1', 'unavailable', 3, ?)`,
      [now],
    );
    await source.execSql(
      `INSERT INTO "document_staged_baseline_uploads"
         ("document_id", "baseline_id", "payload")
       VALUES ('remote-doc-1', 'baseline-1', '{}')`,
    );
    await source.execSql(
      `INSERT INTO "document_loro_windows"
         ("app_kind", "local_id", "lifetime_id", "window_id", "document_id",
          "update_ids", "counts", "judge", "opened_at", "kind")
       VALUES
         ('documents', 'local-doc-1', 'life-rot', 'win-rot', 'remote-doc-1', '["u1"]', 1, 'judge-v1', ?, 'rotation'),
         ('documents', 'local-doc-1', 'life-read', 'win-read', 'remote-doc-1', '["u2"]', 1, 'judge-v1', ?, 'read')`,
      [now, now],
    );

    const exported = await exportLocalBackupBytes({
      blobStore: createMemoryBlobStore(),
      databaseId: "pre-v22-source",
      execSql: source.execSql,
      signingFingerprint: null,
    });
    expect(exported.manifest.version).toBe(BACKUP_FORMAT_VERSION);

    const restored = await restoreLocalBackupBytes({
      blobStore: createMemoryBlobStore(),
      bytes: exported.bytes,
      execSql: target.execSql,
      securityIncidents: unexpectedSecurityIncidents,
    });
    expect(restored.manifest.version).toBe(BACKUP_FORMAT_VERSION);

    const v22Steps = await target.execSql(
      `SELECT version, name FROM "${LOCAL_SCHEMA_MIGRATIONS_TABLE}" WHERE version = 22`,
    );
    expect(v22Steps).toEqual([
      { name: "drop_document_rotation_baseline_tables", version: 22 },
    ]);

    const retiredTables = await target.execSql(
      `SELECT name FROM sqlite_master
        WHERE type = 'table'
          AND name IN ('document_rotation_availability', 'document_staged_baseline_uploads')`,
    );
    expect(retiredTables).toEqual([]);

    const windows = await target.execSql(
      `SELECT lifetime_id, kind FROM "document_loro_windows" ORDER BY lifetime_id`,
    );
    expect(windows).toEqual([{ kind: "read", lifetime_id: "life-read" }]);

    const documents = await target.execSql(
      `SELECT app_kind, local_id, document_id, access_epoch, snapshot_end_version
         FROM "documents"`,
    );
    expect(documents).toEqual([
      {
        access_epoch: 2,
        app_kind: "documents",
        document_id: "remote-doc-1",
        local_id: "local-doc-1",
        snapshot_end_version: "vv-1",
      },
    ]);
  } finally {
    source.close();
    target.close();
  }
});
