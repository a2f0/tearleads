import { DEFAULT_RUST_COMMAND_TIMEOUT_MS } from "./coLocatedRustCoordinatorTypes";
import {
  type CoLocatedRustDedicatedWorker,
  type CoLocatedRustWorkerRequest,
  type CoLocatedRustWorkerResultPayload,
  describeBrokenWorker,
  isCoLocatedRustWorkerResponse,
  transferableBuffer,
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
  const onMessage = ({ data }: MessageEvent<unknown>) => {
    if (!isCoLocatedRustWorkerResponse(data) || data.id !== request.id) return;
    if (data.ok) answer.resolve(data.payload);
    else answer.reject(new Error(data.error));
  };
  const onError = (event: Event) =>
    answer.reject(new Error(describeBrokenWorker(event)));
  const timeoutId = setTimeout(
    () =>
      answer.reject(
        new Error(`${description} timed out after ${timeoutMs}ms.`),
      ),
    timeoutMs,
  );
  try {
    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    worker.postMessage(
      request,
      transferableBuffer(
        request.method === "rawProto" ? request.bytes : undefined,
      ),
    );
    return await answer.promise;
  } finally {
    clearTimeout(timeoutId);
    worker.removeEventListener("message", onMessage);
    worker.removeEventListener("error", onError);
    worker.terminate();
  }
}
