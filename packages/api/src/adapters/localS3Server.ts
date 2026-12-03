import { createHash } from "node:crypto";

/**
 * In-process S3/R2 path-style HTTP server for local development and tests.
 * Supports multipart uploads, presigned part PUTs with Content-MD5 and
 * X-Amz-Date/X-Amz-Expires validation, object reads and deletes, and CORS so
 * browser clients can upload and download directly against loopback storage.
 */
export interface LocalS3Server {
  readonly endpoint: string;
  readonly requests: () => readonly string[];
  readonly objects: () => ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
  readonly stop: () => void;
}

export interface StartLocalS3ServerOptions {
  /** Unref the listener so test/CLI processes do not hang on exit. */
  readonly unref?: boolean;
}

interface MultipartUpload {
  readonly key: string;
  readonly parts: Map<
    number,
    { readonly bytes: Uint8Array<ArrayBuffer>; readonly etag: string }
  >;
}

const CORS_HEADERS: Readonly<Record<string, string>> = {
  "access-control-allow-headers": "content-type, content-md5",
  "access-control-allow-methods": "GET, HEAD, PUT, POST, DELETE, OPTIONS",
  "access-control-allow-origin": "*",
  "access-control-expose-headers": "ETag, Content-Length",
  "access-control-max-age": "86400",
};

function withCors(headers: Record<string, string> = {}): Headers {
  return new Headers({ ...CORS_HEADERS, ...headers });
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function xml(body: string, status = 200): Response {
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n${body}`, {
    status,
    headers: withCors({ "content-type": "application/xml" }),
  });
}

function s3Error(code: string, status: number): Response {
  return xml(
    `<Error><Code>${code}</Code><Message>${code}</Message></Error>`,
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

function parseBucketAndKey(pathname: string): {
  readonly bucket: string;
  readonly key: string;
} {
  const [, bucket = "local", ...keyParts] = pathname.split("/");
  return {
    bucket: decodeURIComponent(bucket),
    key: decodeURIComponent(keyParts.join("/")),
  };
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
): Promise<Response> {
  if (hasUnsupportedChecksumHeaders(request.headers)) {
    return s3Error("NotImplemented", 501);
  }
  const partNumber = Number(params.get("partNumber"));
  if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > 10_000) {
    return s3Error("InvalidArgument", 400);
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  const declaredLength = request.headers.get("content-length");
  if (declaredLength !== null && Number(declaredLength) !== bytes.byteLength) {
    return s3Error("IncompleteBody", 400);
  }
  if (
    request.headers.get("content-md5") !==
    createHash("md5").update(bytes).digest("base64")
  ) {
    return s3Error("BadDigest", 400);
  }
  const etag = etagOf(bytes);
  upload.parts.set(partNumber, { bytes, etag });
  return new Response(null, {
    status: 200,
    headers: withCors({ etag }),
  });
}

async function handleCompleteMultipart(
  request: Request,
  upload: MultipartUpload,
  uploadId: string,
  bucket: string,
  origin: string,
  objects: Map<string, Uint8Array<ArrayBuffer>>,
  uploads: Map<string, MultipartUpload>,
): Promise<Response> {
  const requestedParts = parseCompleteParts(await request.text());
  if (requestedParts.length === 0) {
    return s3Error("InvalidPart", 400);
  }
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  for (const requested of requestedParts) {
    const stored = upload.parts.get(requested.partNumber);
    if (
      !stored ||
      (requested.etag !== null && stored.etag !== requested.etag)
    ) {
      return s3Error("InvalidPart", 400);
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
  objects.set(upload.key, assembled);
  uploads.delete(uploadId);
  return xml(
    `<CompleteMultipartUploadResult><Location>${escapeXml(`${origin}/${bucket}/${upload.key}`)}</Location><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(upload.key)}</Key><ETag>${etagOf(assembled)}</ETag></CompleteMultipartUploadResult>`,
  );
}

function handleListParts(
  upload: MultipartUpload,
  uploadId: string,
  bucket: string,
): Response {
  const parts = [...upload.parts.entries()]
    .sort(([left], [right]) => left - right)
    .map(
      ([number, part]) =>
        `<Part><PartNumber>${number}</PartNumber><ETag>${part.etag}</ETag><Size>${part.bytes.byteLength}</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Part>`,
    );
  return xml(
    `<ListPartsResult><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(upload.key)}</Key><UploadId>${escapeXml(uploadId)}</UploadId><IsTruncated>false</IsTruncated>${parts.join("")}</ListPartsResult>`,
  );
}

function handleObjectRequest(
  request: Request,
  key: string,
  params: URLSearchParams,
  objects: Map<string, Uint8Array<ArrayBuffer>>,
): Response {
  if (request.method === "DELETE") {
    objects.delete(key);
    return new Response(null, { status: 204, headers: withCors() });
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return s3Error("NotImplemented", 501);
  }
  const object = objects.get(key);
  if (!object) {
    return s3Error("NoSuchKey", 404);
  }
  const responseHeaders: Record<string, string> = {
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
    headers: withCors(responseHeaders),
  });
}

async function handleMultipartUploadRequest(input: {
  readonly bucket: string;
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
    return s3Error("NoSuchUpload", 404);
  }
  if (input.request.method === "PUT") {
    return handleUploadPart(input.request, upload, input.params);
  }
  if (input.request.method === "GET") {
    return handleListParts(upload, input.uploadId, input.bucket);
  }
  if (input.request.method === "POST") {
    return handleCompleteMultipart(
      input.request,
      upload,
      input.uploadId,
      input.bucket,
      input.origin,
      input.objects,
      input.uploads,
    );
  }
  if (input.request.method === "DELETE") {
    input.uploads.delete(input.uploadId);
    return new Response(null, { status: 204, headers: withCors() });
  }
  return s3Error("NotImplemented", 501);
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

function createLocalS3Handler(): {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly objects: () => ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
  readonly requests: () => readonly string[];
} {
  const requests: string[] = [];
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const uploads = new Map<string, MultipartUpload>();
  let nextUpload = 1;

  async function fetch(request: Request): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: withCors() });
    }
    const url = new URL(request.url);
    const { bucket, key } = parseBucketAndKey(url.pathname);
    const params = url.searchParams;
    recordRequest(requests, request.method, url);
    if (isPresignedExpired(params)) {
      return s3Error("AccessDenied", 403);
    }
    if (request.method === "POST" && params.has("uploads")) {
      const uploadId = `upload-${nextUpload++}`;
      uploads.set(uploadId, { key, parts: new Map() });
      return xml(
        `<InitiateMultipartUploadResult><Bucket>${escapeXml(bucket)}</Bucket><Key>${escapeXml(key)}</Key><UploadId>${escapeXml(uploadId)}</UploadId></InitiateMultipartUploadResult>`,
      );
    }
    const uploadId = params.get("uploadId");
    if (uploadId !== null) {
      return handleMultipartUploadRequest({
        bucket,
        key,
        objects,
        origin: url.origin,
        params,
        request,
        uploadId,
        uploads,
      });
    }
    return handleObjectRequest(request, key, params, objects);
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
  const handler = createLocalS3Handler();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: handler.fetch,
  });
  if (options.unref) {
    server.unref();
  }
  return {
    endpoint: `http://127.0.0.1:${server.port}`,
    requests: handler.requests,
    objects: handler.objects,
    stop: () => {
      server.stop(true);
    },
  };
}
