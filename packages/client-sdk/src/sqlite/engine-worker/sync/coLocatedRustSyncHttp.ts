import type { EngineWasmSyncHttpHeader } from "@tearleads/core/engine-wasm";

export const MAX_SYNC_HTTP_BODY_BYTES = 16 * 1024 * 1024;
export const MAX_SYNC_HTTP_BLOB_BODY_BYTES = 64 * 1024 * 1024;
export const DEFAULT_SYNC_HTTP_TIMEOUT_MS = 30_000;

export type EngineHttpMetricEvent =
  | {
      readonly method: string;
      readonly phase: "start";
      readonly requestId: number;
      readonly url: string;
    }
  | {
      readonly method: string;
      readonly outcome: "succeeded" | "failed" | "cancelled";
      readonly phase: "finish";
      readonly requestId: number;
      readonly serverTiming?: string;
      readonly status?: number;
      readonly url: string;
    };

export function isEngineHttpMetricEvent(
  value: unknown,
): value is EngineHttpMetricEvent {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const phase = Reflect.get(value, "phase");
  const requestId = Reflect.get(value, "requestId");
  const method = Reflect.get(value, "method");
  const url = Reflect.get(value, "url");
  if (
    typeof requestId !== "number" ||
    !Number.isFinite(requestId) ||
    typeof method !== "string" ||
    typeof url !== "string"
  ) {
    return false;
  }
  if (phase === "start") {
    return true;
  }
  if (phase === "finish") {
    const outcome = Reflect.get(value, "outcome");
    const status = Reflect.get(value, "status");
    const serverTiming = Reflect.get(value, "serverTiming");
    return (
      (outcome === "succeeded" ||
        outcome === "failed" ||
        outcome === "cancelled") &&
      (status === undefined ||
        (typeof status === "number" && Number.isFinite(status))) &&
      (serverTiming === undefined || typeof serverTiming === "string")
    );
  }
  return false;
}

function emitHttpMetricSafely(
  listener: ((event: EngineHttpMetricEvent) => void) | undefined,
  event: EngineHttpMetricEvent,
): void {
  if (!listener) return;
  try {
    listener(event);
  } catch {
    // Telemetry listeners must never disrupt HTTP sync delivery.
  }
}

export type SyncHttpFetchOutcome =
  | {
      readonly body: Uint8Array;
      readonly headers: EngineWasmSyncHttpHeader[];
      readonly ok: true;
      readonly status: number;
    }
  | {
      readonly message: string;
      readonly ok: false;
      /** A response arrived but broke a host limit, so a retry cannot help. */
      readonly responseRejected: boolean;
    };

class SyncHttpResponseRejectedError extends Error {
  override readonly name = "SyncHttpResponseRejectedError";
}

export async function executeBoundedSyncHttpFetch(input: {
  readonly clearTimeoutImpl: (id: ReturnType<typeof setTimeout>) => void;
  readonly controller: AbortController;
  readonly fetchImpl: (url: string, init?: RequestInit) => Promise<Response>;
  readonly httpTimeoutMs: number;
  readonly init: RequestInit;
  readonly maxBodyBytes: number;
  readonly onHttpMetric: ((event: EngineHttpMetricEvent) => void) | undefined;
  readonly requestId: number;
  readonly setTimeoutImpl: (
    callback: () => void,
    delayMs: number,
  ) => ReturnType<typeof setTimeout>;
  readonly url: string;
}): Promise<SyncHttpFetchOutcome> {
  const method = (input.init.method ?? "GET").toUpperCase();
  emitHttpMetricSafely(input.onHttpMetric, {
    method,
    phase: "start",
    requestId: input.requestId,
    url: input.url,
  });
  let timedOut = false;
  const timeoutHandle = input.setTimeoutImpl(() => {
    timedOut = true;
    input.controller.abort();
  }, input.httpTimeoutMs);
  let metricFinished = false;
  const finishMetric = (
    outcome: "succeeded" | "failed" | "cancelled",
    response?: Response,
  ) => {
    if (metricFinished) return;
    metricFinished = true;
    const serverTiming = response?.headers.get("server-timing") ?? undefined;
    emitHttpMetricSafely(input.onHttpMetric, {
      method,
      outcome,
      phase: "finish",
      requestId: input.requestId,
      ...(serverTiming ? { serverTiming } : {}),
      ...(response ? { status: response.status } : {}),
      url: input.url,
    });
  };
  try {
    const response = await input.fetchImpl(input.url, input.init);
    const rawBody = await readBoundedResponseBody(response, input.maxBodyBytes);
    input.clearTimeoutImpl(timeoutHandle);
    finishMetric(
      response.status >= 200 && response.status < 400 ? "succeeded" : "failed",
      response,
    );
    return {
      body: rawBody,
      headers: extractHeaders(response.headers),
      ok: true,
      status: response.status,
    };
  } catch (error: unknown) {
    input.clearTimeoutImpl(timeoutHandle);
    finishMetric(
      input.controller.signal.aborted && !timedOut ? "cancelled" : "failed",
    );
    const responseRejected = error instanceof SyncHttpResponseRejectedError;
    const message =
      timedOut && !responseRejected
        ? `HTTP request timed out after ${input.httpTimeoutMs}ms`
        : error instanceof Error && error.message.length > 0
          ? error.message
          : String(error);
    return {
      message,
      ok: false,
      responseRejected,
    };
  }
}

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

function extractHeaders(headers: Headers): EngineWasmSyncHttpHeader[] {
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
  throw new SyncHttpResponseRejectedError(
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
        // Best effort: a failed cancel must not replace the rejection.
        await reader.cancel().catch(() => undefined);
        throw new SyncHttpResponseRejectedError(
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

async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  await assertDeclaredContentLength(response, maxBytes);
  if (response.body) {
    return readStreamBounded(response.body, maxBytes);
  }
  const raw = new Uint8Array(await response.arrayBuffer());
  if (raw.byteLength > maxBytes) {
    throw new SyncHttpResponseRejectedError(
      `HTTP response body (${raw.byteLength} bytes) exceeds ${maxBytes}-byte limit`,
    );
  }
  return raw;
}
