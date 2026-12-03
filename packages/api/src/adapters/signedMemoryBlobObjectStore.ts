import { createHash } from "node:crypto";
import { sha256Hex } from "../utils/sha256";
import {
  type BlobObjectPart,
  type BlobObjectStore,
  BlobObjectStoreError,
  type BlobObjectUploadPartBody,
  blobObjectChunkToStream,
} from "./blobObjectStore";

interface MultipartUploadState {
  readonly key: string;
  readonly parts: Map<number, { readonly bytes: Uint8Array } & BlobObjectPart>;
  readonly uploadId: string;
}

interface SignedUploadGrant {
  readonly byteLength: number;
  readonly contentMd5: string;
  readonly expiresAtMs: number;
  readonly key: string;
  readonly partNumber: number;
  readonly uploadId: string;
}

interface SignedDownloadGrant {
  readonly expiresAtMs: number;
  readonly key: string;
}

export interface SignedMemoryBlobObjectStore extends BlobObjectStore {
  readonly createDownloadUrl: NonNullable<BlobObjectStore["createDownloadUrl"]>;
  readonly handleSignedRequest: (request: Request) => Promise<Response>;
  /** Direct in-process part writer for unit tests that seed multipart state without HTTP. */
  readonly uploadPart: (input: {
    readonly body: BlobObjectUploadPartBody;
    readonly key: string;
    readonly partNumber: number;
    readonly uploadId: string;
  }) => Promise<BlobObjectPart>;
}

const MAX_S3_PART_NUMBER = 10_000;
const DEFAULT_SIGNED_MEMORY_ORIGIN = "http://blob-storage.local";

const CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-headers": "content-type, content-md5",
  "access-control-allow-methods": "GET, HEAD, PUT, OPTIONS",
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "ETag, Content-Length",
  "access-control-max-age": "86400",
};

function withCors(headers: Record<string, string> = {}): Headers {
  return new Headers({ ...CORS_HEADERS, ...headers });
}

function md5Base64(bytes: Uint8Array): string {
  return createHash("md5").update(bytes).digest("base64");
}

function forbiddenResponse(): Response {
  return new Response("Forbidden", { status: 403, headers: withCors() });
}

