import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { sha256Hex } from "../utils/sha256";
import { createSignedMemoryBlobObjectStore } from "./signedMemoryBlobObjectStore";

function md5Base64(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("base64");
}

test("completes signed multipart upload and serves signed download with CORS headers", async () => {
  const store = createSignedMemoryBlobObjectStore({
    origin: "http://blob-storage.local",
  });
  const payload = new TextEncoder().encode("signed-memory-payload");
  const contentMd5 = md5Base64(payload);
  const { uploadId } = await store.createMultipartUpload({
    key: "organizations/org/blobs/blob-1",
  });

  const preflight = await store.handleSignedRequest(
    new Request("http://blob-storage.local/upload-part", { method: "OPTIONS" }),
  );
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-expose-headers")).toContain(
    "ETag",
  );

  const signedUpload = await store.createUploadPartUrl({
    byteLength: payload.byteLength,
    contentMd5,
    expiresIn: 60,
    key: "organizations/org/blobs/blob-1",
    partNumber: 1,
    uploadId,
  });
  expect(signedUpload.url).toStartWith("http://blob-storage.local/upload-part");

  const put = await store.handleSignedRequest(
    new Request(signedUpload.url, {
      method: "PUT",
      headers: {
        "Content-MD5": contentMd5,
        "Content-Type": "application/octet-stream",
      },
      body: payload,
    }),
  );
  expect(put.status).toBe(200);
  const etag = put.headers.get("etag");
  if (!etag) throw new Error("Expected ETag");

  const completed = await store.completeMultipartUpload({
    expected: { byteLength: payload.byteLength, sha256: sha256Hex(payload) },
    key: "organizations/org/blobs/blob-1",
    parts: [{ etag, partNumber: 1 }],
    uploadId,
  });
  expect(completed).toEqual({
    byteLength: payload.byteLength,
    sha256: sha256Hex(payload),
  });

  const signedDownload = await store.createDownloadUrl({
    expiresIn: 60,
    key: "organizations/org/blobs/blob-1",
  });
  const downloaded = await store.handleSignedRequest(
    new Request(signedDownload.url),
  );
  expect(downloaded.status).toBe(200);
  expect(downloaded.headers.get("cache-control")).toBe("no-store");
  expect(await downloaded.text()).toBe("signed-memory-payload");
});

test("rejects unknown, expired, length-mismatched, and MD5-mismatched signed uploads", async () => {
  const store = createSignedMemoryBlobObjectStore();
  const payload = new TextEncoder().encode("exact-bytes");
  const contentMd5 = md5Base64(payload);
  const { uploadId } = await store.createMultipartUpload({ key: "k" });

  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    const signed = await store.createUploadPartUrl({
      byteLength: payload.byteLength,
      contentMd5,
      expiresIn: 10,
      key: "k",
      partNumber: 1,
      uploadId,
    });

    expect(
      (
        await store.handleSignedRequest(
          new Request("http://blob-storage.local/upload-part?token=missing", {
            method: "PUT",
            body: payload,
          }),
        )
      ).status,
    ).toBe(403);

    expect(
      (
        await store.handleSignedRequest(
          new Request(signed.url, {
            method: "PUT",
            headers: { "Content-MD5": contentMd5 },
            body: new Uint8Array([1, 2]),
          }),
        )
      ).status,
    ).toBe(400);

    expect(
      (
        await store.handleSignedRequest(
          new Request(signed.url, {
            method: "PUT",
            headers: { "Content-MD5": "AAAAAAAAAAAAAAAAAAAAAA==" },
            body: payload,
          }),
        )
      ).status,
    ).toBe(400);

    clock.mockReturnValue(now + 10_000);
    expect(
      (
        await store.handleSignedRequest(
          new Request(signed.url, {
            method: "PUT",
            headers: { "Content-MD5": contentMd5 },
            body: payload,
          }),
        )
      ).status,
    ).toBe(403);
  } finally {
    clock.mockRestore();
  }
});

test("rejects unknown, expired, missing-object download tokens and unsupported routes", async () => {
  const store = createSignedMemoryBlobObjectStore();
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    const signedDownload = await store.createDownloadUrl({
      expiresIn: 10,
      key: "missing-key",
    });

    expect(
      (
        await store.handleSignedRequest(
          new Request("http://blob-storage.local/download?token=unknown"),
        )
      ).status,
    ).toBe(403);

    expect(
      (await store.handleSignedRequest(new Request(signedDownload.url))).status,
    ).toBe(404);

    clock.mockReturnValue(now + 10_000);
    expect(
      (await store.handleSignedRequest(new Request(signedDownload.url))).status,
    ).toBe(403);

    expect(
      (
        await store.handleSignedRequest(
          new Request("http://blob-storage.local/other?token=x", {
            method: "POST",
          }),
        )
      ).status,
    ).toBe(404);
  } finally {
    clock.mockRestore();
  }
});
