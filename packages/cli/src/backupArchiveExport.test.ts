import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKUP_HEADER_SIZE,
  createMemoryBlobStore,
  exportLocalBackupBytes,
  inspectBackupManifest,
  restoreLocalBackupBytes,
  restoreLocalBackupFromSource,
} from "@tearleads/client-sdk";
import {
  createExecSql,
  ensureLocalSchemaMigrated,
} from "@tearleads/client-sdk/sqlite";
import {
  NATIVE_BACKUP_CHUNK_CIPHER,
  runBackupExport,
} from "./backupArchiveExport";
import { openBackupFileSource } from "./backupFileIo";
import { testContext } from "./cli.testUtils";
import { openLocalDatabase } from "./localDatabase";
import { disabledTracer } from "./trace";

const createdDirs: string[] = [];
const openedDbs: Array<{ close(): void }> = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tearleads-cli-native-backup-"));
  createdDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const db of openedDbs.splice(0)) {
    db.close();
  }
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { force: true, recursive: true });
  }
});

async function createMigratedMemoryDb() {
  const db = await openLocalDatabase();
  openedDbs.push(db);
  const execSql = createExecSql(db.client);
  await ensureLocalSchemaMigrated(execSql);
  return { client: db.client, execSql };
}

const noopSecurityIncidents = {
  record: async () => "recorded" as const,
};

