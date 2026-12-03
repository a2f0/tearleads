import { createHash } from "node:crypto";
import type { ApiCorsOrigins } from "../corsOrigins";

/**
 * In-process S3/R2 path-style HTTP server for local development and tests.
 * Supports multipart uploads, presigned part PUTs with Content-MD5 and
 * X-Amz-Date/X-Amz-Expires validation, object reads and deletes, and CORS so
 * local browser/WebView clients can upload and download directly.
 */
export interface LocalS3Server {
  readonly endpoint: string;
  readonly hostname: string;
  readonly objects: () => ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
  readonly port: number;
  readonly requests: () => readonly string[];
  readonly stop: () => void;
}

export type LocalS3CorsPolicy = ApiCorsOrigins | "local";

export interface StartLocalS3ServerOptions {
  /** CORS allowlist; defaults to local dev origins so arbitrary web pages cannot access the store. */
  readonly corsOrigins?: LocalS3CorsPolicy | undefined;
  /** Additional allowed browser origin (e.g. from BLOB_OBJECT_STORE_LOCAL_PUBLIC_ENDPOINT). */
  readonly extraAllowedOrigin?: string | undefined;
  /** Bind hostname; defaults to 127.0.0.1. */
  readonly hostname?: string | undefined;
  /** Bind port; defaults to 0 (ephemeral). */
  readonly port?: number | undefined;
  /** Record request summaries in `requests()`; opt-in so long-running dev servers do not accumulate unbounded history. */
  readonly recordRequests?: boolean | undefined;
  /** Unref the listener so test/CLI processes do not hang on exit. */
  readonly unref?: boolean | undefined;
}

interface MultipartUpload {
  readonly key: string;
  readonly parts: Map<
    number,
    { readonly bytes: Uint8Array<ArrayBuffer>; readonly etag: string }
  >;
}

const LOCAL_DEV_ORIGIN_PATTERN =
  /^(?:https?:\/\/(?:127\.0\.0\.1|localhost|10\.0\.2\.2)(?::\d+)?|capacitor:\/\/localhost|views:\/\/[^/]+)$/u;

const BASE_CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-headers": "content-type, content-md5",
  "access-control-allow-methods": "GET, HEAD, PUT, POST, DELETE, OPTIONS",
  "access-control-expose-headers": "ETag, Content-Length",
  "access-control-max-age": "86400",
};

function resolveCorsHeaders(
  request: Request,
  policy: LocalS3CorsPolicy,
  extraAllowedOrigin?: string,
): Record<string, string> {
  if (policy === "*") {
    return { ...BASE_CORS_HEADERS, "access-control-allow-origin": "*" };
  }
  const origin = request.headers.get("origin");
  if (origin === null) {
    return { ...BASE_CORS_HEADERS };
  }
  const allowed =
    policy === "local"
      ? LOCAL_DEV_ORIGIN_PATTERN.test(origin) ||
        (extraAllowedOrigin !== undefined && origin === extraAllowedOrigin)
      : policy.includes(origin);
  if (!allowed) {
    return { vary: "Origin" };
  }
  return {
    ...BASE_CORS_HEADERS,
    "access-control-allow-origin": origin,
    vary: "Origin",
  };
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function xml(
  body: string,
  corsHeaders: Record<string, string>,
  status = 200,
): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, {
    status,
    headers: new Headers({
      ...corsHeaders,
      "content-type": "application/xml",
    }),
  });
}

function s3Error(
  code: string,
  status: number,
  corsHeaders: Record<string, string>,
): Response {
  return xml(
    `<Error><Code>${code}</Code><Message>${code}</Message></Error>`,
    corsHeaders,
    status,
  );
}

function etagOf(bytes: Uint8Array): string {
  const hex = createHash("sha256").update(bytes).digest("hex");
  return `"${hex.slice(0, 32)}"`;
}

function parseAmzDateMs(value: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u.exec(value);
  if (!match) {
    return null;
  }
  const [, year, month, day, hour, minute, second] = match;
  const timestamp = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second),
  );
  return Number.isFinite(timestamp) ? timestamp : null;
}

function isPresignedExpired(params: URLSearchParams): boolean {
  const amzDate = params.get("X-Amz-Date");
  const amzExpires = params.get("X-Amz-Expires");
  if (amzDate === null || amzExpires === null) {
    return false;
  }
  const signedAtMs = parseAmzDateMs(amzDate);
  const expiresSeconds = Number(amzExpires);
  if (
    signedAtMs === null ||
    !Number.isFinite(expiresSeconds) ||
    expiresSeconds < 0
  ) {
    return true;
  }
  return Date.now() >= signedAtMs + expiresSeconds * 1000;
}

function parseCompleteParts(
  body: string,
): { readonly etag: string | null; readonly partNumber: number }[] {
  const parts: { readonly etag: string | null; readonly partNumber: number }[] =
    [];
  for (const match of body.matchAll(/<Part>([\s\S]*?)<\/Part>/gu)) {
    const block = match[1] ?? "";
    const partMatch = /<PartNumber>(\d+)<\/PartNumber>/u.exec(block);
    if (!partMatch) continue;
    const etagMatch = /<ETag>([^<]+)<\/ETag>/u.exec(block);
    parts.push({
      etag: etagMatch?.[1]?.replaceAll("&quot;", '"').trim() ?? null,
      partNumber: Number(partMatch[1]),
    });
  }
  return parts;
}

