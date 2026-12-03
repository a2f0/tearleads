import { createHash } from "node:crypto";
import { sha256Hex } from "../utils/sha256";
import {
  type BlobObjectStore,
  BlobObjectStoreError,
  createMemoryBlobObjectStore,
} from "./blobObjectStore";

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
  readonly createUploadPartUrl: NonNullable<
    BlobObjectStore["createUploadPartUrl"]
  >;
  readonly handleSignedRequest: (request: Request) => Promise<Response>;
}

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

async function readStreamBytes(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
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
  memory: ReturnType<typeof createMemoryBlobObjectStore>,
  uploadGrants: ReadonlyMap<string, SignedUploadGrant>,
  request: Request,
  token: string,
): Promise<Response> {
  const grant = uploadGrants.get(token);
  if (!grant || Date.now() >= grant.expiresAtMs) {
    return forbiddenResponse();
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  const validationError = validateUploadPartBytes(request, bytes, grant);
  if (validationError) {
    return validationError;
  }
  try {
    const part = await memory.uploadPart({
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

async function handleDownloadRequest(
  memory: ReturnType<typeof createMemoryBlobObjectStore>,
  downloadGrants: ReadonlyMap<string, SignedDownloadGrant>,
  token: string,
): Promise<Response> {
  const grant = downloadGrants.get(token);
  if (!grant || Date.now() >= grant.expiresAtMs) {
    return forbiddenResponse();
  }
  const stream = await memory.getObjectStream(grant.key);
  if (stream === null) {
    return new Response("Not Found", { status: 404, headers: withCors() });
  }
  const bytes = await readStreamBytes(stream);
  return new Response(bytes, {
    status: 200,
    headers: withCors({
      "cache-control": "no-store",
      "content-length": String(bytes.byteLength),
      "content-type": "application/octet-stream",
    }),
  });
}

function pruneExpiredGrants<T extends { readonly expiresAtMs: number }>(
  grants: Map<string, T>,
  now: number,
): void {
  for (const [token, grant] of grants) {
    if (now >= grant.expiresAtMs) {
      grants.delete(token);
    }
  }
}

/**
 * In-memory blob store backed by synthetic signed URLs for in-process test
 * harnesses (such as MSW), so tests exercise the same direct-to-storage upload
 * and download paths as S3/R2 without opening a TCP port.
 */
export function createSignedMemoryBlobObjectStore(
  options: { readonly origin?: string } = {},
): SignedMemoryBlobObjectStore {
  const origin = (options.origin ?? DEFAULT_SIGNED_MEMORY_ORIGIN).replace(
    /\/+$/u,
    "",
  );
  const memory = createMemoryBlobObjectStore();
  const uploadGrants = new Map<string, SignedUploadGrant>();
  const downloadGrants = new Map<string, SignedDownloadGrant>();

  return {
    abortMultipartUpload: memory.abortMultipartUpload,
    completeMultipartUpload: memory.completeMultipartUpload,
    createMultipartUpload: memory.createMultipartUpload,
    deleteObject: memory.deleteObject,
    getObjectStream: memory.getObjectStream,
    listParts: memory.listParts,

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

    async handleSignedRequest(request: Request): Promise<Response> {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: withCors() });
      }
      const url = new URL(request.url);
      const token = url.searchParams.get("token");
      if (!token) {
        return forbiddenResponse();
      }
      if (request.method === "PUT" && url.pathname === "/upload-part") {
        return handleUploadPartRequest(memory, uploadGrants, request, token);
      }
      if (request.method === "GET" && url.pathname === "/download") {
        return handleDownloadRequest(memory, downloadGrants, token);
      }
      return new Response("Not Found", { status: 404, headers: withCors() });
    },
  };
}
