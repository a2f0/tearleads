import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import type { BlobObjectStore } from "./blobObjectStore";
import { startLocalS3Server } from "./localS3Server";
import { createS3BlobDownloadUrl } from "./s3BlobDownloadUrl";
import { createS3BlobObjectStore } from "./s3BlobObjectStore";
import { createS3BlobUploadUrl } from "./s3BlobUploadUrl";

type BlobObjectStoreKind = "memory" | "s3";

interface BlobObjectStoreEnv {
  readonly BLOB_OBJECT_STORE?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_BUCKET?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_ENDPOINT?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_KEY_PREFIX?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_REGION?: string | undefined;
  readonly BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY?: string | undefined;
  readonly NODE_ENV?: string | undefined;
  readonly [key: string]: string | undefined;
}

function requireBlobObjectStoreEnv(
  env: BlobObjectStoreEnv,
  key: string,
  message: string,
): string {
  const value = readBlobObjectStoreEnv(env, key);
  if (!value) {
    throw new Error(message);
  }

  return value;
}

function readBlobObjectStoreEnv(
  env: BlobObjectStoreEnv,
  key: string,
): string | undefined {
  const value = env[key];
  if (value && value.trim().length > 0) {
    return value.trim();
  }

  return undefined;
}

function readBlobObjectStoreKind(env: BlobObjectStoreEnv): BlobObjectStoreKind {
  const configuredValue = readBlobObjectStoreEnv(env, "BLOB_OBJECT_STORE");
  if (!configuredValue) {
    if (readBlobObjectStoreEnv(env, "NODE_ENV") === "production") {
      throw new Error("BLOB_OBJECT_STORE is required when NODE_ENV=production");
    }

    return "memory";
  }
  const value = configuredValue;
  if (value === "memory" || value === "s3") {
    return value;
  }

  throw new Error(`Unsupported BLOB_OBJECT_STORE value: ${value}`);
}

function readBooleanEnv(value: string | undefined): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (value === "1" || value.toLowerCase() === "true") {
    return true;
  }
  if (value === "0" || value.toLowerCase() === "false") {
    return false;
  }

  throw new Error(`Invalid boolean environment value: ${value}`);
}

function readBlobObjectStoreKeyPrefix(
  env: BlobObjectStoreEnv,
): string | undefined {
  const value = readBlobObjectStoreEnv(env, "BLOB_OBJECT_STORE_S3_KEY_PREFIX");
  if (!value) {
    return undefined;
  }

  // Walk the boundaries to avoid regex backtracking on internal slash runs.
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === "/") {
    start += 1;
  }
  while (end > start && value[end - 1] === "/") {
    end -= 1;
  }
  const normalized = value.slice(start, end);
  return normalized.length > 0 ? normalized : undefined;
}

function prefixBlobObjectKey(prefix: string, key: string): string {
  return `${prefix}/${key}`;
}

function createPrefixedBlobObjectStore(
  store: BlobObjectStore,
  prefix: string | undefined,
): BlobObjectStore {
  if (!prefix) {
    return store;
  }
  const createDownloadUrl = store.createDownloadUrl;
  const createUploadPartUrl = store.createUploadPartUrl;
  const uploadPart = store.uploadPart;
  return {
    ...(uploadPart
      ? {
          uploadPart: (input: Parameters<typeof uploadPart>[0]) =>
            uploadPart.call(store, {
              ...input,
              key: prefixBlobObjectKey(prefix, input.key),
            }),
        }
      : {}),
    ...(createUploadPartUrl
      ? {
          createUploadPartUrl: (
            input: Parameters<typeof createUploadPartUrl>[0],
          ) =>
            createUploadPartUrl.call(store, {
              ...input,
              key: prefixBlobObjectKey(prefix, input.key),
            }),
        }
      : {}),
    ...(createDownloadUrl
      ? {
          createDownloadUrl: (input: {
            readonly key: string;
            readonly expiresIn: number;
          }) =>
            createDownloadUrl({
              ...input,
              key: prefixBlobObjectKey(prefix, input.key),
            }),
        }
      : {}),
    abortMultipartUpload: (input) =>
      store.abortMultipartUpload({
        ...input,
        key: prefixBlobObjectKey(prefix, input.key),
      }),
    completeMultipartUpload: (input) =>
      store.completeMultipartUpload({
        ...input,
        key: prefixBlobObjectKey(prefix, input.key),
      }),
    createMultipartUpload: (input) =>
      store.createMultipartUpload({
        ...input,
        key: prefixBlobObjectKey(prefix, input.key),
      }),
    deleteObject: (key) => store.deleteObject(prefixBlobObjectKey(prefix, key)),
    getObjectStream: (key) =>
      store.getObjectStream(prefixBlobObjectKey(prefix, key)),
    listParts: (input) =>
      store.listParts({
        ...input,
        key: prefixBlobObjectKey(prefix, input.key),
      }),
  };
}

