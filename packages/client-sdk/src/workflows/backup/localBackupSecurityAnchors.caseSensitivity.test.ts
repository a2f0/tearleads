import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  type TestBackupPayload as BackupPayload,
  createBackupPayload,
  restoreBackupPayload,
} from "../../../test/helpers/workflows/localBackupTestHelper";
import { unexpectedSecurityIncidents } from "../../../test/helpers/workflows/unexpectedSecurityIncidents";
import {
  BACKUP_FORMAT_VERSION,
  BACKUP_MANIFEST_FORMAT as BACKUP_PAYLOAD_FORMAT,
} from "../../data/backup/backupConstants";
import {
  isSecurityAnchorTableName,
  mergeSecurityAnchorBackupIndexes,
  mergeSecurityAnchorBackupTables,
} from "../../data/backup/securityAnchorBackupMerge";
import {
  type BlobByteSource,
  type BlobBytes,
  type BlobStore,
  createBlobByteSource,
  readBlobByteSource,
} from "../../data/blobs/blobContracts";

const HASH_A = "a".repeat(64);
const HASH_B = "b".repeat(64);

class MemoryBlobStore implements BlobStore {
  readonly map = new Map<string, BlobBytes>();
  async deleteBytes(key: string) {
    this.map.delete(key);
  }
  async readBytes(key: string) {
    return this.map.get(key) ?? null;
  }
  async openByteSource(key: string): Promise<BlobByteSource | null> {
    const bytes = this.map.get(key);
    return bytes ? createBlobByteSource(bytes.slice() as BlobBytes) : null;
  }
  async writeByteSource(key: string, source: BlobByteSource) {
    await this.writeBytes(key, await readBlobByteSource(source));
  }
  async writeBytes(key: string, bytes: BlobBytes) {
    this.map.set(key, bytes.slice() as BlobBytes);
  }
}

test("uppercase security anchor table names are recognized and rejected on restore", async () => {
  expect(isSecurityAnchorTableName("SECURITY_INCIDENTS")).toBe(true);
  expect(isSecurityAnchorTableName("Access_Manifest_Checkpoints")).toBe(true);

  const target = await createTestExecSql("anchor-case-reject");
  const blobStore = new MemoryBlobStore();
  try {
    const craftedBackup: BackupPayload = {
      blobs: [],
      createdAt: "2026-11-28T00:00:00.000Z",
      database: {
        indexes: [],
        tables: [
          {
            columns: [
              "id",
              "trust_domain",
              "code",
              "operation",
              "object_kind",
              "object_id",
              "organization_id",
              "evidence_hashes",
              "detected_at",
              "last_detected_at",
              "occurrence_count",
            ],
            name: "SECURITY_INCIDENTS",
            rows: [
              {
                code: "equivocation",
                detected_at: "2099-01-01T00:00:00.000Z",
                evidence_hashes: "not-json",
                id: "forged-incident-id",
                last_detected_at: "2099-01-01T00:00:00.000Z",
                object_id: "doc-1",
                object_kind: "document",
                occurrence_count: 1,
                operation: "test",
                organization_id: "org-1",
                trust_domain: "https://api.example.test",
              },
            ],
            sql: `CREATE TABLE "SECURITY_INCIDENTS" (
              id TEXT PRIMARY KEY,
              trust_domain TEXT,
              code TEXT NOT NULL,
              operation TEXT NOT NULL,
              object_kind TEXT NOT NULL,
              object_id TEXT,
              organization_id TEXT,
              evidence_hashes TEXT NOT NULL,
              detected_at TEXT NOT NULL,
              last_detected_at TEXT NOT NULL,
              occurrence_count INTEGER NOT NULL DEFAULT 1
            )`,
          },
        ],
      },
      format: BACKUP_PAYLOAD_FORMAT,
      missingBlobStorageKeys: [],
      source: { databaseId: null, signingFingerprint: null, userAgent: null },
      summary: {
        blobBytes: 0,
        blobCount: 0,
        missingBlobCount: 0,
        rowCount: 1,
        tableCount: 1,
      },
      version: BACKUP_FORMAT_VERSION,
    };

    await expect(
      restoreBackupPayload({
        blobStore,
        execSql: target.execSql,
        payload: craftedBackup,
        securityIncidents: unexpectedSecurityIncidents,
      }),
    ).rejects.toThrow("Security incident backup table name is invalid");

    const tables = await target.execSql(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) = 'security_incidents'",
    );
    expect(tables).toEqual([]);
  } finally {
    target.close();
  }
});

