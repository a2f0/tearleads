import { describe, expect, spyOn, test } from "bun:test";
import { createCipheriv, createDecipheriv } from "node:crypto";
import {
  type BlobBytes,
  createBlobByteSource,
  readBlobByteSource,
} from "../blobs/blobContracts";
import { getRustBackupClient } from "../shared/rustClient";
import { BACKUP_GCM_TAG_BYTES } from "./backupConstants";
import type { BackupChunkCipher } from "./backupCrypto";
import {
  decodeBackupArchive,
  inspectBackupManifest,
} from "./backupStreamDecoder";
import {
  createMemoryBackupSink,
  encodeBackupToSink,
  prepareBackupEncryption,
} from "./backupStreamEncoder";
import type { BackupDatabaseData } from "./backupTypes";

const TEST_KDF_ITERATIONS = 1_000;

function sampleDatabase(): BackupDatabaseData {
  return {
    indexes: [
      {
        name: "idx_notes_title",
        sql: 'CREATE INDEX "idx_notes_title" ON "notes" ("title")',
        tableName: "notes",
      },
    ],
    tables: [
      {
        columns: ["id", "title"],
        name: "notes",
        rows: [
          { id: "note-1", title: "Hello backup cipher" },
          { id: "note-2", title: "Second row" },
        ],
        sql: 'CREATE TABLE "notes" ("id" text PRIMARY KEY, "title" text)',
      },
    ],
  };
}

function createSpyNodeBackupChunkCipher(): {
  readonly cipher: BackupChunkCipher;
  readonly openCalls: number[];
  readonly sealCalls: number[];
  readonly seenKeys: Uint8Array[];
} {
  const openCalls: number[] = [];
  const sealCalls: number[] = [];
  const seenKeys: Uint8Array[] = [];

  const cipher: BackupChunkCipher = {
    open(input) {
      openCalls.push(input.chunkIndex);
      seenKeys.push(input.key);
      const iv = getRustBackupClient().deriveBackupChunkIv({
        baseIv: input.baseIv,
        chunkIndex: input.chunkIndex,
      }).iv;
      const aad = getRustBackupClient().buildBackupChunkAad({
        chunkHeaderBytes: input.chunkHeaderBytes,
        fileHeaderBytes: input.fileHeaderBytes,
      }).aad;
      if (input.ciphertext.byteLength < BACKUP_GCM_TAG_BYTES) {
        throw new Error("Ciphertext too short");
      }
      const tagStart = input.ciphertext.byteLength - BACKUP_GCM_TAG_BYTES;
      const decipher = createDecipheriv("aes-256-gcm", input.key, iv);
      decipher.setAAD(aad);
      decipher.setAuthTag(input.ciphertext.subarray(tagStart));
      const plaintext = Buffer.concat([
        decipher.update(input.ciphertext.subarray(0, tagStart)),
        decipher.final(),
      ]);
      const out: BlobBytes = new Uint8Array(plaintext.byteLength);
      out.set(plaintext);
      return out;
    },
    seal(input) {
      sealCalls.push(input.chunkIndex);
      seenKeys.push(input.key);
      const iv = getRustBackupClient().deriveBackupChunkIv({
        baseIv: input.baseIv,
        chunkIndex: input.chunkIndex,
      }).iv;
      const aad = getRustBackupClient().buildBackupChunkAad({
        chunkHeaderBytes: input.chunkHeaderBytes,
        fileHeaderBytes: input.fileHeaderBytes,
      }).aad;
      const cipherStream = createCipheriv("aes-256-gcm", input.key, iv);
      cipherStream.setAAD(aad);
      const encrypted = Buffer.concat([
        cipherStream.update(input.plaintext),
        cipherStream.final(),
        cipherStream.getAuthTag(),
      ]);
      const out: BlobBytes = new Uint8Array(encrypted.byteLength);
      out.set(encrypted);
      return out;
    },
  };

  return { cipher, openCalls, sealCalls, seenKeys };
}

function isZeroed(bytes: Uint8Array): boolean {
  return bytes.length > 0 && bytes.every((byte) => byte === 0);
}

