import { evictCachedDatabasePages } from "@tearleads/sqlite-worker/cached-page-eviction";
import type { DatabasePersistenceMode } from "@tearleads/sqlite-worker/types";
import { defaultRustLockName } from "./coLocatedRustCrossTab";
import {
  type CoLocatedRustEngineCoordinator,
  type CreateCoLocatedRustEngineCoordinatorOptions,
  createCoLocatedRustEngineCoordinator,
} from "./coLocatedRustEngineCoordinator";
import {
  createEngineWaitNotice,
  type EngineWaitReason,
} from "./engineWaitNotice";
import { clearLoroLifetimeMarkers } from "./loro-lifetime/loroHostLifetime";
import {
  type CoLocatedIfAvailableLockManager,
  resolveOptionalIfAvailableLocks,
} from "./protocol";
import {
  askShortLivedRustEngineWorker,
  DEFAULT_RUST_ENGINE_WORKER_URL,
  type RustEngineWorkerConstructor,
  resolveWorkerConstructor,
  type ShortLivedRustEngineWorkerOptions,
} from "./shortLivedRustEngineWorker";

const UNOPENED_DELETE_PLACEHOLDER_KEY = "0".repeat(64);

export interface CreateBrowserRustEngineCoordinatorOptions
  extends Omit<
    CreateCoLocatedRustEngineCoordinatorOptions,
    "createWorker" | "engineId"
  > {
  /**
   * Opt-in gate enabling mutating local seed commands (`seedLocalContinuity`,
   * `seedLocalSyncRefusals`) inside the worker. Delivered via
   * `WorkerOptions.name` so Service Worker cache responses cannot strip it
   * from the worker URL. Defaults to `false`.
   */
  readonly allowLocalSeeding?: boolean | undefined;
  /** Reports why the engine does not serve this tab, and `null` once it does. */
  readonly onEngineWait?:
    | ((reason: EngineWaitReason | null) => void)
    | undefined;
  /**
   * URL of the bundled co-located Rust engine worker (default
   * `"/engine-worker.js"`). Tabs share an engine only if their URLs match, so a
   * host that puts the content's hash in it never mixes two releases.
   */
  readonly workerUrl?: string | URL;
  /** Optional custom `Worker` constructor for tests or specialized browser shells. */
  readonly workerConstructor?: RustEngineWorkerConstructor;
}

export interface DeleteBrowserRustEngineDatabaseOptions
  extends ShortLivedRustEngineWorkerOptions {
  readonly dbName: string;
  readonly key?: string | undefined;
  readonly locks?: CoLocatedIfAvailableLockManager | undefined;
  readonly persistence: DatabasePersistenceMode;
  readonly scopeKey: string;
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
  const {
    allowLocalSeeding,
    onEngineWait,
    workerUrl = DEFAULT_RUST_ENGINE_WORKER_URL,
    workerConstructor,
    ...rest
  } = options;
  const ResolvedWorker = resolveWorkerConstructor(workerConstructor);
  if (rest.openOptions.persistence !== "memory") {
    evictCachedDatabasePages();
  }
  const notice = onEngineWait ? createEngineWaitNotice(onEngineWait) : null;
  const workerOptions: WorkerOptions =
    allowLocalSeeding === true
      ? { name: "allowLocalSeeding=1", type: "module" }
      : { type: "module" };
  return createCoLocatedRustEngineCoordinator({
    ...rest,
    createWorker: () => new ResolvedWorker(workerUrl, workerOptions),
    engineId: String(workerUrl).replace(/#.*$/u, ""),
    onLeaderChange: (event) => {
      // First: the host's callback may throw, and the wait is over either way.
      notice?.onEngineReady();
      rest.onLeaderChange?.(event);
    },
    onStateChange: (state) => {
      rest.onStateChange?.(state);
      notice?.onStateChange(state);
    },
  });
}

async function runUnopenedDeleteWorker(
  options: DeleteBrowserRustEngineDatabaseOptions,
): Promise<void> {
  await askShortLivedRustEngineWorker(
    options,
    {
      id: 1,
      method: "delete",
      options: {
        cipher: "chacha20",
        dbName: options.dbName,
        key:
          options.key && options.key.length > 0
            ? options.key
            : UNOPENED_DELETE_PLACEHOLDER_KEY,
        persistence: options.persistence,
        scopeKey: options.scopeKey,
      },
    },
    `Deleting unopened Rust engine database "${options.dbName}"`,
  );
}

/**
 * Deletes an unopened (non-active) browser Rust engine database and its OPFS
 * dual-pack blob directory by spawning a short-lived `/engine-worker.js`
 * Dedicated Worker and issuing `{ method: "delete", options }`.
 *
 * When Web Locks are available, acquires `defaultRustLockName` with
 * `{ ifAvailable: true }` so deleting a database currently open in another tab
 * fails immediately with a clear error instead of racing OPFS access handles.
 */
export async function deleteBrowserRustEngineDatabase(
  options: DeleteBrowserRustEngineDatabaseOptions,
): Promise<void> {
  if (options.persistence === "memory") {
    return;
  }
  const locks = options.locks ?? resolveOptionalIfAvailableLocks();
  if (!locks) {
    throw new Error(
      "Web Locks API (navigator.locks) is required to safely delete an unopened OPFS Rust engine database.",
    );
  }
  const lockName = defaultRustLockName({ dbName: options.dbName });
  await locks.request(lockName, { ifAvailable: true }, async (lock) => {
    if (lock === null) {
      throw new Error(
        `Cannot delete Rust engine database "${options.dbName}" while it is currently open.`,
      );
    }
    await runUnopenedDeleteWorker(options);
    clearLoroLifetimeMarkers(options.dbName);
  });
}