function concatenateBytes(
  chunks: readonly Uint8Array[],
  byteLength = chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
): Uint8Array {
  const bytes = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function requireValidPartNumber(partNumber: number): void {
  if (
    !Number.isInteger(partNumber) ||
    partNumber < 1 ||
    partNumber > MAX_S3_PART_NUMBER
  ) {
    throw new BlobObjectStoreError(
      "Invalid multipart part number",
      "invalid_part",
    );
  }
}

function computePartEtag(partNumber: number, bytes: Uint8Array): string {
  return sha256Hex(
    concatenateBytes([new TextEncoder().encode(`${partNumber}\n`), bytes]),
  );
}

function requireUpload(
  uploads: ReadonlyMap<string, MultipartUploadState>,
  input: { readonly key: string; readonly uploadId: string },
): MultipartUploadState {
  const upload = uploads.get(input.uploadId);
  if (!upload || upload.key !== input.key) {
    throw new BlobObjectStoreError(
      "Multipart upload not found",
      "multipart_upload_not_found",
    );
  }
  return upload;
}

function createUploadPart(
  uploads: Map<string, MultipartUploadState>,
): SignedMemoryBlobObjectStore["uploadPart"] {
  return async ({ body, key, partNumber, uploadId }) => {
    requireValidPartNumber(partNumber);
    const bytes = body.bytes;
    if (bytes.byteLength === 0) {
      throw new BlobObjectStoreError(
        "Multipart upload part bytes are required",
        "invalid_part",
      );
    }
    if (bytes.byteLength !== body.byteLength) {
      throw new BlobObjectStoreError(
        "Multipart upload part byteLength mismatch",
        "invalid_part",
      );
    }
    if (sha256Hex(bytes) !== body.sha256) {
      throw new BlobObjectStoreError(
        "Multipart upload part sha256 mismatch",
        "invalid_part",
      );
    }
    const upload = requireUpload(uploads, { key, uploadId });
    const part: { readonly bytes: Uint8Array } & BlobObjectPart = {
      byteLength: bytes.byteLength,
      bytes,
      etag: computePartEtag(partNumber, bytes),
      partNumber,
    };
    upload.parts.set(partNumber, part);
    return {
      byteLength: part.byteLength,
      etag: part.etag,
      partNumber: part.partNumber,
    };
  };
}

function createCompleteMultipartUpload(
  objects: Map<string, Uint8Array>,
  uploadIdsByKey: Map<string, string>,
  uploads: Map<string, MultipartUploadState>,
): BlobObjectStore["completeMultipartUpload"] {
  return async ({ key, observe, parts, uploadId }) => {
    const upload = requireUpload(uploads, { key, uploadId });
    if (parts.length === 0) {
      throw new BlobObjectStoreError(
        "Multipart upload requires at least one part",
        "invalid_part",
      );
    }
    const seenPartNumbers = new Set<number>();
    const storedParts = [...parts]
      .sort((left, right) => left.partNumber - right.partNumber)
      .map((part) => {
        requireValidPartNumber(part.partNumber);
        if (seenPartNumbers.has(part.partNumber)) {
          throw new BlobObjectStoreError(
            "Multipart upload contains duplicate parts",
            "invalid_part",
          );
        }
        seenPartNumbers.add(part.partNumber);
        const storedPart = upload.parts.get(part.partNumber);
        if (!storedPart || storedPart.etag !== part.etag) {
          throw new BlobObjectStoreError(
            "Multipart upload part not found",
            "invalid_part",
          );
        }
        return storedPart.bytes;
      });
    const bytes = concatenateBytes(storedParts);
    observe?.(bytes);
    objects.set(key, bytes);
    uploads.delete(uploadId);
    uploadIdsByKey.delete(key);
    return { byteLength: bytes.byteLength, sha256: sha256Hex(bytes) };
  };
}

function pruneExpiredGrants<T extends { readonly expiresAtMs: number }>(
  grants: Map<string, T>,
  now: number,
): void {
  for (const [token, grant] of grants) {
    if (now >= grant.expiresAtMs) grants.delete(token);
  }
}

function validateUploadPartBytes(
  request: Request,
  bytes: Uint8Array,
  grant: SignedUploadGrant,
): Response | null {
  if (bytes.byteLength !== grant.byteLength) {
    return new Response("Content-Length mismatch", {
      status: 400,
      headers: withCors(),
    });
  }
  const headerMd5 = request.headers.get("content-md5");
  if (headerMd5 !== grant.contentMd5 || md5Base64(bytes) !== grant.contentMd5) {
    return new Response("BadDigest", { status: 400, headers: withCors() });
  }
  return null;
}

async function handleUploadPartRequest(
  uploadPart: SignedMemoryBlobObjectStore["uploadPart"],
  uploadGrants: ReadonlyMap<string, SignedUploadGrant>,
  request: Request,
  token: string,
): Promise<Response> {
  const grant = uploadGrants.get(token);
  if (!grant || Date.now() >= grant.expiresAtMs) return forbiddenResponse();
  const bytes = new Uint8Array(await request.arrayBuffer());
  const validationError = validateUploadPartBytes(request, bytes, grant);
  if (validationError) return validationError;
  try {
    const part = await uploadPart({
      body: { byteLength: bytes.byteLength, bytes, sha256: sha256Hex(bytes) },
      key: grant.key,
      partNumber: grant.partNumber,
      uploadId: grant.uploadId,
    });
    return new Response(null, {
      status: 200,
      headers: withCors({ etag: part.etag }),
    });
  } catch (error) {
    if (error instanceof BlobObjectStoreError) {
      const status = error.code === "multipart_upload_not_found" ? 404 : 400;
      return new Response(error.message, { status, headers: withCors() });
    }
    throw error;
  }
}

function handleDownloadRequest(
  objects: ReadonlyMap<string, Uint8Array>,
  downloadGrants: ReadonlyMap<string, SignedDownloadGrant>,
  token: string,
): Response {
  const grant = downloadGrants.get(token);
  if (!grant || Date.now() >= grant.expiresAtMs) return forbiddenResponse();
  const object = objects.get(grant.key);
  if (object === undefined) {
    return new Response("Not Found", { status: 404, headers: withCors() });
  }
  const copy = new Uint8Array(new ArrayBuffer(object.byteLength));
  copy.set(object);
  return new Response(copy, {
    status: 200,
    headers: withCors({
      "cache-control": "no-store",
      "content-length": String(copy.byteLength),
      "content-type": "application/octet-stream",
    }),
  });
}

function createSignedRequestHandler(input: {
  readonly downloadGrants: ReadonlyMap<string, SignedDownloadGrant>;
  readonly objects: ReadonlyMap<string, Uint8Array>;
  readonly uploadGrants: ReadonlyMap<string, SignedUploadGrant>;
  readonly uploadPart: SignedMemoryBlobObjectStore["uploadPart"];
}): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: withCors() });
    }
    const url = new URL(request.url);
    const token = url.searchParams.get("token");
    if (!token) return forbiddenResponse();
    if (request.method === "PUT" && url.pathname === "/upload-part") {
      return handleUploadPartRequest(
        input.uploadPart,
        input.uploadGrants,
        request,
        token,
      );
    }
    if (request.method === "GET" && url.pathname === "/download") {
      return handleDownloadRequest(input.objects, input.downloadGrants, token);
    }
    return new Response("Not Found", { status: 404, headers: withCors() });
  };
}

