import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { readBlobObjectText } from "../../test/helpers/blobs/blobObjectStore";
import { sha256Hex } from "../utils/sha256";
import type { BlobObjectStore } from "./blobObjectStore";
import {
  closeLocalBlobObjectStore,
  createDefaultBlobObjectStore,
} from "./defaultBlobObjectStore";

const openedLocalStores: BlobObjectStore[] = [];

afterEach(() => {
  for (const store of openedLocalStores.splice(0)) {
    closeLocalBlobObjectStore(store);
  }
});

function createTrackedStore(env: Record<string, string | undefined>) {
  const store = createDefaultBlobObjectStore(env);
  openedLocalStores.push(store);
  return store;
}

test("default blob object store uses local signed S3 when unconfigured", async () => {
  const store = createTrackedStore({});
  expect(store).toHaveProperty("createUploadPartUrl");
  expect(store).toHaveProperty("createDownloadUrl");
  expect(store).not.toHaveProperty("uploadPart");

  const bytes = new TextEncoder().encode("runtime-default");
  const { uploadId } = await store.createMultipartUpload({
    key: "blob-stages/runtime-default",
  });
  if (!store.createUploadPartUrl || !store.createDownloadUrl) {
    throw new Error("Expected signed upload and download URLs");
  }
  const contentMd5 = createHash("md5").update(bytes).digest("base64");
  const signedUpload = await store.createUploadPartUrl({
    byteLength: bytes.byteLength,
    contentMd5,
    expiresIn: 60,
    key: "blob-stages/runtime-default",
    partNumber: 1,
    uploadId,
  });
  const uploadResponse = await fetch(signedUpload.url, {
    body: bytes,
    headers: {
      "Content-MD5": contentMd5,
      "Content-Type": "application/octet-stream",
    },
    method: "PUT",
  });
  expect(uploadResponse.status).toBe(200);
  const etag = uploadResponse.headers.get("etag");
  if (!etag) throw new Error("Expected ETag from local S3 server");

  const completed = await store.completeMultipartUpload({
    expected: {
      byteLength: bytes.byteLength,
      sha256: sha256Hex(bytes),
    },
    key: "blob-stages/runtime-default",
    parts: [{ etag, partNumber: 1 }],
    uploadId,
  });

  expect(await readBlobObjectText(store, "blob-stages/runtime-default")).toBe(
    "runtime-default",
  );
  const signedDownload = await store.createDownloadUrl({
    expiresIn: 60,
    key: "blob-stages/runtime-default",
  });
  const downloadResponse = await fetch(signedDownload.url);
  expect(downloadResponse.status).toBe(200);
  expect(await downloadResponse.text()).toBe("runtime-default");
  expect(completed).toEqual({
    byteLength: bytes.byteLength,
    sha256: sha256Hex(bytes),
  });
});

test("default blob object store requires explicit production configuration", () => {
  expect(() =>
    createDefaultBlobObjectStore({ NODE_ENV: "production" }),
  ).toThrow("BLOB_OBJECT_STORE is required when NODE_ENV=production");
});

test("default blob object store rejects unknown adapters", () => {
  expect(() =>
    createDefaultBlobObjectStore({ BLOB_OBJECT_STORE: "postgres" }),
  ).toThrow("Unsupported BLOB_OBJECT_STORE value: postgres");
});

test("default blob object store requires S3 bucket and region", () => {
  expect(() =>
    createDefaultBlobObjectStore({ BLOB_OBJECT_STORE: "s3" }),
  ).toThrow(
    "BLOB_OBJECT_STORE_S3_BUCKET is required when BLOB_OBJECT_STORE=s3",
  );
  expect(() =>
    createDefaultBlobObjectStore({
      BLOB_OBJECT_STORE: "s3",
      BLOB_OBJECT_STORE_S3_BUCKET: "blob-test-bucket",
    }),
  ).toThrow(
    "BLOB_OBJECT_STORE_S3_REGION is required when BLOB_OBJECT_STORE=s3",
  );
});

test("default blob object store creates S3 adapter from env", () => {
  const store = createDefaultBlobObjectStore({
    BLOB_OBJECT_STORE: "s3",
    BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID: "test",
    BLOB_OBJECT_STORE_S3_BUCKET: "blob-test-bucket",
    BLOB_OBJECT_STORE_S3_ENDPOINT: "http://127.0.0.1:9000",
    BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE: "true",
    BLOB_OBJECT_STORE_S3_REGION: "us-east-1",
    BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY: "test",
  });

  expect(store).toHaveProperty("createMultipartUpload");
  expect(store).toHaveProperty("createUploadPartUrl");
  // R2 receives part bytes from clients; the API never carries them.
  expect(store).not.toHaveProperty("uploadPart");
});

test("default blob object store normalizes S3 prefix boundaries", async () => {
  const internalSlashes = `dev${"/".repeat(100_000)}blobs`;
  const send = spyOn(S3Client.prototype, "send").mockImplementation(() =>
    Promise.resolve({}),
  );
  try {
    for (const [prefix, expectedKey] of [
      ["dev/blobs", "dev/blobs/object"],
      ["  ///dev//blobs///  ", "dev//blobs/object"],
      ["///", "object"],
      ["", "object"],
      [`/${internalSlashes}///`, `${internalSlashes}/object`],
    ]) {
      send.mockClear();
      const store = createDefaultBlobObjectStore({
        BLOB_OBJECT_STORE: "s3",
        BLOB_OBJECT_STORE_S3_BUCKET: "blob-test-bucket",
        BLOB_OBJECT_STORE_S3_KEY_PREFIX: prefix,
        BLOB_OBJECT_STORE_S3_REGION: "us-east-1",
      });

      await store.deleteObject("object");

      const command = send.mock.calls[0]?.[0];
      expect(command).toBeInstanceOf(DeleteObjectCommand);
      if (!(command instanceof DeleteObjectCommand)) {
        throw new Error("Expected an S3 delete command");
      }
      expect(command.input.Key).toBe(expectedKey);
    }
  } finally {
    send.mockRestore();
  }
}, 1_000);

