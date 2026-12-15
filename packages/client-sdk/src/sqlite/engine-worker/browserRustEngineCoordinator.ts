import { evictCachedDatabasePages } from "@tearleads/sqlite-worker/cached-page-eviction";
import type { DatabasePersistenceMode } from "@tearleads/sqlite-worker/types";
import { DEFAULT_RUST_COMMAND_TIMEOUT_MS } from "./coLocatedRustCoordinatorTypes";
import { defaultRustLockName } from "./coLocatedRustCrossTab";
import {
  type CoLocatedRustDedicatedWorker,
  type CoLocatedRustEngineCoordinator,
  type CreateCoLocatedRustEngineCoordinatorOptions,
  createCoLocatedRustEngineCoordinator,
} from "./coLocatedRustEngineCoordinator";
import type { CoLocatedRustEngineResponse } from "./coLocatedRustEngineProtocol";
import type { EngineWorkerLeaderState } from "./engineWorkerLeaderMachine";
import {
  type CoLocatedIfAvailableLockManager,
  resolveOptionalIfAvailableLocks,
} from "./protocol";

export const DEFAULT_RUST_ENGINE_WORKER_URL = "/engine-worker.js";
const UNOPENED_DELETE_PLACEHOLDER_KEY = "0".repeat(64);
const ELECTING_WAIT_NOTICE_DELAY_MS = 250;

export interface CreateBrowserRustEngineCoordinatorOptions
  extends Omit<CreateCoLocatedRustEngineCoordinatorOptions, "createWorker"> {
  /** Optional callback reporting when election/failover waits behind another tab. */
  readonly onWaitingForAnotherTab?: ((waiting: boolean) => void) | undefined;
  /** URL of the bundled co-located Rust engine worker (default `"/engine-worker.js"`). */
  readonly workerUrl?: string | URL;
  /** Optional custom `Worker` constructor for tests or specialized browser shells. */
  readonly workerConstructor?: new (
    scriptURL: string | URL,
    options?: WorkerOptions,
  ) => CoLocatedRustDedicatedWorker;
}

export interface DeleteBrowserRustEngineDatabaseOptions {
  readonly commandTimeoutMs?: number | undefined;
  readonly dbName: string;
  readonly key?: string | undefined;
  readonly locks?: CoLocatedIfAvailableLockManager | undefined;
  readonly persistence: DatabasePersistenceMode;
  readonly scopeKey: string;
  readonly workerConstructor?:
    | (new (
        scriptURL: string | URL,
        options?: WorkerOptions,
      ) => CoLocatedRustDedicatedWorker)
    | undefined;
  readonly workerUrl?: string | URL | undefined;
}

function resolveWorkerConstructor(
  workerConstructor?: new (
    scriptURL: string | URL,
    options?: WorkerOptions,
  ) => CoLocatedRustDedicatedWorker,
): new (
  scriptURL: string | URL,
  options?: WorkerOptions,
) => CoLocatedRustDedicatedWorker {
  const ResolvedWorker =
    workerConstructor ?? (typeof Worker === "function" ? Worker : undefined);
  if (!ResolvedWorker) {
    throw new Error(
      "Dedicated Worker API is unavailable; pass workerConstructor in options.",
    );
  }
  return ResolvedWorker;
}

function isDeleteWorkerResponse(
  data: unknown,
): data is CoLocatedRustEngineResponse {
  return (
    typeof data === "object" &&
    data !== null &&
    Reflect.get(data, "id") === 1 &&
    typeof Reflect.get(data, "ok") === "boolean"
  );
}

type WaitingNoticeState =
  | { readonly status: "not-waiting" }
  | {
      readonly status: "pending-notice";
      readonly timer: ReturnType<typeof setTimeout>;
    }
  | { readonly status: "waiting" };

function composeWaitingForAnotherTabStateHandler(
  onStateChange: ((state: EngineWorkerLeaderState) => void) | undefined,
  onWaitingForAnotherTab: ((waiting: boolean) => void) | undefined,
): ((state: EngineWorkerLeaderState) => void) | undefined {
  if (!onWaitingForAnotherTab) {
    return onStateChange;
  }
  let notice: WaitingNoticeState = { status: "not-waiting" };
  const cancelPendingTimer = () => {
    if (notice.status === "pending-notice") {
      clearTimeout(notice.timer);
      notice = { status: "not-waiting" };
    }
  };
  const emitWaiting = (next: boolean) => {
    cancelPendingTimer();
    const wasWaiting = notice.status === "waiting";
    notice = next ? { status: "waiting" } : { status: "not-waiting" };
    if (wasWaiting !== next) {
      onWaitingForAnotherTab(next);
    }
  };
  return (state) => {
    onStateChange?.(state);
    if (state.status === "follower" && state.leaderId === null) {
      emitWaiting(true);
      return;
    }
    if (state.status === "electing") {
      if (notice.status === "not-waiting") {
        const timer = setTimeout(() => {
          notice = { status: "waiting" };
          onWaitingForAnotherTab(true);
        }, ELECTING_WAIT_NOTICE_DELAY_MS);
        notice = { status: "pending-notice", timer };
      }
      return;
    }
    emitWaiting(false);
  };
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
    onStateChange,
    onWaitingForAnotherTab,
    workerUrl = DEFAULT_RUST_ENGINE_WORKER_URL,
    workerConstructor,
    ...rest
  } = options;
  const ResolvedWorker = resolveWorkerConstructor(workerConstructor);
  if (rest.openOptions.persistence !== "memory") {
    evictCachedDatabasePages();
  }
  const composedOnStateChange = composeWaitingForAnotherTabStateHandler(
    onStateChange,
    onWaitingForAnotherTab,
  );
  return createCoLocatedRustEngineCoordinator({
    ...rest,
    ...(composedOnStateChange !== undefined
      ? { onStateChange: composedOnStateChange }
      : {}),
    createWorker: () => new ResolvedWorker(workerUrl, { type: "module" }),
  });
}

async function runUnopenedDeleteWorker(
  options: DeleteBrowserRustEngineDatabaseOptions,
): Promise<void> {
  const ResolvedWorker = resolveWorkerConstructor(options.workerConstructor);
  const workerUrl = options.workerUrl ?? DEFAULT_RUST_ENGINE_WORKER_URL;
  const timeoutMs = options.commandTimeoutMs ?? DEFAULT_RUST_COMMAND_TIMEOUT_MS;
  const worker = new ResolvedWorker(workerUrl, { type: "module" });
  try {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeoutId);
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
      };
      const timeoutId = setTimeout(() => {
        cleanup();
        reject(
          new Error(
            `Deleting unopened Rust engine database "${options.dbName}" timed out after ${timeoutMs}ms.`,
          ),
        );
      }, timeoutMs);
      const onMessage = (event: MessageEvent<unknown>) => {
        if (!isDeleteWorkerResponse(event.data)) {
          return;
        }
        cleanup();
        if (event.data.ok) {
          resolve();
        } else {
          reject(new Error(event.data.error));
        }
      };
      const onError = (event: Event) => {
        cleanup();
        const message =
          typeof Reflect.get(event, "message") === "string"
            ? String(Reflect.get(event, "message"))
            : "Co-located Rust engine worker failed during unopened delete.";
        reject(new Error(message));
      };
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", onError);
      try {
        worker.postMessage({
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
        });
      } catch (postError) {
        cleanup();
        reject(
          postError instanceof Error ? postError : new Error(String(postError)),
        );
      }
    });
  } finally {
    worker.terminate();
  }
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
  });
}