describe("BackupChunkCipher", () => {
  test("interoperates bidirectionally with WebCrypto and bypasses subtle encrypt/decrypt", async () => {
    const blobBytes = new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 1, 2, 3, 4]);
    const sourceMeta = {
      databaseId: "db-cipher",
      signingFingerprint: "a".repeat(64),
      userAgent: "cipher-test",
    };

    // 1. Encode with custom chunkCipher, asserting zero subtle.encrypt calls.
    const spy = createSpyNodeBackupChunkCipher();
    const encryptSpy = spyOn(crypto.subtle, "encrypt");
    const decryptSpy = spyOn(crypto.subtle, "decrypt");
    let customEncoded: BlobBytes;
    try {
      const memory = createMemoryBackupSink();
      await encodeBackupToSink({
        blobs: [
          {
            byteLength: blobBytes.byteLength,
            source: createBlobByteSource(blobBytes),
            storageKey: "blob-1",
          },
        ],
        chunkCipher: spy.cipher,
        createdAt: "2026-12-08T12:00:00.000Z",
        database: sampleDatabase(),
        kdfIterations: TEST_KDF_ITERATIONS,
        missingBlobStorageKeys: [],
        password: "cipher-interop-password",
        sink: memory.sink,
        source: sourceMeta,
      });
      customEncoded = memory.toBytes();
      expect(spy.sealCalls).toEqual([0, 1, 2, 3, 4]);
      expect(encryptSpy).not.toHaveBeenCalled();

      // Owned key was wiped when encodeBackupToSink finished.
      expect(spy.seenKeys.length).toBeGreaterThan(0);
      for (const seenKey of spy.seenKeys) {
        expect(isZeroed(seenKey)).toBe(true);
      }

      // 2. Inspect and decode with custom chunkCipher, asserting zero subtle.decrypt calls.
      const inspectSpy = createSpyNodeBackupChunkCipher();
      const inspected = await inspectBackupManifest({
        chunkCipher: inspectSpy.cipher,
        password: "cipher-interop-password",
        source: createBlobByteSource(customEncoded),
      });
      expect(inspected.manifest.summary.blobCount).toBe(1);
      expect(inspectSpy.openCalls).toEqual([0]);
      expect(decryptSpy).not.toHaveBeenCalled();
      expect(isZeroed(inspectSpy.seenKeys[0] ?? new Uint8Array())).toBe(true);

      const decodeSpy = createSpyNodeBackupChunkCipher();
      const decoded = await decodeBackupArchive({
        chunkCipher: decodeSpy.cipher,
        password: "cipher-interop-password",
        source: createBlobByteSource(customEncoded),
      });
      const restoredBlob = decoded.blobs[0];
      expect(restoredBlob).toBeDefined();
      const restoredBytes = await readBlobByteSource(
        restoredBlob?.openByteSource() ??
          createBlobByteSource(new Uint8Array()),
      );
      expect(Array.from(restoredBytes)).toEqual(Array.from(blobBytes));
      expect(decryptSpy).not.toHaveBeenCalled();

      // Key stays live until close(), then zeroes and refuses further lazy reads.
      const decodeKey = decodeSpy.seenKeys[0] ?? new Uint8Array();
      expect(isZeroed(decodeKey)).toBe(false);
      decoded.close();
      expect(isZeroed(decodeKey)).toBe(true);
      await expect(
        readBlobByteSource(
          restoredBlob?.openByteSource() ??
            createBlobByteSource(new Uint8Array()),
        ),
      ).rejects.toThrow("Backup encryption key has been wiped.");
    } finally {
      encryptSpy.mockRestore();
      decryptSpy.mockRestore();
    }

    // 3. Cross-interop: default WebCrypto decodes the chunkCipher-encoded archive.
    const webDecoded = await decodeBackupArchive({
      password: "cipher-interop-password",
      source: createBlobByteSource(customEncoded),
    });
    expect(webDecoded.database.tables[0]?.rows).toEqual(
      sampleDatabase().tables[0]?.rows,
    );
    const webBlob = webDecoded.blobs[0];
    expect(webBlob).toBeDefined();
    expect(
      Array.from(
        await readBlobByteSource(
          webBlob?.openByteSource() ?? createBlobByteSource(new Uint8Array()),
        ),
      ),
    ).toEqual(Array.from(blobBytes));

    // 4. Reverse cross-interop: chunkCipher decodes a default WebCrypto-encoded archive.
    const webMemory = createMemoryBackupSink();
    await encodeBackupToSink({
      blobs: [
        {
          byteLength: blobBytes.byteLength,
          source: createBlobByteSource(blobBytes),
          storageKey: "blob-web",
        },
      ],
      createdAt: "2026-12-08T12:00:00.000Z",
      database: sampleDatabase(),
      kdfIterations: TEST_KDF_ITERATIONS,
      missingBlobStorageKeys: [],
      password: "cipher-interop-password",
      sink: webMemory.sink,
      source: sourceMeta,
    });
    const reverseSpy = createSpyNodeBackupChunkCipher();
    const reverseDecoded = await decodeBackupArchive({
      chunkCipher: reverseSpy.cipher,
      password: "cipher-interop-password",
      source: createBlobByteSource(webMemory.toBytes()),
    });
    try {
      expect(reverseDecoded.database.tables[0]?.rows).toEqual(
        sampleDatabase().tables[0]?.rows,
      );
      const reverseBlob = reverseDecoded.blobs[0];
      expect(reverseBlob).toBeDefined();
      expect(
        Array.from(
          await readBlobByteSource(
            reverseBlob?.openByteSource() ??
              createBlobByteSource(new Uint8Array()),
          ),
        ),
      ).toEqual(Array.from(blobBytes));
    } finally {
      reverseDecoded.close();
    }
  });

  test("wipes raw key material on wrong password, sink failure, and explicit wipe", async () => {
    const memory = createMemoryBackupSink();
    await encodeBackupToSink({
      blobs: [],
      createdAt: "2026-12-08T12:00:00.000Z",
      database: sampleDatabase(),
      kdfIterations: TEST_KDF_ITERATIONS,
      missingBlobStorageKeys: [],
      password: "right-password",
      sink: memory.sink,
      source: {
        databaseId: "db-wipe",
        signingFingerprint: "b".repeat(64),
        userAgent: "wipe-test",
      },
    });
    const archive = memory.toBytes();

    // Wrong password translates to standard error and wipes the derived key.
    const wrongSpy = createSpyNodeBackupChunkCipher();
    await expect(
      decodeBackupArchive({
        chunkCipher: wrongSpy.cipher,
        password: "wrong-password",
        source: createBlobByteSource(archive),
      }),
    ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");
    expect(wrongSpy.seenKeys.length).toBe(1);
    expect(isZeroed(wrongSpy.seenKeys[0] ?? new Uint8Array())).toBe(true);

    // Failed sink write wipes the owned key in encodeBackupToSink.
    const failSpy = createSpyNodeBackupChunkCipher();
    await expect(
      encodeBackupToSink({
        blobs: [],
        chunkCipher: failSpy.cipher,
        createdAt: "2026-12-08T12:00:00.000Z",
        database: sampleDatabase(),
        kdfIterations: TEST_KDF_ITERATIONS,
        missingBlobStorageKeys: [],
        password: "sink-error-password",
        sink: {
          write() {
            if (failSpy.sealCalls.length > 0) {
              throw new Error("disk full");
            }
          },
        },
        source: {
          databaseId: "db-wipe",
          signingFingerprint: "b".repeat(64),
          userAgent: "wipe-test",
        },
      }),
    ).rejects.toThrow("disk full");
    expect(failSpy.seenKeys.length).toBe(1);
    expect(isZeroed(failSpy.seenKeys[0] ?? new Uint8Array())).toBe(true);

    // Caller-prepared encryption refuses sealing after explicit wipe().
    const preparedSpy = createSpyNodeBackupChunkCipher();
    const prepared = await prepareBackupEncryption({
      chunkCipher: preparedSpy.cipher,
      kdfIterations: TEST_KDF_ITERATIONS,
      password: "prepared-password",
    });
    prepared.key?.wipe();
    const preparedMemory = createMemoryBackupSink();
    await expect(
      encodeBackupToSink({
        blobs: [],
        createdAt: "2026-12-08T12:00:00.000Z",
        database: sampleDatabase(),
        missingBlobStorageKeys: [],
        preparedEncryption: prepared,
        sink: preparedMemory.sink,
        source: {
          databaseId: "db-wipe",
          signingFingerprint: "b".repeat(64),
          userAgent: "wipe-test",
        },
      }),
    ).rejects.toThrow("Backup encryption key has been wiped.");
    expect(preparedSpy.sealCalls).toEqual([]);

    // Passing both preparedEncryption and chunkCipher is rejected explicitly.
    await expect(
      encodeBackupToSink({
        blobs: [],
        chunkCipher: preparedSpy.cipher,
        createdAt: "2026-12-08T12:00:00.000Z",
        database: sampleDatabase(),
        missingBlobStorageKeys: [],
        preparedEncryption: prepared,
        sink: preparedMemory.sink,
        source: {
          databaseId: "db-wipe",
          signingFingerprint: "b".repeat(64),
          userAgent: "wipe-test",
        },
      }),
    ).rejects.toThrow("Cannot specify both preparedEncryption and chunkCipher");

    // Non-auth host/runtime errors propagate intact (not masked as wrong password)
    // while still wiping the derived raw key.
    let seenUnavailableKey: Uint8Array | null = null;
    const unavailableError = Object.assign(
      new Error("native library unavailable"),
      { kind: "unavailable" },
    );
    await expect(
      decodeBackupArchive({
        chunkCipher: {
          open(input) {
            seenUnavailableKey = input.key;
            throw unavailableError;
          },
          seal() {
            throw unavailableError;
          },
        },
        password: "right-password",
        source: createBlobByteSource(archive),
      }),
    ).rejects.toThrow("native library unavailable");
    expect(seenUnavailableKey).not.toBeNull();
    expect(isZeroed(seenUnavailableKey ?? new Uint8Array())).toBe(true);
  });
});