function parseBucketAndKey(
  pathname: string,
): { readonly bucket: string; readonly key: string } | null {
  const [, rawBucket = "local", ...keyParts] = pathname.split("/");
  try {
    return {
      bucket: decodeURIComponent(rawBucket),
      key: decodeURIComponent(keyParts.join("/")),
    };
  } catch {
    return null;
  }
}

function hasUnsupportedChecksumHeaders(headers: Headers): boolean {
  for (const name of headers.keys()) {
    if (
      name.startsWith("x-amz-checksum-") ||
      name === "x-amz-sdk-checksum-algorithm"
    ) {
      return true;
    }
  }
  return false;
}

async function handleUploadPart(
  request: Request,
  upload: MultipartUpload,
  params: URLSearchParams,
  corsHeaders: Record<string, string>,
): Promise<Response> {
  if (hasUnsupportedChecksumHeaders(request.headers)) {
    return s3Error("NotImplemented", 501, corsHeaders);
  }
  const partNumber = Number(params.get("partNumber"));
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
    return s3Error("InvalidArgument", 400, corsHeaders);
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) !== bytes.byteLength) {
    return s3Error("IncompleteBody", 400, corsHeaders);
  }
  if (
    request.headers.get("content-md5") !==
    createHash("md5").update(bytes).digest("base64")
  ) {
    return s3Error("BadDigest", 400, corsHeaders);
  }
  const etag = etagOf(bytes);
  upload.parts.set(partNumber, { bytes, etag });
  return new Response(null, {
    status: 200,
    headers: new Headers({ ...corsHeaders, etag }),
  });
}

async function handleCompleteMultipart(input: {
  readonly bucket: string;
  readonly corsHeaders: Record<string, string>;
  readonly objects: Map<string, Uint8Array<ArrayBuffer>>;
  readonly origin: string;
  readonly request: Request;
  readonly upload: MultipartUpload;
  readonly uploadId: string;
  readonly uploads: Map<string, MultipartUpload>;
}): Promise<Response> {
  const requestedParts = parseCompleteParts(await input.request.text());
  if (requestedParts.length === 0) {
    return s3Error("InvalidPart", 400, input.corsHeaders);
  }
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (const requested of requestedParts) {
    const stored = input.upload.parts.get(requested.partNumber);
    if (!stored || !requested.etag || stored.etag !== requested.etag) {
      return s3Error("InvalidPart", 400, input.corsHeaders);
    }
    chunks.push(stored.bytes);
  }
  const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const assembled = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  for (const chunk of chunks) {
    assembled.set(chunk, offset);
    offset += chunk.byteLength;
  }
  input.objects.set(input.upload.key, assembled);
  input.uploads.delete(input.uploadId);
  return xml(
    `<CompleteMultipartUploadResult><Location>${escapeXml(`${input.origin}/${input.bucket}/${input.upload.key}`)}</Location><Bucket>${escapeXml(input.bucket)}</Bucket><Key>${escapeXml(input.upload.key)}</Key><ETag>${etagOf(assembled)}</ETag></CompleteMultipartUploadResult>`,
    input.corsHeaders,
  );
}

function handleListParts(
  upload: MultipartUpload,
  uploadId: string,
  bucket: string,
  corsHeaders: Record<string, string>,
): Response {
  const parts = [...upload.parts.entries()]
    .sort(([left], [right]) => left - right)
    .map(
      ([number, part]) =>
        `<Part><PartNumber>${number}</PartNumber><ETag>${part.etag}</ETag><Size>${part.bytes.byteLength}</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Part>`,
    );
  return xml(
    `<ListPartsResult><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(upload.key)}</Key><UploadId>${escapeXml(uploadId)}</UploadId><IsTruncated>false</IsTruncated>${parts.join("")}</ListPartsResult>`,
    corsHeaders,
  );
}

function handleObjectRequest(
  request: Request,
  key: string,
  params: URLSearchParams,
  objects: Map<string, Uint8Array<ArrayBuffer>>,
  corsHeaders: Record<string, string>,
): Response {
  if (request.method === "DELETE") {
    objects.delete(key);
    return new Response(null, {
      status: 204,
      headers: new Headers(corsHeaders),
    });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return s3Error("NotImplemented", 501, corsHeaders);
  }
  const object = objects.get(key);
  if (!object) {
    return s3Error("NoSuchKey", 404, corsHeaders);
  }
  const responseHeaders: Record<string, string> = {
    ...corsHeaders,
    "content-length": String(object.byteLength),
    "content-type":
      params.get("response-content-type") ?? "application/octet-stream",
    etag: etagOf(object),
  };
  const cacheControl = params.get("response-cache-control");
  if (cacheControl !== null) {
    responseHeaders["cache-control"] = cacheControl;
  }
  return new Response(request.method === "HEAD" ? null : object, {
    status: 200,
    headers: new Headers(responseHeaders),
  });
}

