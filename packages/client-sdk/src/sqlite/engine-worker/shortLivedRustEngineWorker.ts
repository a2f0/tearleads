import { DEFAULT_RUST_COMMAND_TIMEOUT_MS } from "./coLocatedRustCoordinatorTypes";
import {
  type CoLocatedRustDedicatedWorker,
  type CoLocatedRustWorkerRequest,
  type CoLocatedRustWorkerResultPayload,
  describeBrokenWorker,
  isCoLocatedRustWorkerResponse,
  transferableBuffer,
  zeroFrame,
} from "./coLocatedRustWorkerProtocol";

export const DEFAULT_RUST_ENGINE_WORKER_URL = "/engine-worker.js";

export type RustEngineWorkerConstructor = new (
  scriptURL: string | URL,
  options?: WorkerOptions,
) => CoLocatedRustDedicatedWorker;

export interface ShortLivedRustEngineWorkerOptions {
  readonly commandTimeoutMs?: number | undefined;
  readonly workerConstructor?: RustEngineWorkerConstructor | undefined;
  readonly workerUrl?: string | URL | undefined;
}

export function resolveWorkerConstructor(
  workerConstructor?: RustEngineWorkerConstructor,
): RustEngineWorkerConstructor {
  const ResolvedWorker =
    workerConstructor ?? (typeof Worker === "function" ? Worker : undefined);
  if (!ResolvedWorker) {
    throw new Error(
      "Dedicated Worker API is unavailable; pass workerConstructor in options.",
    );
  }
  return ResolvedWorker;
}

/**
 * Starts an engine worker for one request that needs no open database, and
 * terminates it once it has answered, failed, or taken too long.
 */
export async function askShortLivedRustEngineWorker(
  options: ShortLivedRustEngineWorkerOptions,
  request: CoLocatedRustWorkerRequest,
  description: string,
): Promise<CoLocatedRustWorkerResultPayload> {
  const ResolvedWorker = resolveWorkerConstructor(options.workerConstructor);
  const timeoutMs = options.commandTimeoutMs ?? DEFAULT_RUST_COMMAND_TIMEOUT_MS;
  const worker = new ResolvedWorker(
    options.workerUrl ?? DEFAULT_RUST_ENGINE_WORKER_URL,
    { type: "module" },
  );
  const answer = Promise.withResolvers<CoLocatedRustWorkerResultPayload>();
  // Prevent an unhandled rejection if `onError` fires synchronously before
  // `postMessage` throws or another error settles first.
  answer.promise.catch(() => undefined);
  let settled = false;
  const wipeRawProto = (payload: CoLocatedRustWorkerResultPayload) => {
    if (payload.kind === "rawProto" && payload.bytes instanceof Uint8Array) {
      zeroFrame(payload.bytes);
    }
  };
  const resolveOnce = (payload: CoLocatedRustWorkerResultPayload) => {
    if (settled) {
      wipeRawProto(payload);
      return;
    }
    settled = true;
    answer.resolve(payload);
  };
  const rejectOnce = (error: Error) => {
    if (settled) return;
    settled = true;
    answer.reject(error);
  };
  const onMessage = ({ data }: MessageEvent<unknown>) => {
    if (!isCoLocatedRustWorkerResponse(data)) return;
    if (data.id !== request.id) {
      if (data.ok) wipeRawProto(data.payload);
      return;
    }
    if (data.ok) resolveOnce(data.payload);
    else rejectOnce(new Error(data.error));
  };
  const onError = (event: Event) =>
    rejectOnce(new Error(describeBrokenWorker(event)));
  const timeoutId = setTimeout(
    () =>
      rejectOnce(new Error(`${description} timed out after ${timeoutMs}ms.`)),
    timeoutMs,
  );
  const frame = request.method === "rawProto" ? request.bytes : undefined;
  try {
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    try {
      const transfer = transferableBuffer(frame);
      if (transfer.length > 0) {
        worker.postMessage(request, transfer);
      } else {
        worker.postMessage(request);
      }
    } finally {
      // A transferred frame is already gone from this thread; one that was
      // copied, or never posted, is zeroed here.
      zeroFrame(frame);
    }
    return await answer.promise;
  } finally {
    settled = true;
    clearTimeout(timeoutId);
    worker.removeEventListener("message", onMessage);
    worker.removeEventListener("error", onError);
    worker.terminate();
  }
}