/**
 * In-memory blob store backed by synthetic signed URLs for in-process test
 * harnesses (MSW and API unit tests), so tests exercise the same direct upload
 * and download paths as S3/R2 without opening a TCP port.
 */
export function createSignedMemoryBlobObjectStore(
  options: { readonly origin?: string } = {},
): SignedMemoryBlobObjectStore {
  const origin = (options.origin ?? DEFAULT_SIGNED_MEMORY_ORIGIN).replace(
    /\/+$/u,
    "",
  );
  const objects = new Map<string, Uint8Array>();
  const uploadIdsByKey = new Map<string, string>();
  const uploads = new Map<string, MultipartUploadState>();
  const uploadGrants = new Map<string, SignedUploadGrant>();
  const downloadGrants = new Map<string, SignedDownloadGrant>();
  const uploadPart = createUploadPart(uploads);

  return {
    async abortMultipartUpload({ key, uploadId }) {
      const upload = uploads.get(uploadId);
      if (upload?.key === key) {
        uploads.delete(uploadId);
        uploadIdsByKey.delete(key);
      }
    },
    completeMultipartUpload: createCompleteMultipartUpload(
      objects,
      uploadIdsByKey,
      uploads,
    ),
    async createMultipartUpload({ key }) {
      if (uploadIdsByKey.has(key)) {
        throw new BlobObjectStoreError(
          "Multipart upload already exists",
          "upload_conflict",
        );
      }
      const uploadId = crypto.randomUUID();
      uploadIdsByKey.set(key, uploadId);
      uploads.set(uploadId, { key, parts: new Map(), uploadId });
      return { uploadId };
    },
    async deleteObject(key) {
      objects.delete(key);
    },
    async getObjectStream(key) {
      const object = objects.get(key);
      return object === undefined
        ? null
        : blobObjectChunkToStream(object.slice());
    },
    async listParts(input) {
      const upload = requireUpload(uploads, input);
      return [...upload.parts.values()]
        .map(({ byteLength, etag, partNumber }) => ({
          byteLength,
          etag,
          partNumber,
        }))
        .sort((left, right) => left.partNumber - right.partNumber);
    },
    uploadPart,

    async createDownloadUrl({ expiresIn, key }) {
      const now = Date.now();
      pruneExpiredGrants(downloadGrants, now);
      const token = crypto.randomUUID();
      const expiresAtMs = now + expiresIn * 1000;
      downloadGrants.set(token, { expiresAtMs, key });
      return {
        expiresAt: new Date(expiresAtMs).toISOString(),
        url: `${origin}/download?token=${encodeURIComponent(token)}`,
      };
    },

    async createUploadPartUrl(input) {
      const now = Date.now();
      pruneExpiredGrants(uploadGrants, now);
      const token = crypto.randomUUID();
      const expiresAtMs = now + input.expiresIn * 1000;
      uploadGrants.set(token, { ...input, expiresAtMs });
      return {
        expiresAt: new Date(expiresAtMs).toISOString(),
        url: `${origin}/upload-part?token=${encodeURIComponent(token)}`,
      };
    },

    handleSignedRequest: createSignedRequestHandler({
      downloadGrants,
      objects,
      uploadGrants,
      uploadPart,
    }),
  };
}
