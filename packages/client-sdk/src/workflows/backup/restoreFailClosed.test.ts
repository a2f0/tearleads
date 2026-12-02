import { describe, expect, test } from "bun:test";
import { createNativeTestExecSql } from "@tearleads/test-utils";
import { unexpectedSecurityIncidents } from "../../../test/helpers/workflows/unexpectedSecurityIncidents";
import {
  BACKUP_CHUNK_HEADER_SIZE,
  BACKUP_HEADER_SIZE,
} from "../../data/backup/backupConstants";
import type { BackupProgressPhase } from "../../data/backup/backupTypes";
import type {
  BlobByteSource,
  BlobBytes,
  BlobStore,
} from "../../data/blobs/blobContracts";
import { createMemoryBlobStore } from "../../data/blobs/memoryBlobStore";
import type { ExecSql } from "../../data/sqlite/sqlSchema";
import { exportLocalBackupBytes } from "./exportBackup";
import { restoreLocalBackupBytes } from "./restoreBackup";

const TEST_KDF_ITERATIONS = 1_000;

async function createSampleBackup(input: {
  readonly includeBlobs?: boolean | undefined;
  readonly password?: string | undefined;
}) {
  const source = createNativeTestExecSql();
  const blobStore = createMemoryBlobStore();
  try {
    await source.execSql(
      "CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT NOT NULL)",
    );
    await source.execSql("INSERT INTO notes VALUES ('n1', 'hello')");
    await source.execSql(
      "CREATE TABLE document_attachment_blob_projection (local_id TEXT NOT NULL, slot_id TEXT NOT NULL, storage_key TEXT NOT NULL, PRIMARY KEY (local_id, slot_id))",
    );
    await source.execSql(
      "INSERT INTO document_attachment_blob_projection VALUES ('n1', 'slot-1', 'blob/key-1')",
    );
    await blobStore.writeBytes(
      "blob/key-1",
      new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
    );
    return await exportLocalBackupBytes({
      blobStore,
      databaseId: "db-1",
      execSql: source.execSql,
      includeBlobs: input.includeBlobs,
      kdfIterations: TEST_KDF_ITERATIONS,
      password: input.password,
      signingFingerprint: "a".repeat(64),
    });
  } finally {
    source.close();
  }
}

function createSpyTarget() {
  let sqlCalls = 0;
  let blobWrites = 0;
  const execSql: ExecSql = async () => {
    sqlCalls += 1;
    return [];
  };
  const blobStore: BlobStore = {
    deleteBytes: async () => {
      blobWrites += 1;
    },
    openByteSource: async () => null,
    readBytes: async () => null,
    writeByteSource: async (_key: string, _source: BlobByteSource) => {
      blobWrites += 1;
    },
    writeBytes: async (_key: string, _bytes: BlobBytes) => {
      blobWrites += 1;
    },
  };
  return {
    blobStore,
    execSql,
    getBlobWrites: () => blobWrites,
    getSqlCalls: () => sqlCalls,
  };
}

function findChunkSpans(
  bytes: Uint8Array,
): Array<{ end: number; start: number }> {
  const spans: Array<{ end: number; start: number }> = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let cursor = BACKUP_HEADER_SIZE;
  while (cursor < bytes.byteLength) {
    const length = view.getUint32(cursor, false);
    const end = cursor + BACKUP_CHUNK_HEADER_SIZE + length;
    spans.push({ end, start: cursor });
    cursor = end;
  }
  return spans;
}

describe("restoreLocalBackupBytes fail-closed guarantees", () => {
  test("wrong password, tampered END chunk, and truncated stream perform zero SQL or blob writes", async () => {
    const exported = await createSampleBackup({ password: "secret-password" });
    const spans = findChunkSpans(exported.bytes);
    const endSpan = spans.at(-1);
    if (!endSpan) throw new Error("Expected END chunk");

    // 1. Wrong password
    const wrongTarget = createSpyTarget();
    await expect(
      restoreLocalBackupBytes({
        blobStore: wrongTarget.blobStore,
        bytes: exported.bytes,
        execSql: wrongTarget.execSql,
        password: "wrong-password",
        securityIncidents: unexpectedSecurityIncidents,
      }),
    ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");
    expect(wrongTarget.getSqlCalls()).toBe(0);
    expect(wrongTarget.getBlobWrites()).toBe(0);

    // 2. Tampered END chunk (last chunk in stream — every preceding chunk is valid)
    const tamperedEnd = new Uint8Array(exported.bytes);
    tamperedEnd[endSpan.start + BACKUP_CHUNK_HEADER_SIZE] =
      (tamperedEnd[endSpan.start + BACKUP_CHUNK_HEADER_SIZE] ?? 0) ^ 0xff;
    const tamperedTarget = createSpyTarget();
    await expect(
      restoreLocalBackupBytes({
        blobStore: tamperedTarget.blobStore,
        bytes: tamperedEnd,
        execSql: tamperedTarget.execSql,
        password: "secret-password",
        securityIncidents: unexpectedSecurityIncidents,
      }),
    ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");
    expect(tamperedTarget.getSqlCalls()).toBe(0);
    expect(tamperedTarget.getBlobWrites()).toBe(0);

    // 3. Truncated right before END chunk
    const truncated = exported.bytes.subarray(0, endSpan.start);
    const truncatedTarget = createSpyTarget();
    await expect(
      restoreLocalBackupBytes({
        blobStore: truncatedTarget.blobStore,
        bytes: truncated,
        execSql: truncatedTarget.execSql,
        password: "secret-password",
        securityIncidents: unexpectedSecurityIncidents,
      }),
    ).rejects.toThrow("Backup file is truncated");
    expect(truncatedTarget.getSqlCalls()).toBe(0);
    expect(truncatedTarget.getBlobWrites()).toBe(0);
  });

  test("includeBlobs: false omits blob bytes and records referenced keys as missing", async () => {
    const exported = await createSampleBackup({ includeBlobs: false });
    expect(exported.summary.blobCount).toBe(0);
    expect(exported.summary.blobBytes).toBe(0);
    expect(exported.summary.missingBlobCount).toBe(1);
    expect(exported.manifest.missingBlobStorageKeys).toEqual(["blob/key-1"]);
  });

  test("unencrypted archive restores even if a password is supplied and never emits decrypting phase", async () => {
    const exported = await createSampleBackup({});
    const target = createNativeTestExecSql();
    const targetBlobs = createMemoryBlobStore();
    const phases: BackupProgressPhase[] = [];
    try {
      await restoreLocalBackupBytes({
        blobStore: targetBlobs,
        bytes: exported.bytes,
        execSql: target.execSql,
        onProgress: ({ phase }) => phases.push(phase),
        password: "ignored-password",
        securityIncidents: unexpectedSecurityIncidents,
      });
      expect(phases).not.toContain("decrypting");
      expect(await target.execSql("SELECT id, body FROM notes")).toEqual([
        { body: "hello", id: "n1" },
      ]);
      expect(await targetBlobs.readBytes("blob/key-1")).toEqual(
        new Uint8Array([0xca, 0xfe, 0xba, 0xbe]),
      );
    } finally {
      target.close();
    }
  });
});
