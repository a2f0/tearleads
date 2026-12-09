import {
  type CoLocatedRustDedicatedWorker,
  type CoLocatedRustEngineCoordinator,
  type CreateCoLocatedRustEngineCoordinatorOptions,
  createCoLocatedRustEngineCoordinator,
} from "./coLocatedRustEngineCoordinator";

export const DEFAULT_RUST_ENGINE_WORKER_URL = "/engine-worker.js";

export interface CreateBrowserRustEngineCoordinatorOptions
  extends Omit<CreateCoLocatedRustEngineCoordinatorOptions, "createWorker"> {
  /** URL of the bundled co-located Rust engine worker (default `"/engine-worker.js"`). */
  readonly workerUrl?: string | URL;
  /** Optional custom `Worker` constructor for tests or specialized browser shells. */
  readonly workerConstructor?: new (
    scriptURL: string | URL,
    options?: WorkerOptions,
  ) => CoLocatedRustDedicatedWorker;
}

/**
 * Browser entrypoint creating a multi-tab {@link CoLocatedRustEngineCoordinator}
 * backed by the self-contained `/engine-worker.js` Dedicated Worker (co-locating
 * `tearleads_engine_wasm.wasm`, `sqlite3.wasm` `opfs-sahpool` ChaCha20 SQLite,
 * synchronous OPFS `FileSystemSyncAccessHandle` encrypted dual-pack blobs, and
 * step-driven async sync in one thread).
 */
export function createBrowserRustEngineCoordinator(
  options: CreateBrowserRustEngineCoordinatorOptions,
): CoLocatedRustEngineCoordinator {
  const { workerUrl = DEFAULT_RUST_ENGINE_WORKER_URL, workerConstructor } =
    options;
  const ResolvedWorker =
    workerConstructor ?? (typeof Worker === "function" ? Worker : undefined);
  if (!ResolvedWorker) {
    throw new Error(
      "Dedicated Worker API is unavailable; pass workerConstructor in options.",
    );
  }
  return createCoLocatedRustEngineCoordinator({
    ...options,
    createWorker: () => new ResolvedWorker(workerUrl, { type: "module" }),
  });
}
