import type { EngineWasmSyncHttpHeader } from "@tearleads/core/engine-wasm";

export const MAX_SYNC_HTTP_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_SYNC_HTTP_BLOB_BODY_BYTES = 64 * 1024 * 1024;
export const DEFAULT_SYNC_HTTP_TIMEOUT_MS = 30_000;

export function maxSyncHttpBodyBytesForRequest(
  method: string,
  headers: ReadonlyArray<EngineWasmSyncHttpHeader>,
): number {
  if (method.toUpperCase() !== "GET") {
    return MAX_SYNC_HTTP_BODY_BYTES;
  }
  const wantsJson = headers.some(
    (h) =>
      h.name.toLowerCase() === "accept" &&
      h.value.toLowerCase().includes("application/json"),
  );
  return wantsJson ? MAX_SYNC_HTTP_BODY_BYTES : MAX_SYNC_HTTP_BLOB_BODY_BYTES;
}

export function extractHeaders(headers: Headers): EngineWasmSyncHttpHeader[] {
  const out: EngineWasmSyncHttpHeader[] = [];
  headers.forEach((value, name) => {
    out.push({ name, value });
  });
  return out;
}

async function assertDeclaredContentLength(
  response: Response,
  maxBytes: number,
): Promise<void> {
  const declaredHeader = response.headers.get("content-length");
  if (declaredHeader === null) {
    return;
  }
  const declared = Number(declaredHeader);
  if (!Number.isFinite(declared) || declared <= maxBytes) {
    return;
  }
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort stream cancel.
  }
  throw new Error(
    `HTTP response content-length (${declared} bytes) exceeds ${maxBytes}-byte limit`,
  );
}

async function readStreamBounded(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
): Promise<Uint8Array> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        throw new Error(
          `HTTP response body (${totalBytes} bytes) exceeds ${maxBytes}-byte limit`,
        );
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  await assertDeclaredContentLength(response, maxBytes);
  if (response.body) {
    return readStreamBounded(response.body, maxBytes);
  }
  const raw = new Uint8Array(await response.arrayBuffer());
  if (raw.byteLength > maxBytes) {
    throw new Error(
      `HTTP response body (${raw.byteLength} bytes) exceeds ${maxBytes}-byte limit`,
    );
  }
  return raw;
}
