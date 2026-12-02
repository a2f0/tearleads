import { describe, expect, test } from "bun:test";
import {
  createBlobByteSource,
  readBlobByteSource,
} from "../blobs/blobContracts";
import {
  compressBackupBytes,
  decompressBackupBytes,
} from "./backupCompression";
import {
  BACKUP_BLOB_CHUNK_SIZE_BYTES,
  BACKUP_CHUNK_HEADER_SIZE,
  BACKUP_FORMAT_VERSION,
  BACKUP_HEADER_SIZE,
  BACKUP_KDF_MAX_ITERATIONS,
  BACKUP_KDF_MIN_ITERATIONS,
  BACKUP_MANIFEST_FORMAT,
} from "./backupConstants";
import {
  backupFileRequiresPassword,
  readBackupFileHeader,
} from "./backupFileHeader";
import {
  decodeBackupArchive,
  inspectBackupManifest,
} from "./backupStreamDecoder";
import {
  createBackupFileName,
  createMemoryBackupSink,
  encodeBackupToSink,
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
        columns: ["id", "title", "body"],
        name: "notes",
        rows: [
          { body: "Hello ".repeat(200), id: "n1", title: "First note" },
          { body: null, id: "n2", title: "Empty note" },
        ],
        sql: 'CREATE TABLE "notes" ("id" TEXT PRIMARY KEY, "title" TEXT, "body" TEXT)',
      },
    ],
  };
}