test("CLI native backup cipher interoperates bidirectionally with WebCrypto and bypasses subtle encrypt/decrypt", async () => {
  const dir = tempDir();
  const archivePath = join(dir, "native-export.tbu");
  const signingFingerprint = "c".repeat(64);
  const password = "native-cli-backup-password";
  const blobBytes = new Uint8Array([0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd]);

  const sourceDb = await createMigratedMemoryDb();
  const sourceBlobs = createMemoryBlobStore();
  await sourceBlobs.writeBytes("blob-native-1", blobBytes);
  await sourceDb.execSql(
    `CREATE TABLE "document_attachment_blob_projection" (
      "local_id" text NOT NULL,
      "slot_id" text NOT NULL,
      "storage_key" text NOT NULL,
      "mime_type" text,
      "byte_length" integer NOT NULL,
      "content_sha256" text NOT NULL,
      "updated_at" text NOT NULL,
      PRIMARY KEY ("local_id", "slot_id")
    )`,
  );
  await sourceDb.execSql(
    `INSERT INTO document_attachment_blob_projection
      (local_id, slot_id, storage_key, mime_type, byte_length, content_sha256, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      "doc-1",
      "slot-1",
      "blob-native-1",
      "application/octet-stream",
      blobBytes.byteLength,
      "d".repeat(64),
      "2026-12-08T12:00:00.000Z",
    ],
  );

  const cli = testContext({ apiBaseUrl: "http://127.0.0.1:1" });
  const encryptSpy = spyOn(crypto.subtle, "encrypt");
  const decryptSpy = spyOn(crypto.subtle, "decrypt");
  try {
    // 1. Export via CLI runBackupExport (uses NATIVE_BACKUP_CHUNK_CIPHER).
    const exported = await runBackupExport({
      command: {
        context: cli.context,
        ephemeral: true,
        keyFromStdin: false,
        organizationId: undefined,
        target: "production",
        tracer: disabledTracer,
      },
      createdAt: "2026-12-08T12:00:00.000Z",
      force: true,
      includeBlobs: true,
      outputPath: archivePath,
      password,
      runtime: {
        blobStore: sourceBlobs,
        databaseId: "db-native",
        execSql: sourceDb.execSql,
        signingFingerprint,
      },
    });
    expect(exported.summary.blobCount).toBe(1);
    expect(encryptSpy).not.toHaveBeenCalled();

    // 2. Inspect and restore via NATIVE_BACKUP_CHUNK_CIPHER with zero subtle.decrypt calls.
    const opened = await openBackupFileSource(archivePath);
    try {
      const inspected = await inspectBackupManifest({
        chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
        password,
        source: opened.source,
      });
      expect(inspected.manifest.source.signingFingerprint).toBe(
        signingFingerprint,
      );
      expect(decryptSpy).not.toHaveBeenCalled();

      // Wrong password fails cleanly through native open.
      await expect(
        inspectBackupManifest({
          chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
          password: "wrong-password",
          source: opened.source,
        }),
      ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");

      const nativeTargetDb = await createMigratedMemoryDb();
      const nativeTargetBlobs = createMemoryBlobStore();
      await restoreLocalBackupFromSource({
        blobStore: nativeTargetBlobs,
        chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
        execSql: nativeTargetDb.execSql,
        password,
        securityIncidents: noopSecurityIncidents,
        source: opened.source,
      });
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(
        Array.from(
          (await nativeTargetBlobs.readBytes("blob-native-1")) ??
            new Uint8Array(),
        ),
      ).toEqual(Array.from(blobBytes));
    } finally {
      await opened.close();
    }
  } finally {
    encryptSpy.mockRestore();
    decryptSpy.mockRestore();
  }

  // 3. Cross-interop: default WebCrypto restores the native-exported `.tbu` file.
  const nativeBytes = new Uint8Array(readFileSync(archivePath));
  const webTargetDb = await createMigratedMemoryDb();
  const webTargetBlobs = createMemoryBlobStore();
  await restoreLocalBackupBytes({
    blobStore: webTargetBlobs,
    bytes: nativeBytes,
    execSql: webTargetDb.execSql,
    password,
    securityIncidents: noopSecurityIncidents,
  });
  expect(
    Array.from(
      (await webTargetBlobs.readBytes("blob-native-1")) ?? new Uint8Array(),
    ),
  ).toEqual(Array.from(blobBytes));

  // 4. Reverse cross-interop: native cipher restores a default WebCrypto-exported `.tbu`.
  const webExport = await exportLocalBackupBytes({
    blobStore: sourceBlobs,
    createdAt: "2026-12-08T12:00:00.000Z",
    databaseId: "db-web",
    execSql: sourceDb.execSql,
    includeBlobs: true,
    password,
    signingFingerprint,
  });
  const reverseTargetDb = await createMigratedMemoryDb();
  const reverseTargetBlobs = createMemoryBlobStore();
  await restoreLocalBackupBytes({
    blobStore: reverseTargetBlobs,
    bytes: webExport.bytes,
    chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
    execSql: reverseTargetDb.execSql,
    password,
    securityIncidents: noopSecurityIncidents,
  });
  expect(
    Array.from(
      (await reverseTargetBlobs.readBytes("blob-native-1")) ?? new Uint8Array(),
    ),
  ).toEqual(Array.from(blobBytes));

  // 5. Native cipher rejects tampered chunk header flags (AAD) and ciphertext.
  const tamperedHeader = new Uint8Array(nativeBytes);
  // Flip the compressed flag byte inside chunk 0's 12-byte header (offset +5).
  tamperedHeader[BACKUP_HEADER_SIZE + 5] =
    (tamperedHeader[BACKUP_HEADER_SIZE + 5] ?? 0) ^ 0x01;
  await expect(
    restoreLocalBackupBytes({
      blobStore: createMemoryBlobStore(),
      bytes: tamperedHeader,
      chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
      execSql: (await createMigratedMemoryDb()).execSql,
      password,
      securityIncidents: noopSecurityIncidents,
    }),
  ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");

  const tamperedCiphertext = new Uint8Array(nativeBytes);
  // Flip the first ciphertext byte of chunk 0 (right after the 12-byte chunk header).
  tamperedCiphertext[BACKUP_HEADER_SIZE + 12] =
    (tamperedCiphertext[BACKUP_HEADER_SIZE + 12] ?? 0) ^ 0xff;
  await expect(
    restoreLocalBackupBytes({
      blobStore: createMemoryBlobStore(),
      bytes: tamperedCiphertext,
      chunkCipher: NATIVE_BACKUP_CHUNK_CIPHER,
      execSql: (await createMigratedMemoryDb()).execSql,
      password,
      securityIncidents: noopSecurityIncidents,
    }),
  ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");
});
