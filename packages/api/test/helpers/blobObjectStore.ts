import { createHash } from "node:crypto";
import type { BlobObjectStore } from "../../src/adapters/blobObjectStore";
import { sha256Hex } from "../../src/utils/sha256";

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

export async function uploadBlobObject(
  store: BlobObjectStore,
  key: string,
  value: string | Uint8Array,
): Promise<void> {
  const bytes = blobObjectBytes(value);
  const sha256 = sha256Hex(bytes);
  const { uploadId } = await store.createMultipartUpload({ key });
  let etag: string;
  if (store.createUploadPartUrl) {
    const contentMd5 = createHash("md5").update(bytes).digest("base64");
    const signed = await store.createUploadPartUrl({
      byteLength: bytes.byteLength,
      contentMd5,
      expiresIn: 60,
      key,
      partNumber: 1,
      uploadId,
    });
    const response = await fetch(signed.url, {
      body: bytes,
      headers: {
        "Content-MD5": contentMd5,
        "Content-Type": "application/octet-stream",
      },
      method: "PUT",
    });
    const responseEtag = response.headers.get("etag")?.trim();
    if (response.status !== 200 || !responseEtag) {
      throw new Error(
        `uploadBlobObject signed upload failed (HTTP ${response.status})`,
      );
    }
    etag = responseEtag;
  } else if (store.uploadPart) {
    const part = await store.uploadPart({
      body: {
        byteLength: bytes.byteLength,
        bytes,
        sha256,
      },
      key,
      partNumber: 1,
      uploadId,
    });
    etag = part.etag;
  } else {
    throw new Error("uploadBlobObject needs a store with part upload support");
  }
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
