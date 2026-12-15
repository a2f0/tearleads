import { createHash } from "node:crypto";
import {
  db,
  getDefaultApiServiceRuntime,
  resetKeyValueStore,
} from "@tearleads/api/test-runtime";
import { sql } from "drizzle-orm";
import type { Repair } from "./tampering";

/**
 * Empties the API's key-value store, as losing the `KeyValueStore` Durable
 * Object would: every session, WebSocket ticket, and remembered two-factor
 * device is gone, while the database and blob store keep what they hold.
 */
export function wipeKeyValueStore(): void {
  resetKeyValueStore();
}

interface StoredBlobRow {
  readonly byteLength: number;
  readonly id: string;
  readonly sha256: string;
  readonly storageKey: string;
}

async function listReferencedBlobs(): Promise<StoredBlobRow[]> {
  const {
    rows,
  }: {
    rows: {
      byte_length: unknown;
      id: unknown;
      sha256: unknown;
      storage_key: unknown;
    }[];
  } = await db.execute(
    "SELECT id::text AS id, storage_key, byte_length, sha256 FROM public.blobs",
  );
  return rows.map((row) => {
    if (
      typeof row.id !== "string" ||
      typeof row.storage_key !== "string" ||
      typeof row.sha256 !== "string" ||
      (typeof row.byte_length !== "number" &&
        typeof row.byte_length !== "string")
    ) {
      throw new Error("Expected complete blob metadata row");
    }
    return {
      byteLength: Number(row.byte_length),
      id: row.id,
      sha256: row.sha256,
      storageKey: row.storage_key,
    };
  });
}

async function readStreamBytes(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

async function putBlobObjectBytes(
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  const store = getDefaultApiServiceRuntime().blobObjectStore;
  const { uploadId } = await store.createMultipartUpload({ key });
  try {
    const contentMd5 = createHash("md5").update(bytes).digest("base64");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const { url } = await store.createUploadPartUrl({
      byteLength: bytes.byteLength,
      contentMd5,
      expiresIn: 300,
      key,
      partNumber: 1,
      uploadId,
    });
    const response = await fetch(url, {
      body: new Uint8Array(bytes),
      headers: {
        "content-md5": contentMd5,
        "content-type": "application/octet-stream",
      },
      method: "PUT",
    });
    if (!response.ok) {
      throw new Error(
        `Failed to overwrite blob ${key}: ${response.status} ${await response.text()}`,
      );
    }
    const etag = response.headers.get("etag");
    if (!etag) throw new Error(`Missing ETag when overwriting blob ${key}`);
    await store.completeMultipartUpload({
      expected: { byteLength: bytes.byteLength, sha256 },
      key,
      parts: [{ etag, partNumber: 1 }],
      uploadId,
    });
  } catch (error) {
    await store.abortMultipartUpload({ key, uploadId }).catch(() => undefined);
    throw error;
  }
}

/**
 * Deletes the bytes of every blob the database references from the API's
 * blob store and returns a cleanup callback that restores them, keeping
 * sibling tests in the same process isolated.
 */
export async function loseEveryBlobWithRepair(): Promise<{
  readonly count: number;
  readonly repair: Repair;
}> {
  const blobs = await listReferencedBlobs();
  const store = getDefaultApiServiceRuntime().blobObjectStore;
  const saved: Array<{ readonly bytes: Uint8Array; readonly key: string }> = [];
  for (const { storageKey } of blobs) {
    const stream = await store.getObjectStream(storageKey);
    if (stream) {
      saved.push({ bytes: await readStreamBytes(stream), key: storageKey });
    }
    await store.deleteObject(storageKey);
  }
  return {
    count: blobs.length,
    repair: async () => {
      for (const { bytes, key } of saved) {
        await putBlobObjectBytes(key, bytes);
      }
    },
  };
}

function replacementBlobBytes(
  original: Uint8Array,
  mode: "flip-ciphertext" | "ransom",
  ransomPayload: Uint8Array,
  storageKey: string,
): Uint8Array {
  if (mode !== "flip-ciphertext") return ransomPayload;
  const replacement = original.slice();
  const last = replacement.length - 1;
  if (last < 0) throw new Error(`Empty blob ${storageKey}`);
  replacement[last] = (replacement[last] ?? 0) ^ 0xff;
  return replacement;
}

async function updateBlobMetadata(
  blobId: string,
  byteLength: number,
  sha256: string,
): Promise<void> {
  await db.execute(
    sql`UPDATE public.blobs
           SET byte_length = ${byteLength},
               sha256 = ${sha256}
         WHERE id = ${blobId}`,
  );
}

/**
 * Overwrites every blob object in place, as server-side ransomware or a
 * compromised backend tampering with an R2 bucket would:
 * - `mode: "ransom"` (default) replaces every object with arbitrary ransomware
 *   bytes (`ransomPayload`).
 * - `mode: "flip-ciphertext"` flips the last byte of each valid blob envelope
 *   while preserving its header and byte length.
 *
 * When `rewriteMetadata` is true, it also updates `public.blobs.byte_length`
 * and `sha256` to match the tampered object bytes, modeling a coordinated
 * database + object-store compromise that bypasses the transfer digest check.
 * Returns the overwritten object count and a repair that puts back the exact
 * original bytes (and database metadata when rewritten).
 */
export async function overwriteEveryBlob(
  options: {
    readonly mode?: "flip-ciphertext" | "ransom";
    readonly ransomPayload?: Uint8Array;
    readonly rewriteMetadata?: boolean;
  } = {},
): Promise<{ readonly count: number; readonly repair: Repair }> {
  const mode = options.mode ?? "ransom";
  const ransomPayload =
    options.ransomPayload ??
    new TextEncoder().encode("RANSOMWARE_ENCRYPTED_OBJECT_STORE_PAYLOAD");
  const rewriteMetadata = options.rewriteMetadata ?? false;
  const blobs = await listReferencedBlobs();
  const store = getDefaultApiServiceRuntime().blobObjectStore;
  const originals: Array<{
    readonly bytes: Uint8Array;
    readonly row: StoredBlobRow;
  }> = [];
  for (const row of blobs) {
    const stream = await store.getObjectStream(row.storageKey);
    if (!stream) {
      throw new Error(`Expected existing object bytes for ${row.storageKey}`);
    }
    originals.push({ bytes: await readStreamBytes(stream), row });
  }
  const overwritten: Array<{
    readonly bytes: Uint8Array;
    readonly row: StoredBlobRow;
  }> = [];
  const restoreEntries = async (
    entries: readonly {
      readonly bytes: Uint8Array;
      readonly row: StoredBlobRow;
    }[],
  ) => {
    for (const { bytes, row } of entries) {
      await putBlobObjectBytes(row.storageKey, bytes);
      if (rewriteMetadata) {
        await updateBlobMetadata(row.id, row.byteLength, row.sha256);
      }
    }
  };
  try {
    for (const entry of originals) {
      const replacement = replacementBlobBytes(
        entry.bytes,
        mode,
        ransomPayload,
        entry.row.storageKey,
      );
      await putBlobObjectBytes(entry.row.storageKey, replacement);
      overwritten.push(entry);
      if (rewriteMetadata) {
        const sha256 = createHash("sha256").update(replacement).digest("hex");
        await updateBlobMetadata(entry.row.id, replacement.byteLength, sha256);
      }
    }
  } catch (error) {
    await restoreEntries(overwritten).catch(() => undefined);
    throw error;
  }
  return {
    count: originals.length,
    repair: async () => {
      await restoreEntries(originals);
    },
  };
}