test("security anchor validation rejects case-duplicate columns and drops uppercase live-anchor indexes", async () => {
  await expect(
    mergeSecurityAnchorBackupTables({
      current: [],
      restored: [
        {
          columns: [
            "object_kind",
            "organization_id",
            "object_id",
            "epoch",
            "manifest_hash",
            "updated_at",
            "EPOCH",
          ],
          name: "access_manifest_checkpoints",
          rows: [
            {
              EPOCH: 1,
              epoch: 1,
              manifest_hash: HASH_A,
              object_id: "doc-1",
              object_kind: "document",
              organization_id: "org-1",
              updated_at: "2026-11-28T00:00:00.000Z",
            },
          ],
          sql: 'CREATE TABLE "access_manifest_checkpoints" (object_kind TEXT)',
        },
      ],
    }),
  ).rejects.toThrow("Access manifest checkpoint backup columns are invalid");

  const mergedIndexes = mergeSecurityAnchorBackupIndexes({
    current: [
      {
        name: "idx_live_anchor",
        sql: 'CREATE INDEX "idx_live_anchor" ON "access_manifest_checkpoints" (updated_at)',
        tableName: "access_manifest_checkpoints",
      },
    ],
    currentTableNames: new Set(["access_manifest_checkpoints"]),
    restored: [
      {
        name: "idx_backup_upper_anchor",
        sql: 'CREATE INDEX "idx_backup_upper_anchor" ON "ACCESS_MANIFEST_CHECKPOINTS" (epoch)',
        tableName: "ACCESS_MANIFEST_CHECKPOINTS",
      },
      {
        name: "idx_notes",
        sql: 'CREATE INDEX "idx_notes" ON "notes" (id)',
        tableName: "notes",
      },
    ],
  });
  expect(mergedIndexes.map((index) => index.name)).toEqual([
    "idx_notes",
    "idx_live_anchor",
  ]);
});

test("createBackupPayload captures attachment blobs referenced by uppercase attachment table names", async () => {
  const source = await createTestExecSql("upper-attachment-backup");
  const blobStore = new MemoryBlobStore();
  try {
    const blobBytes = new TextEncoder().encode("payload") as BlobBytes;
    await blobStore.writeBytes("blob-upper-1", blobBytes);
    await source.execSql(`
      CREATE TABLE "DOCUMENT_PENDING_ATTACHMENTS" (
        storage_key TEXT PRIMARY KEY
      )
    `);
    await source.execSql(
      `INSERT INTO "DOCUMENT_PENDING_ATTACHMENTS" (storage_key) VALUES (?)`,
      ["blob-upper-1"],
    );
    await source.execSql(`
      CREATE TABLE "ACCESS_MANIFEST_CHECKPOINTS_CUSTOM" (
        id TEXT PRIMARY KEY,
        hash TEXT NOT NULL
      )
    `);
    await source.execSql(
      `INSERT INTO "ACCESS_MANIFEST_CHECKPOINTS_CUSTOM" (id, hash) VALUES ('1', ?)`,
      [HASH_B],
    );

    const payload = await createBackupPayload({
      blobStore,
      databaseId: null,
      execSql: source.execSql,
      signingFingerprint: null,
    });
    expect(payload.blobs.map((blob) => blob.storageKey)).toEqual([
      "blob-upper-1",
    ]);
    expect(payload.missingBlobStorageKeys).toEqual([]);
  } finally {
    source.close();
  }
});
