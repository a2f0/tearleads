import { S3Client, type S3ClientConfig } from "@aws-sdk/client-s3";
import { readApiCorsOrigins } from "../corsOrigins";
import type { BlobObjectStore } from "./blobObjectStore";
import { type LocalS3CorsPolicy, startLocalS3Server } from "./localS3Server";
import { createS3BlobDownloadUrl } from "./s3BlobDownloadUrl";
import { createS3BlobObjectStore } from "./s3BlobObjectStore";
import { createS3BlobUploadUrl } from "./s3BlobUploadUrl";

type BlobObjectStoreKind = "memory" | "s3";

interface BlobObjectStoreEnv {
  readonly API_CORS_ORIGINS?: string | undefined;
  readonly API_IDENTITY_TRUST_DOMAIN?: string | undefined;
  readonly API_PUBLIC_ORIGIN?: string | undefined;
  readonly BLOB_OBJECT_STORE?: string | undefined;
  readonly BLOB_OBJECT_STORE_LOCAL_PORT?: string | undefined;
  readonly BLOB_OBJECT_STORE_LOCAL_PUBLIC_ENDPOINT?: string | undefined;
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

type SignedBlobObjectStore = BlobObjectStore &
  Required<Pick<BlobObjectStore, "createDownloadUrl" | "createUploadPartUrl">>;

const localStoreClosers = new WeakMap<BlobObjectStore, () => void>();

/** Stops any lazily started local S3 server owned by `store` (for test teardown). */
export function closeLocalBlobObjectStore(store: BlobObjectStore): void {
  localStoreClosers.get(store)?.();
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
  readonly presignClientConfig?: S3ClientConfig | undefined;
}): SignedBlobObjectStore {
  const client = new S3Client(input.clientConfig);
  const presignClient = input.presignClientConfig
    ? new S3Client(input.presignClientConfig)
    : client;
  return {
    ...createS3BlobObjectStore({ bucket: input.bucket, client }),
    createDownloadUrl: createS3BlobDownloadUrl({
      bucket: input.bucket,
      client: presignClient,
    }),
    createUploadPartUrl: createS3BlobUploadUrl({
      bucket: input.bucket,
      client: presignClient,
    }),
  };
}

function readLocalPort(env: BlobObjectStoreEnv): number {
  const raw = readBlobObjectStoreEnv(env, "BLOB_OBJECT_STORE_LOCAL_PORT");
  if (raw === undefined) {
    return 0;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error(`Invalid BLOB_OBJECT_STORE_LOCAL_PORT value: ${raw}`);
  }
  return parsed;
}

function readConfiguredPublicEndpoint(
  env: BlobObjectStoreEnv,
): string | undefined {
  const raw = readBlobObjectStoreEnv(
    env,
    "BLOB_OBJECT_STORE_LOCAL_PUBLIC_ENDPOINT",
  );
  if (raw === undefined) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      `Invalid BLOB_OBJECT_STORE_LOCAL_PUBLIC_ENDPOINT value: ${raw}`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Invalid BLOB_OBJECT_STORE_LOCAL_PUBLIC_ENDPOINT value: ${raw}`,
    );
  }
  return raw.replace(/\/+$/u, "");
}

const ANDROID_EMULATOR_LOOPBACK_HOST = "10.0.2.2";

function usesAndroidEmulatorAlias(env: BlobObjectStoreEnv): boolean {
  for (const key of ["API_IDENTITY_TRUST_DOMAIN", "API_PUBLIC_ORIGIN"]) {
    const raw = readBlobObjectStoreEnv(env, key);
    if (!raw) continue;
    try {
      if (new URL(raw).hostname === ANDROID_EMULATOR_LOOPBACK_HOST) {
        return true;
      }
    } catch {
      // Ignore malformed unrelated origin env values here; their own readers validate them.
    }
  }
  return false;
}

function readLocalCorsPolicy(env: BlobObjectStoreEnv): LocalS3CorsPolicy {
  const configured = readBlobObjectStoreEnv(env, "API_CORS_ORIGINS");
  return configured === undefined ? "local" : readApiCorsOrigins(env);
}

/**
 * Lazily starts an unref'd in-process loopback S3 server on first use so local
 * dev and real-HTTP test harnesses exercise S3Client, path-style multipart XML,
 * presigned URL issuance, Content-MD5, and expiry checks without requiring
 * Docker/LocalStack or opening sockets on module import. (SigV4 HMAC
 * verification and storage-side 5 MiB nonfinal-part enforcement remain
 * S3/R2-only.)
 */
function createLocalS3BlobObjectStore(
  env: BlobObjectStoreEnv,
): SignedBlobObjectStore {
  const port = readLocalPort(env);
  const configuredPublicEndpoint = readConfiguredPublicEndpoint(env);
  const useEmulatorAlias = usesAndroidEmulatorAlias(env);
  const corsOrigins = readLocalCorsPolicy(env);

  let activeServer: ReturnType<typeof startLocalS3Server> | undefined;
  let resolvedStore: SignedBlobObjectStore | undefined;

  function store(): SignedBlobObjectStore {
    if (!resolvedStore) {
      activeServer = startLocalS3Server({ corsOrigins, port, unref: true });
      const publicEndpoint =
        configuredPublicEndpoint ??
        (useEmulatorAlias
          ? `http://${ANDROID_EMULATOR_LOOPBACK_HOST}:${activeServer.port}`
          : activeServer.endpoint);
      const baseConfig: S3ClientConfig = {
        credentials: { accessKeyId: "local", secretAccessKey: "local" },
        forcePathStyle: true,
        region: "us-east-1",
        requestChecksumCalculation: "WHEN_REQUIRED",
        responseChecksumValidation: "WHEN_REQUIRED",
      };
      resolvedStore = createS3BackedBlobObjectStore({
        bucket: "local",
        clientConfig: { ...baseConfig, endpoint: activeServer.endpoint },
        presignClientConfig:
          publicEndpoint === activeServer.endpoint
            ? undefined
            : { ...baseConfig, endpoint: publicEndpoint },
      });
    }
    return resolvedStore;
  }

  const facade: SignedBlobObjectStore = {
    abortMultipartUpload: async (input) => store().abortMultipartUpload(input),
    completeMultipartUpload: async (input) =>
      store().completeMultipartUpload(input),
    createDownloadUrl: async (input) => store().createDownloadUrl(input),
    createMultipartUpload: async (input) =>
      store().createMultipartUpload(input),
    createUploadPartUrl: async (input) => store().createUploadPartUrl(input),
    deleteObject: async (key) => store().deleteObject(key),
    getObjectStream: async (key) => store().getObjectStream(key),
    listParts: async (input) => store().listParts(input),
  };
  localStoreClosers.set(facade, () => {
    activeServer?.stop();
    activeServer = undefined;
    resolvedStore = undefined;
  });
  return facade;
}

export function createDefaultBlobObjectStore(
  env: BlobObjectStoreEnv = process.env,
): BlobObjectStore {
  const kind = readBlobObjectStoreKind(env);
  if (kind === "memory") {
    return createLocalS3BlobObjectStore(env);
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