test("default blob object store requires complete S3 credentials", () => {
  expect(() =>
    createDefaultBlobObjectStore({
      BLOB_OBJECT_STORE: "s3",
      BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID: "test",
      BLOB_OBJECT_STORE_S3_BUCKET: "blob-test-bucket",
      BLOB_OBJECT_STORE_S3_REGION: "us-east-1",
    }),
  ).toThrow(
    "Both BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID and BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY are required when either is set",
  );
});

test("default blob object store rejects invalid S3 boolean env values", () => {
  expect(() =>
    createDefaultBlobObjectStore({
      BLOB_OBJECT_STORE: "s3",
      BLOB_OBJECT_STORE_S3_BUCKET: "blob-test-bucket",
      BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE: "sometimes",
      BLOB_OBJECT_STORE_S3_REGION: "us-east-1",
    }),
  ).toThrow("Invalid boolean environment value: sometimes");
});

test("default local S3 blob store opens no socket until first use", () => {
  const serveSpy = spyOn(Bun, "serve");
  try {
    const store = createDefaultBlobObjectStore({});
    expect(store.createUploadPartUrl).toBeFunction();
    expect(serveSpy).not.toHaveBeenCalled();
  } finally {
    serveSpy.mockRestore();
  }
});

async function signedUploadUrlForEnv(
  env: Record<string, string | undefined>,
  key: string,
  uploadId: string,
): Promise<URL> {
  const store = createTrackedStore(env);
  const signed = await store.createUploadPartUrl?.({
    byteLength: 4,
    contentMd5: "AAAAAAAAAAAAAAAAAAAAAA==",
    expiresIn: 60,
    key,
    partNumber: 1,
    uploadId,
  });
  return new URL(signed?.url ?? "");
}

async function createTrackedDownloadUrl(
  env: Record<string, string | undefined>,
): Promise<string> {
  const store = createTrackedStore(env);
  const download = await store.createDownloadUrl?.({
    expiresIn: 60,
    key: "org/blob",
  });
  if (!download) throw new Error("Expected download URL");
  return download.url;
}

async function preflightAllowOrigin(
  url: string,
  origin: string,
): Promise<string | null> {
  const response = await fetch(url, {
    method: "OPTIONS",
    headers: { Origin: origin },
  });
  return response.headers.get("access-control-allow-origin");
}

test("default local S3 blob store advertises configured or emulator-reachable public endpoints", async () => {
  const explicitUrl = await signedUploadUrlForEnv(
    { BLOB_OBJECT_STORE_LOCAL_PUBLIC_ENDPOINT: "http://192.168.1.42:4567" },
    "org/blob-1",
    "upload-1",
  );
  expect(explicitUrl.origin).toBe("http://192.168.1.42:4567");

  const emulatorUrl = await signedUploadUrlForEnv(
    { API_IDENTITY_TRUST_DOMAIN: "http://10.0.2.2:3001" },
    "org/blob-2",
    "upload-2",
  );
  expect(emulatorUrl.hostname).toBe("10.0.2.2");
  expect(Number(emulatorUrl.port)).toBeGreaterThan(0);

  // Non-emulator non-loopback trust domains do not rewrite loopback endpoints.
  const otherUrl = await signedUploadUrlForEnv(
    { API_IDENTITY_TRUST_DOMAIN: "https://api.example.test" },
    "org/blob-3",
    "upload-3",
  );
  expect(otherUrl.hostname).toBe("127.0.0.1");

  expect(() =>
    createDefaultBlobObjectStore({ BLOB_OBJECT_STORE_LOCAL_PORT: "99999" }),
  ).toThrow("Invalid BLOB_OBJECT_STORE_LOCAL_PORT value: 99999");
  expect(() =>
    createDefaultBlobObjectStore({
      BLOB_OBJECT_STORE_LOCAL_PUBLIC_ENDPOINT: "ftp://10.0.2.2:4567",
    }),
  ).toThrow(
    "Invalid BLOB_OBJECT_STORE_LOCAL_PUBLIC_ENDPOINT value: ftp://10.0.2.2:4567",
  );
});

test("default local S3 blob store enforces API_CORS_ORIGINS allowlist and wildcard", async () => {
  const allowlistedUrl = await createTrackedDownloadUrl({
    API_CORS_ORIGINS: "https://app.example.test, https://admin.example.test",
  });
  expect(
    await preflightAllowOrigin(allowlistedUrl, "https://app.example.test"),
  ).toBe("https://app.example.test");
  expect(
    await preflightAllowOrigin(allowlistedUrl, "http://127.0.0.1:3100"),
  ).toBeNull();

  const wildcardUrl = await createTrackedDownloadUrl({
    API_CORS_ORIGINS: "*",
  });
  expect(
    await preflightAllowOrigin(wildcardUrl, "https://anywhere.example"),
  ).toBe("*");
});
