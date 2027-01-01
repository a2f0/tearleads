import { createHash } from "node:crypto";
import type { BlobObjectStore } from "../../../src/adapters/blobObjectStore";
import { createDefaultBlobObjectStore } from "../../../src/adapters/defaultBlobObjectStore";
import type { SignedMemoryBlobObjectStore } from "../../../src/adapters/signedMemoryBlobObjectStore";
import { sha256Hex } from "../../../src/utils/sha256";

export function isSignedMemoryStore(
  store: BlobObjectStore,
): store is SignedMemoryBlobObjectStore {
  return (
    "handleSignedRequest" in store &&
    typeof store.handleSignedRequest === "function"
  );
}

export function blobObjectBytes(
  value: string | Uint8Array,
): Uint8Array<ArrayBuffer> {
  if (typeof value === "string") {
    return new TextEncoder().encode(value);
  }
  const copy = new Uint8Array(new ArrayBuffer(value.byteLength));
  copy.set(value);
  return copy;
}

/** Sends a part directly to a signed upload URL, dispatching in-process for the signed memory store. */
export async function uploadSignedPart(
  store: BlobObjectStore,
  signedUrl: string,
  value: string | Uint8Array,
): Promise<{ readonly byteLength: number; readonly etag: string }> {
  const bytes = blobObjectBytes(value);
  const contentMd5 = createHash("md5").update(bytes).digest("base64");
  const init: RequestInit = {
    body: bytes,
    headers: {
      "Content-MD5": contentMd5,
      "Content-Type": "application/octet-stream",
    },
    method: "PUT",
  };
  const response = isSignedMemoryStore(store)
    ? await store.handleSignedRequest(new Request(signedUrl, init))
    : await fetch(signedUrl, init);
  const etag = response.headers.get("etag")?.trim();
  if (response.status !== 200 || !etag) {
    throw new Error(
      `uploadSignedPart failed (HTTP ${response.status}): ${await response.text().catch(() => "")}`,
    );
  }
  return { byteLength: bytes.byteLength, etag };
}

export async function uploadBlobObject(
  store: BlobObjectStore,
  key: string,
  value: string | Uint8Array,
): Promise<void> {
  const bytes = blobObjectBytes(value);
  const sha256 = sha256Hex(bytes);
  const contentMd5 = createHash("md5").update(bytes).digest("base64");
  const { uploadId } = await store.createMultipartUpload({ key });
  const signed = await store.createUploadPartUrl({
    byteLength: bytes.byteLength,
    contentMd5,
    expiresIn: 60,
    key,
    partNumber: 1,
    uploadId,
  });
  const { etag } = await uploadSignedPart(store, signed.url, bytes);
  await store.completeMultipartUpload({
    expected: { byteLength: bytes.byteLength, sha256 },
    key,
    parts: [{ etag, partNumber: 1 }],
    uploadId,
  });
}

export async function readBlobObjectText(
  store: BlobObjectStore,
  key: string,
): Promise<string | null> {
  const stream = await store.getObjectStream(key);
  return stream ? new Response(stream).text() : null;
}

/**
 * Reads the stored object as bytes. Envelopes carry a binary length prefix,
 * so decoding them as UTF-8 first maps invalid sequences onto U+FFFD and two
 * different objects can compare equal.
 */
export async function readBlobObjectBytes(
  store: BlobObjectStore,
  key: string,
): Promise<Uint8Array | null> {
  const stream = await store.getObjectStream(key);
  return stream
    ? new Uint8Array(await new Response(stream).arrayBuffer())
    : null;
}

/** Creates an S3-backed blob store configured for presigned URL tests. */
export function createSignedS3TestStore(): BlobObjectStore {
  return createDefaultBlobObjectStore({
    BLOB_OBJECT_STORE: "s3",
    BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID: "test",
    BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY: "test",
    BLOB_OBJECT_STORE_S3_BUCKET: "private-blobs",
    BLOB_OBJECT_STORE_S3_REGION: "auto",
    BLOB_OBJECT_STORE_S3_ENDPOINT: "https://storage.example.test",
    BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE: "true",
    BLOB_OBJECT_STORE_S3_KEY_PREFIX: "/dev/blobs/",
  });
}

/** Derives the AWS SigV4 `X-Amz-Date` timestamp from an expiration ISO string and TTL. */
export function amzDateFromExpiresAt(expiresAt: string, ttlMs: number): string {
  return new Date(Date.parse(expiresAt) - ttlMs)
    .toISOString()
    .replace(/[-:]|\.\d{3}/gu, "");
}