async function handleMultipartUploadRequest(input: {
  readonly bucket: string;
  readonly corsHeaders: Record<string, string>;
  readonly key: string;
  readonly objects: Map<string, Uint8Array<ArrayBuffer>>;
  readonly origin: string;
  readonly params: URLSearchParams;
  readonly request: Request;
  readonly uploadId: string;
  readonly uploads: Map<string, MultipartUpload>;
}): Promise<Response> {
  const upload = input.uploads.get(input.uploadId);
  if (!upload || upload.key !== input.key) {
    return s3Error("NoSuchUpload", 404, input.corsHeaders);
  }
  if (input.request.method === "PUT") {
    return handleUploadPart(
      input.request,
      upload,
      input.params,
      input.corsHeaders,
    );
  }
  if (input.request.method === "GET") {
    return handleListParts(
      upload,
      input.uploadId,
      input.bucket,
      input.corsHeaders,
    );
  }
  if (input.request.method === "POST") {
    return handleCompleteMultipart({
      bucket: input.bucket,
      corsHeaders: input.corsHeaders,
      objects: input.objects,
      origin: input.origin,
      request: input.request,
      upload,
      uploadId: input.uploadId,
      uploads: input.uploads,
    });
  }
  if (input.request.method === "DELETE") {
    input.uploads.delete(input.uploadId);
    return new Response(null, {
      status: 204,
      headers: new Headers(input.corsHeaders),
    });
  }
  return s3Error("NotImplemented", 501, input.corsHeaders);
}

function recordRequest(requests: string[], method: string, url: URL): void {
  const params = url.searchParams;
  const suffix = [
    params.has("uploads") ? "?uploads" : "",
    params.has("uploadId") ? "?uploadId" : "",
    params.has("partNumber") ? "&partNumber" : "",
  ].join("");
  requests.push(`${method} ${url.pathname}${suffix}`);
}

function createLocalS3Handler(options: {
  readonly corsOrigins: LocalS3CorsPolicy;
  readonly extraAllowedOrigin?: string | undefined;
  readonly recordRequests: boolean;
}): {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly objects: () => ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
  readonly requests: () => readonly string[];
} {
  const requests: string[] = [];
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const uploads = new Map<string, MultipartUpload>();
  let nextUpload = 1;

  async function fetch(request: Request): Promise<Response> {
    const corsHeaders = resolveCorsHeaders(
      request,
      options.corsOrigins,
      options.extraAllowedOrigin,
    );
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: new Headers(corsHeaders),
      });
    }
    const url = new URL(request.url);
    const parsed = parseBucketAndKey(url.pathname);
    if (!parsed) {
      return s3Error("InvalidURI", 400, corsHeaders);
    }
    const { bucket, key } = parsed;
    const params = url.searchParams;
    if (options.recordRequests) {
      recordRequest(requests, request.method, url);
    }
    if (isPresignedExpired(params)) {
      return s3Error("AccessDenied", 403, corsHeaders);
    }
    if (request.method === "POST" && params.has("uploads")) {
      const uploadId = `upload-${nextUpload++}`;
      uploads.set(uploadId, { key, parts: new Map() });
      return xml(
        `<InitiateMultipartUploadResult><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${escapeXml(uploadId)}</UploadId></InitiateMultipartUploadResult>`,
        corsHeaders,
      );
    }
    const uploadId = params.get("uploadId");
    if (uploadId !== null) {
      return handleMultipartUploadRequest({
        bucket,
        corsHeaders,
        key,
        objects,
        origin: url.origin,
        params,
        request,
        uploadId,
        uploads,
      });
    }
    return handleObjectRequest(request, key, params, objects, corsHeaders);
  }

  return {
    fetch,
    objects: () => objects,
    requests: () => requests,
  };
}

export function startLocalS3Server(
  options: StartLocalS3ServerOptions = {},
): LocalS3Server {
  if (typeof Bun === "undefined" || typeof Bun.serve !== "function") {
    throw new Error(
      "Local S3 blob object store requires Bun.serve; configure BLOB_OBJECT_STORE=s3 in deployed runtimes",
    );
  }
  const hostname = options.hostname ?? "127.0.0.1";
  const handler = createLocalS3Handler({
    corsOrigins: options.corsOrigins ?? "local",
    extraAllowedOrigin: options.extraAllowedOrigin,
    recordRequests: options.recordRequests ?? false,
  });
  const server = Bun.serve({
    port: options.port ?? 0,
    hostname,
    fetch: handler.fetch,
  });
  if (options.unref) {
    server.unref();
  }
  const port = server.port ?? 0;
  const connectHost = hostname === "0.0.0.0" ? "127.0.0.1" : hostname;
  return {
    endpoint: `http://${connectHost}:${port}`,
    hostname,
    objects: handler.objects,
    port,
    requests: handler.requests,
    stop: () => {
      server.stop(true);
    },
  };
}
