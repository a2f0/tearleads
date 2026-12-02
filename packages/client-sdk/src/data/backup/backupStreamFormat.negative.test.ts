import { describe, expect, test } from "bun:test";
import { type BlobBytes, createBlobByteSource } from "../blobs/blobContracts";
import {
  BACKUP_FORMAT_VERSION,
  BACKUP_HEADER_SIZE,
  BACKUP_MANIFEST_FORMAT,
  BackupChunkType,
  type BackupChunkTypeValue,
} from "./backupConstants";
import {
  encodeBackupChunkHeader,
  encodeBackupFileHeader,
  readBackupFileHeader,
} from "./backupFileHeader";
import { decodeBackupArchive } from "./backupStreamDecoder";
import type { BackupBlobPartHeader, BackupManifest } from "./backupTypes";

const TEXT_ENCODER = new TextEncoder();

interface RawChunkSpec {
  readonly chunkIndex?: number | undefined;
  readonly chunkType: BackupChunkTypeValue;
  readonly payload: Uint8Array;
}

function concatBytes(parts: ReadonlyArray<Uint8Array>): BlobBytes {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out: BlobBytes = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function jsonBytes(value: unknown): Uint8Array {
  return TEXT_ENCODER.encode(JSON.stringify(value));
}

function blobPartPayload(
  header: BackupBlobPartHeader,
  data: Uint8Array,
): Uint8Array {
  const headerBytes = jsonBytes(header);
  const out = new Uint8Array(4 + headerBytes.byteLength + data.byteLength);
  new DataView(out.buffer).setUint32(0, headerBytes.byteLength, false);
  out.set(headerBytes, 4);
  out.set(data, 4 + headerBytes.byteLength);
  return out;
}

function buildUnencryptedArchive(
  chunks: ReadonlyArray<RawChunkSpec>,
): BlobBytes {
  const parts: Uint8Array[] = [encodeBackupFileHeader({ encrypted: false })];
  for (const [index, chunk] of chunks.entries()) {
    parts.push(
      encodeBackupChunkHeader({
        chunkIndex: chunk.chunkIndex ?? index,
        chunkType: chunk.chunkType,
        compressed: false,
        payloadLength: chunk.payload.byteLength,
      }),
    );
    parts.push(chunk.payload);
  }
  return concatBytes(parts);
}

function baseManifest(
  overrides: Partial<BackupManifest["summary"]> = {},
): BackupManifest {
  return {
    createdAt: "2026-12-02T12:00:00.000Z",
    format: BACKUP_MANIFEST_FORMAT,
    missingBlobStorageKeys: [],
    source: { databaseId: "db-1", signingFingerprint: null, userAgent: null },
    summary: {
      blobBytes: 0,
      blobCount: 0,
      missingBlobCount: 0,
      rowCount: 1,
      tableCount: 1,
      ...overrides,
    },
    version: BACKUP_FORMAT_VERSION,
  };
}

const BASE_SCHEMA = {
  indexes: [],
  tables: [
    {
      columns: ["id", "title"],
      name: "notes",
      sql: 'CREATE TABLE "notes" ("id" TEXT PRIMARY KEY, "title" TEXT)',
    },
  ],
};

describe(".tbu binary format negative checks", () => {
  test("rejects unencrypted headers carrying nonzero KDF iterations, salt, or base IV", async () => {
    const cleanHeader = encodeBackupFileHeader({ encrypted: false });

    const withIterations = new Uint8Array(cleanHeader);
    new DataView(withIterations.buffer).setUint32(16, 1_000, false);
    await expect(
      readBackupFileHeader(createBlobByteSource(withIterations)),
    ).rejects.toThrow(
      "Unencrypted backup header contains unexpected key data.",
    );

    const withSalt = new Uint8Array(cleanHeader);
    withSalt[20] = 1;
    await expect(
      readBackupFileHeader(createBlobByteSource(withSalt)),
    ).rejects.toThrow(
      "Unencrypted backup header contains unexpected key data.",
    );

    const withIv = new Uint8Array(cleanHeader);
    withIv[36] = 1;
    await expect(
      readBackupFileHeader(createBlobByteSource(withIv)),
    ).rejects.toThrow(
      "Unencrypted backup header contains unexpected key data.",
    );
  });

  test("rejects unknown chunk flags, nonzero chunk reserved bytes, and out-of-sequence chunk indexes", async () => {
    const valid = buildUnencryptedArchive([
      {
        chunkType: BackupChunkType.MANIFEST,
        payload: jsonBytes(baseManifest({ rowCount: 0 })),
      },
      { chunkType: BackupChunkType.SCHEMA, payload: jsonBytes(BASE_SCHEMA) },
      {
        chunkType: BackupChunkType.END,
        payload: jsonBytes({
          blobBytes: 0,
          blobCount: 0,
          chunkCount: 3,
          missingBlobCount: 0,
          rowCount: 0,
          tableCount: 1,
        }),
      },
    ]);

    const badChunkFlags = new Uint8Array(valid);
    badChunkFlags[BACKUP_HEADER_SIZE + 5] = 0x02;
    await expect(
      decodeBackupArchive({ source: createBlobByteSource(badChunkFlags) }),
    ).rejects.toThrow("Backup chunk flags are not supported.");

    const badChunkReserved = new Uint8Array(valid);
    badChunkReserved[BACKUP_HEADER_SIZE + 6] = 1;
    await expect(
      decodeBackupArchive({ source: createBlobByteSource(badChunkReserved) }),
    ).rejects.toThrow("Backup chunk header reserved bytes are invalid.");

    const badSequence = buildUnencryptedArchive([
      {
        chunkType: BackupChunkType.MANIFEST,
        payload: jsonBytes(baseManifest({ rowCount: 0 })),
      },
      {
        chunkIndex: 9,
        chunkType: BackupChunkType.SCHEMA,
        payload: jsonBytes(BASE_SCHEMA),
      },
      {
        chunkType: BackupChunkType.END,
        payload: jsonBytes({
          blobBytes: 0,
          blobCount: 0,
          chunkCount: 3,
          missingBlobCount: 0,
          rowCount: 0,
          tableCount: 1,
        }),
      },
    ]);
    await expect(
      decodeBackupArchive({ source: createBlobByteSource(badSequence) }),
    ).rejects.toThrow("Backup chunk sequence is invalid.");
  });

  test("rejects END chunks whose counts disagree with archived contents", async () => {
    const manifest = baseManifest({ rowCount: 1 });
    const rows = { rows: [{ id: "1", title: "Hello" }], tableName: "notes" };

    for (const badEnd of [
      {
        blobBytes: 0,
        blobCount: 0,
        chunkCount: 99,
        missingBlobCount: 0,
        rowCount: 1,
        tableCount: 1,
      },
      {
        blobBytes: 0,
        blobCount: 0,
        chunkCount: 4,
        missingBlobCount: 0,
        rowCount: 2,
        tableCount: 1,
      },
      {
        blobBytes: 0,
        blobCount: 1,
        chunkCount: 4,
        missingBlobCount: 0,
        rowCount: 1,
        tableCount: 1,
      },
      {
        blobBytes: 10,
        blobCount: 0,
        chunkCount: 4,
        missingBlobCount: 0,
        rowCount: 1,
        tableCount: 1,
      },
      {
        blobBytes: 0,
        blobCount: 0,
        chunkCount: 4,
        missingBlobCount: 1,
        rowCount: 1,
        tableCount: 1,
      },
      {
        blobBytes: 0,
        blobCount: 0,
        chunkCount: 4,
        missingBlobCount: 0,
        rowCount: 1,
        tableCount: 2,
      },
    ]) {
      const archive = buildUnencryptedArchive([
        { chunkType: BackupChunkType.MANIFEST, payload: jsonBytes(manifest) },
        { chunkType: BackupChunkType.SCHEMA, payload: jsonBytes(BASE_SCHEMA) },
        { chunkType: BackupChunkType.TABLE_ROWS, payload: jsonBytes(rows) },
        { chunkType: BackupChunkType.END, payload: jsonBytes(badEnd) },
      ]);
      await expect(
        decodeBackupArchive({ source: createBlobByteSource(archive) }),
      ).rejects.toThrow("Backup summary does not match archived contents.");
    }
  });

  test("rejects duplicated, out-of-order, or incomplete blob parts", async () => {
    const data = new Uint8Array([1, 2, 3, 4]);
    const manifest = baseManifest({ blobBytes: 4, blobCount: 1, rowCount: 0 });
    const end = {
      blobBytes: 4,
      blobCount: 1,
      chunkCount: 5,
      missingBlobCount: 0,
      rowCount: 0,
      tableCount: 1,
    };

    // Duplicate blob entry (same storageKey starts again at partIndex 0)
    const duplicateBlob = buildUnencryptedArchive([
      { chunkType: BackupChunkType.MANIFEST, payload: jsonBytes(manifest) },
      { chunkType: BackupChunkType.SCHEMA, payload: jsonBytes(BASE_SCHEMA) },
      {
        chunkType: BackupChunkType.BLOB_PART,
        payload: blobPartPayload(
          {
            byteLength: 4,
            partByteLength: 4,
            partIndex: 0,
            storageKey: "dup.bin",
            totalParts: 1,
          },
          data,
        ),
      },
      {
        chunkType: BackupChunkType.BLOB_PART,
        payload: blobPartPayload(
          {
            byteLength: 4,
            partByteLength: 4,
            partIndex: 0,
            storageKey: "dup.bin",
            totalParts: 1,
          },
          data,
        ),
      },
      { chunkType: BackupChunkType.END, payload: jsonBytes(end) },
    ]);
    await expect(
      decodeBackupArchive({ source: createBlobByteSource(duplicateBlob) }),
    ).rejects.toThrow('Backup contains duplicate blob entries for "dup.bin".');

    // Out-of-order blob parts (partIndex 1 arrives without partIndex 0)
    const outOfOrder = buildUnencryptedArchive([
      { chunkType: BackupChunkType.MANIFEST, payload: jsonBytes(manifest) },
      { chunkType: BackupChunkType.SCHEMA, payload: jsonBytes(BASE_SCHEMA) },
      {
        chunkType: BackupChunkType.BLOB_PART,
        payload: blobPartPayload(
          {
            byteLength: 4,
            partByteLength: 2,
            partIndex: 1,
            storageKey: "order.bin",
            totalParts: 2,
          },
          data.subarray(2),
        ),
      },
      {
        chunkType: BackupChunkType.END,
        payload: jsonBytes({ ...end, chunkCount: 4 }),
      },
    ]);
    await expect(
      decodeBackupArchive({ source: createBlobByteSource(outOfOrder) }),
    ).rejects.toThrow(
      'Backup blob parts for "order.bin" are out of order or mismatched.',
    );

    // Incomplete blob (only 1 of 2 parts before END)
    const incomplete = buildUnencryptedArchive([
      { chunkType: BackupChunkType.MANIFEST, payload: jsonBytes(manifest) },
      { chunkType: BackupChunkType.SCHEMA, payload: jsonBytes(BASE_SCHEMA) },
      {
        chunkType: BackupChunkType.BLOB_PART,
        payload: blobPartPayload(
          {
            byteLength: 4,
            partByteLength: 2,
            partIndex: 0,
            storageKey: "partial.bin",
            totalParts: 2,
          },
          data.subarray(0, 2),
        ),
      },
      {
        chunkType: BackupChunkType.END,
        payload: jsonBytes({ ...end, chunkCount: 4 }),
      },
    ]);
    await expect(
      decodeBackupArchive({ source: createBlobByteSource(incomplete) }),
    ).rejects.toThrow('Backup blob "partial.bin" is incomplete or truncated.');
  });

  test("rejects malformed manifests and malformed table rows", async () => {
    // Malformed manifest JSON
    const badJsonManifest = buildUnencryptedArchive([
      {
        chunkType: BackupChunkType.MANIFEST,
        payload: TEXT_ENCODER.encode("{not-json"),
      },
    ]);
    await expect(
      decodeBackupArchive({ source: createBlobByteSource(badJsonManifest) }),
    ).rejects.toThrow("Backup manifest must be valid JSON.");

    // Malformed manifest format marker
    const wrongFormatManifest = buildUnencryptedArchive([
      {
        chunkType: BackupChunkType.MANIFEST,
        payload: jsonBytes({ ...baseManifest(), format: "wrong.format" }),
      },
    ]);
    await expect(
      decodeBackupArchive({
        source: createBlobByteSource(wrongFormatManifest),
      }),
    ).rejects.toThrow("Backup manifest format is not supported.");

    // Malformed row value (nested object instead of SQL scalar)
    const badRowValue = buildUnencryptedArchive([
      {
        chunkType: BackupChunkType.MANIFEST,
        payload: jsonBytes(baseManifest()),
      },
      { chunkType: BackupChunkType.SCHEMA, payload: jsonBytes(BASE_SCHEMA) },
      {
        chunkType: BackupChunkType.TABLE_ROWS,
        payload: jsonBytes({
          rows: [{ id: "1", title: { nested: true } }],
          tableName: "notes",
        }),
      },
      {
        chunkType: BackupChunkType.END,
        payload: jsonBytes({
          blobBytes: 0,
          blobCount: 0,
          chunkCount: 4,
          missingBlobCount: 0,
          rowCount: 1,
          tableCount: 1,
        }),
      },
    ]);
    await expect(
      decodeBackupArchive({ source: createBlobByteSource(badRowValue) }),
    ).rejects.toThrow(
      'Backup table "notes" row 1 column title must be a string, number, or null.',
    );

    // Table rows referencing an undeclared table
    const unknownTableRows = buildUnencryptedArchive([
      {
        chunkType: BackupChunkType.MANIFEST,
        payload: jsonBytes(baseManifest()),
      },
      { chunkType: BackupChunkType.SCHEMA, payload: jsonBytes(BASE_SCHEMA) },
      {
        chunkType: BackupChunkType.TABLE_ROWS,
        payload: jsonBytes({ rows: [{ id: "1" }], tableName: "ghost" }),
      },
      {
        chunkType: BackupChunkType.END,
        payload: jsonBytes({
          blobBytes: 0,
          blobCount: 0,
          chunkCount: 4,
          missingBlobCount: 0,
          rowCount: 1,
          tableCount: 1,
        }),
      },
    ]);
    await expect(
      decodeBackupArchive({ source: createBlobByteSource(unknownTableRows) }),
    ).rejects.toThrow('Backup rows chunk references unknown table "ghost".');
  });
});