function createS3BackedBlobObjectStore(input: {
  readonly bucket: string;
  readonly clientConfig: S3ClientConfig;
}): BlobObjectStore &
  Required<Pick<BlobObjectStore, "createDownloadUrl" | "createUploadPartUrl">> {
  const client = new S3Client(input.clientConfig);
  return {
    ...createS3BlobObjectStore({ bucket: input.bucket, client }),
    createDownloadUrl: createS3BlobDownloadUrl({
      bucket: input.bucket,
      client,
    }),
    createUploadPartUrl: createS3BlobUploadUrl({
      bucket: input.bucket,
      client,
    }),
  };
}

/**
 * Lazily starts an unref'd loopback S3 server on first use so local dev and
 * real-HTTP test harnesses run the exact same S3Client + SigV4 presigned URL
 * path as staging and production without requiring Docker/LocalStack or
 * opening sockets on module import.
 */
function createLocalS3BlobObjectStore(): BlobObjectStore &
  Required<Pick<BlobObjectStore, "createDownloadUrl" | "createUploadPartUrl">> {
  let resolvedStore:
    | (BlobObjectStore &
        Required<
          Pick<BlobObjectStore, "createDownloadUrl" | "createUploadPartUrl">
        >)
    | undefined;

  function store() {
    if (!resolvedStore) {
      const server = startLocalS3Server({ unref: true });
      resolvedStore = createS3BackedBlobObjectStore({
        bucket: "local",
        clientConfig: {
          credentials: { accessKeyId: "local", secretAccessKey: "local" },
          endpoint: server.endpoint,
          forcePathStyle: true,
          region: "us-east-1",
          requestChecksumCalculation: "WHEN_REQUIRED",
          responseChecksumValidation: "WHEN_REQUIRED",
        },
      });
    }
    return resolvedStore;
  }

  return {
    abortMultipartUpload: (input) => store().abortMultipartUpload(input),
    completeMultipartUpload: (input) => store().completeMultipartUpload(input),
    createDownloadUrl: (input) => store().createDownloadUrl(input),
    createMultipartUpload: (input) => store().createMultipartUpload(input),
    createUploadPartUrl: (input) => store().createUploadPartUrl(input),
    deleteObject: (key) => store().deleteObject(key),
    getObjectStream: (key) => store().getObjectStream(key),
    listParts: (input) => store().listParts(input),
  };
}

export function createDefaultBlobObjectStore(
  env: BlobObjectStoreEnv = process.env,
): BlobObjectStore {
  const kind = readBlobObjectStoreKind(env);
  if (kind === "memory") {
    return createLocalS3BlobObjectStore();
  }
  const bucket = requireBlobObjectStoreEnv(
    env,
    "BLOB_OBJECT_STORE_S3_BUCKET",
    "BLOB_OBJECT_STORE_S3_BUCKET is required when BLOB_OBJECT_STORE=s3",
  );
  const clientConfig: S3ClientConfig = {
    // R2's multipart API accepts Content-MD5, not SDK-added flexible checksums.
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    region: requireBlobObjectStoreEnv(
      env,
      "BLOB_OBJECT_STORE_S3_REGION",
      "BLOB_OBJECT_STORE_S3_REGION is required when BLOB_OBJECT_STORE=s3",
    ),
  };
  const endpoint = readBlobObjectStoreEnv(env, "BLOB_OBJECT_STORE_S3_ENDPOINT");
  if (endpoint !== undefined) {
    clientConfig.endpoint = endpoint;
  }
  const forcePathStyle = readBooleanEnv(
    readBlobObjectStoreEnv(env, "BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE"),
  );
  if (forcePathStyle !== undefined) {
    clientConfig.forcePathStyle = forcePathStyle;
  }
  const accessKeyId = readBlobObjectStoreEnv(
    env,
    "BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID",
  );
  const secretAccessKey = readBlobObjectStoreEnv(
    env,
    "BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY",
  );
  if (accessKeyId || secretAccessKey) {
    if (!accessKeyId || !secretAccessKey) {
      throw new Error(
        "Both BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID and BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY are required when either is set",
      );
    }

    clientConfig.credentials = { accessKeyId, secretAccessKey };
  }

  return createPrefixedBlobObjectStore(
    createS3BackedBlobObjectStore({ bucket, clientConfig }),
    readBlobObjectStoreKeyPrefix(env),
  );
}