describe(".tbu binary backup format", () => {
  test("round-trips an encrypted backup with header inspection, manifest check, and streamed blobs", async () => {
    const blobData = new Uint8Array([1, 2, 3, 4, 250, 251, 252, 253]);
    const memory = createMemoryBackupSink();
    const { manifest, summary } = await encodeBackupToSink({
      blobs: [
        {
          byteLength: blobData.byteLength,
          source: createBlobByteSource(blobData),
          storageKey: "attachments/sample.bin",
        },
      ],
      createdAt: "2026-12-02T12:00:00.000Z",
      database: sampleDatabase(),
      kdfIterations: TEST_KDF_ITERATIONS,
      missingBlobStorageKeys: ["attachments/missing.bin"],
      password: "correct horse battery staple",
      sink: memory.sink,
      source: {
        databaseId: "db-1",
        signingFingerprint: "abcdef1234567890",
        userAgent: "test-agent",
      },
    });

    const bytes = memory.toBytes();
    const source = createBlobByteSource(bytes);

    expect(createBackupFileName(manifest)).toBe(
      "tearleads-local-backup-abcdef123456-2026-12-02-120000000.tbu",
    );
    expect(await backupFileRequiresPassword(source)).toBe(true);

    const header = await readBackupFileHeader(source);
    expect(header.version).toBe(BACKUP_FORMAT_VERSION);
    expect(header.encrypted).toBe(true);
    expect(header.kdfIterations).toBe(TEST_KDF_ITERATIONS);

    const inspected = await inspectBackupManifest({
      password: "correct horse battery staple",
      source,
    });
    expect(inspected.manifest.format).toBe(BACKUP_MANIFEST_FORMAT);
    expect(inspected.manifest.summary).toEqual(summary);
    expect(inspected.manifest.missingBlobStorageKeys).toEqual([
      "attachments/missing.bin",
    ]);

    const decodeProgress: Array<{
      current: number;
      phase: string;
      total: number;
    }> = [];
    const decoded = await decodeBackupArchive({
      onProgress: (progress) => decodeProgress.push(progress),
      password: "correct horse battery staple",
      source,
    });
    expect(decodeProgress.length).toBeGreaterThan(0);
    expect(decodeProgress.every((p) => p.phase === "decrypting")).toBe(true);
    expect(decodeProgress.at(-1)?.current).toBe(100);
    expect(decoded.database).toEqual(sampleDatabase());
    expect(decoded.blobs).toHaveLength(1);
    const decodedBlob = decoded.blobs[0];
    if (!decodedBlob) throw new Error("Expected decoded blob");
    expect(decodedBlob.storageKey).toBe("attachments/sample.bin");
    expect(decodedBlob.byteLength).toBe(blobData.byteLength);
    expect(await readBlobByteSource(decodedBlob.openByteSource())).toEqual(
      blobData,
    );
  });

  test("round-trips an unencrypted backup when password is omitted", async () => {
    const memory = createMemoryBackupSink();
    await encodeBackupToSink({
      blobs: [],
      createdAt: "2026-12-02T12:00:00.000Z",
      database: sampleDatabase(),
      missingBlobStorageKeys: [],
      sink: memory.sink,
      source: { databaseId: null, signingFingerprint: null, userAgent: null },
    });

    const source = createBlobByteSource(memory.toBytes());
    expect(await backupFileRequiresPassword(source)).toBe(false);

    const decoded = await decodeBackupArchive({ source });
    expect(decoded.header.encrypted).toBe(false);
    expect(decoded.database).toEqual(sampleDatabase());
  });

  test("splits multi-part blobs past 5 MiB and serves range reads across part boundaries", async () => {
    const totalSize = BACKUP_BLOB_CHUNK_SIZE_BYTES + 123_456;
    const largeBlob = new Uint8Array(totalSize);
    for (let index = 0; index < totalSize; index += 1) {
      largeBlob[index] = (index * 31) & 0xff;
    }

    const memory = createMemoryBackupSink();
    await encodeBackupToSink({
      blobs: [
        {
          byteLength: largeBlob.byteLength,
          source: createBlobByteSource(largeBlob),
          storageKey: "attachments/large.bin",
        },
      ],
      database: { indexes: [], tables: [] },
      kdfIterations: TEST_KDF_ITERATIONS,
      missingBlobStorageKeys: [],
      password: "multipart-password",
      sink: memory.sink,
      source: { databaseId: "db-1", signingFingerprint: null, userAgent: null },
    });

    const decoded = await decodeBackupArchive({
      password: "multipart-password",
      source: createBlobByteSource(memory.toBytes()),
    });
    expect(decoded.blobs).toHaveLength(1);
    const largeDecoded = decoded.blobs[0];
    if (!largeDecoded) throw new Error("Expected decoded large blob");
    const blobSource = largeDecoded.openByteSource();
    expect(blobSource.byteLength).toBe(totalSize);

    // Cross the 5 MiB boundary in one range read.
    const crossOffset = BACKUP_BLOB_CHUNK_SIZE_BYTES - 128;
    const crossSlice = await blobSource.read(crossOffset, 256);
    expect(crossSlice).toEqual(
      largeBlob.subarray(crossOffset, crossOffset + 256),
    );

    // Read full blob back and confirm byte-for-byte equality.
    const restored = await readBlobByteSource(blobSource);
    expect(restored).toEqual(largeBlob);
  });

  test("rejects wrong password, legacy JSON backups, unsupported versions, header tampering, truncation, and trailing bytes", async () => {
    const legacyJson = new TextEncoder().encode(
      JSON.stringify({
        format: "tearleads.local-backup.payload",
        version: 18,
      }),
    );
    await expect(
      backupFileRequiresPassword(createBlobByteSource(legacyJson)),
    ).rejects.toThrow("Backup file format is not supported.");

    const memory = createMemoryBackupSink();
    await encodeBackupToSink({
      blobs: [],
      database: sampleDatabase(),
      kdfIterations: TEST_KDF_ITERATIONS,
      missingBlobStorageKeys: [],
      password: "secret-password",
      sink: memory.sink,
      source: { databaseId: "db-1", signingFingerprint: null, userAgent: null },
    });
    const validBytes = memory.toBytes();

    // Wrong password
    await expect(
      decodeBackupArchive({
        password: "wrong-password",
        source: createBlobByteSource(validBytes),
      }),
    ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");

    // Unsupported version (v18 and v20)
    for (const badVersion of [18, BACKUP_FORMAT_VERSION + 1]) {
      const bad = new Uint8Array(validBytes);
      new DataView(bad.buffer).setUint16(12, badVersion, false);
      await expect(
        backupFileRequiresPassword(createBlobByteSource(bad)),
      ).rejects.toThrow("Backup file version is not supported.");
    }

    // Chunk-header AAD tampering: flipping the compression flag (0x01 -> 0x00)
    // on encrypted chunk 0 leaves salt, base IV, derived key, chunk index, and
    // payload length unchanged so only AES-GCM AAD catches the tamper.
    const tamperedChunkFlags = new Uint8Array(validBytes);
    tamperedChunkFlags[BACKUP_HEADER_SIZE + 5] =
      (tamperedChunkFlags[BACKUP_HEADER_SIZE + 5] ?? 0) ^ 0x01;
    await expect(
      decodeBackupArchive({
        password: "secret-password",
        source: createBlobByteSource(tamperedChunkFlags),
      }),
    ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");

    // Missing or empty restore password for an encrypted archive
    await expect(
      decodeBackupArchive({
        source: createBlobByteSource(validBytes),
      }),
    ).rejects.toThrow("Enter the restore password.");
    await expect(
      decodeBackupArchive({
        password: "",
        source: createBlobByteSource(validBytes),
      }),
    ).rejects.toThrow("Enter the restore password.");

    // Empty export password is refused
    await expect(
      encodeBackupToSink({
        blobs: [],
        database: sampleDatabase(),
        kdfIterations: TEST_KDF_ITERATIONS,
        missingBlobStorageKeys: [],
        password: "",
        sink: createMemoryBackupSink().sink,
        source: {
          databaseId: "db-1",
          signingFingerprint: null,
          userAgent: null,
        },
      }),
    ).rejects.toThrow("Enter a backup password.");

    // Unknown file header flags, nonzero reserved header bytes, and out-of-range KDF iterations
    const unknownFlags = new Uint8Array(validBytes);
    new DataView(unknownFlags.buffer).setUint16(14, 0x0003, false);
    await expect(
      readBackupFileHeader(createBlobByteSource(unknownFlags)),
    ).rejects.toThrow("Backup file flags are not supported.");

    const nonzeroReserved = new Uint8Array(validBytes);
    nonzeroReserved[48] = 1;
    await expect(
      readBackupFileHeader(createBlobByteSource(nonzeroReserved)),
    ).rejects.toThrow("Backup file header reserved bytes are invalid.");

    for (const badIterations of [
      BACKUP_KDF_MIN_ITERATIONS - 1,
      BACKUP_KDF_MAX_ITERATIONS + 1,
    ]) {
      const badKdf = new Uint8Array(validBytes);
      new DataView(badKdf.buffer).setUint32(16, badIterations, false);
      await expect(
        readBackupFileHeader(createBlobByteSource(badKdf)),
      ).rejects.toThrow("Backup KDF iterations count is out of safe bounds.");
    }

    // Truncated before END chunk
    const firstChunkLen = new DataView(
      validBytes.buffer,
      validBytes.byteOffset,
      validBytes.byteLength,
    ).getUint32(BACKUP_HEADER_SIZE, false);
    const truncatedAfterManifest = validBytes.subarray(
      0,
      BACKUP_HEADER_SIZE + BACKUP_CHUNK_HEADER_SIZE + firstChunkLen,
    );
    await expect(
      decodeBackupArchive({
        password: "secret-password",
        source: createBlobByteSource(truncatedAfterManifest),
      }),
    ).rejects.toThrow("Backup file is truncated");

    // Trailing garbage appended after END chunk
    const withTrailing = new Uint8Array(validBytes.byteLength + 4);
    withTrailing.set(validBytes, 0);
    await expect(
      decodeBackupArchive({
        password: "secret-password",
        source: createBlobByteSource(withTrailing),
      }),
    ).rejects.toThrow("Backup file contains unexpected trailing bytes.");
  });

  test("blocks encrypted chunk reordering, BLOB_PART/END tampering, and trailing encrypted chunks", async () => {
    const blobA = new Uint8Array([10, 20, 30, 40]);
    const blobB = new Uint8Array([50, 60, 70, 80]);
    const memory = createMemoryBackupSink();
    await encodeBackupToSink({
      blobs: [
        {
          byteLength: blobA.byteLength,
          source: createBlobByteSource(blobA),
          storageKey: "a.bin",
        },
        {
          byteLength: blobB.byteLength,
          source: createBlobByteSource(blobB),
          storageKey: "b.bin",
        },
      ],
      database: sampleDatabase(),
      kdfIterations: TEST_KDF_ITERATIONS,
      missingBlobStorageKeys: [],
      password: "reorder-password",
      sink: memory.sink,
      source: { databaseId: "db-1", signingFingerprint: null, userAgent: null },
    });
    const archive = memory.toBytes();

    // Locate every chunk span [start, end) after the 56-byte file header.
    const spans: Array<{ start: number; end: number }> = [];
    let cursor = BACKUP_HEADER_SIZE;
    const view = new DataView(
      archive.buffer,
      archive.byteOffset,
      archive.byteLength,
    );
    while (cursor < archive.byteLength) {
      const len = view.getUint32(cursor, false);
      const end = cursor + BACKUP_CHUNK_HEADER_SIZE + len;
      spans.push({ end, start: cursor });
      cursor = end;
    }
    // Chunks: 0=MANIFEST, 1=SCHEMA, 2=TABLE_ROWS, 3=BLOB_PART(a), 4=BLOB_PART(b), 5=END
    expect(spans).toHaveLength(6);

    // Swap the two encrypted BLOB_PART chunks and rewrite their plaintext chunkIndex
    // fields so the sequence check passes — per-chunk IV and AAD must reject it.
    const reordered = new Uint8Array(archive.byteLength);
    const span3 = spans[3];
    const span4 = spans[4];
    const span5 = spans[5];
    if (!span3 || !span4 || !span5) throw new Error("Missing chunk spans");
    reordered.set(archive.subarray(0, span3.start), 0);
    const chunk4Copy = new Uint8Array(archive.subarray(span4.start, span4.end));
    new DataView(chunk4Copy.buffer).setUint32(8, 3, false);
    const chunk3Copy = new Uint8Array(archive.subarray(span3.start, span3.end));
    new DataView(chunk3Copy.buffer).setUint32(8, 4, false);
    reordered.set(chunk4Copy, span3.start);
    reordered.set(chunk3Copy, span3.start + chunk4Copy.byteLength);
    reordered.set(
      archive.subarray(span5.start, span5.end),
      span3.start + chunk4Copy.byteLength + chunk3Copy.byteLength,
    );
    await expect(
      decodeBackupArchive({
        password: "reorder-password",
        source: createBlobByteSource(reordered),
      }),
    ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");

    // Tamper with a ciphertext byte inside an encrypted BLOB_PART chunk
    const tamperedBlob = new Uint8Array(archive);
    tamperedBlob[span3.start + BACKUP_CHUNK_HEADER_SIZE] =
      (tamperedBlob[span3.start + BACKUP_CHUNK_HEADER_SIZE] ?? 0) ^ 0xff;
    await expect(
      decodeBackupArchive({
        password: "reorder-password",
        source: createBlobByteSource(tamperedBlob),
      }),
    ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");

    // Tamper with a ciphertext byte inside the encrypted END chunk
    const tamperedEnd = new Uint8Array(archive);
    tamperedEnd[span5.start + BACKUP_CHUNK_HEADER_SIZE] =
      (tamperedEnd[span5.start + BACKUP_CHUNK_HEADER_SIZE] ?? 0) ^ 0xff;
    await expect(
      decodeBackupArchive({
        password: "reorder-password",
        source: createBlobByteSource(tamperedEnd),
      }),
    ).rejects.toThrow("Backup password is incorrect or the file is corrupt.");

    // Append an extra chunk after END
    const extraChunk = new Uint8Array(archive.subarray(span3.start, span3.end));
    new DataView(extraChunk.buffer).setUint32(8, 6, false);
    const withExtraChunk = new Uint8Array(
      archive.byteLength + extraChunk.byteLength,
    );
    withExtraChunk.set(archive, 0);
    withExtraChunk.set(extraChunk, archive.byteLength);
    await expect(
      decodeBackupArchive({
        password: "reorder-password",
        source: createBlobByteSource(withExtraChunk),
      }),
    ).rejects.toThrow("Backup file contains unexpected trailing bytes.");
  });

  test("blocks decompression bombs exceeding maxOutputBytes", async () => {
    const repetitive = new Uint8Array(256 * 1024);
    const compressed = await compressBackupBytes(repetitive);
    expect(compressed.byteLength).toBeLessThan(2048);

    await expect(decompressBackupBytes(compressed, 4096)).rejects.toThrow(
      "Decompressed backup chunk exceeds",
    );
  });
});
