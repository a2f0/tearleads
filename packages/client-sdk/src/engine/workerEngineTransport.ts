import { createBrowserRustEngineCoordinator } from "../sqlite/engine-worker/browserRustEngineCoordinator";
import type { CoLocatedRustEngineCoordinator } from "../sqlite/engine-worker/coLocatedRustCoordinatorTypes";
import { assertLocalSeedingAllowed } from "../sqlite/engine-worker/coLocatedRustEngineMutationDispatch";
import type { EngineWaitReason } from "../sqlite/engine-worker/engineWaitNotice";
import type { CoLocatedEngineOpenOptions } from "../sqlite/engine-worker/protocol";
import { createEngineClient } from "./engineClient";
import type { EngineClient, EngineTransport } from "./engineClientTypes";

export interface CreateWorkerEngineTransportOptions {
  /**
   * Opt-in gate enabling mutating local seed commands (`seedLocalContinuity`,
   * `seedLocalSyncRefusals`). Defaults to `false`.
   */
  readonly allowLocalSeeding?: boolean | undefined;
  /**
   * When `true`, calling `EngineClient.close()` also closes the underlying
   * coordinator. Defaults to `false` so shared tab coordinators stay open
   * across individual view unmounts.
   */
  readonly closeCoordinatorOnClose?: boolean;
}

/**
 * Wraps a {@link CoLocatedRustEngineCoordinator} (Dedicated Worker + Web Locks
 * + BroadcastChannel) as an {@link EngineTransport} for {@link createEngineClient}.
 */
export function createWorkerEngineTransport(
  coordinator: CoLocatedRustEngineCoordinator,
  options: CreateWorkerEngineTransportOptions = {},
): EngineTransport {
  const closeCoordinatorOnClose = options.closeCoordinatorOnClose ?? false;
  return {
    close() {
      return closeCoordinatorOnClose ? coordinator.close() : undefined;
    },
    deleteDatabase() {
      return coordinator.deleteDatabase();
    },
    async execute(command) {
      assertLocalSeedingAllowed(command.method, options.allowLocalSeeding);
      return coordinator.execute(command);
    },
    subscribePushEvents(handlers) {
      return coordinator.subscribePushEvents(handlers);
    },
    ...(closeCoordinatorOnClose
      ? {
          terminateNow() {
            coordinator.terminateNow?.();
          },
        }
      : {}),
  };
}

function appendAllowLocalSeedingHash(rawHash: string): string {
  const stripped = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  const params = new URLSearchParams(stripped);
  params.set("allowLocalSeeding", "1");
  return `#${params.toString()}`;
}

function resolveBrowserWorkerUrl(
  workerUrl: string | URL | undefined,
  allowLocalSeeding: boolean | undefined,
): string | URL | undefined {
  if (allowLocalSeeding !== true) {
    return workerUrl;
  }
  const base = workerUrl ?? "/engine-worker.js";
  if (typeof base === "string") {
    const hashIdx = base.indexOf("#");
    if (hashIdx === -1) {
      return `${base}#allowLocalSeeding=1`;
    }
    return `${base.slice(0, hashIdx)}${appendAllowLocalSeedingHash(base.slice(hashIdx))}`;
  }
  const copy = new URL(base.href);
  copy.hash = appendAllowLocalSeedingHash(copy.hash);
  return copy;
}

/**
 * Opens a reactive browser {@link EngineClient} backed by the co-located
 * `/engine-worker.js` Dedicated Worker coordinator with ownership of its
 * coordinator teardown (`closeCoordinatorOnClose: true`).
 */
export function createBrowserRustEngineClient(options: {
  readonly allowLocalSeeding?: boolean | undefined;
  readonly blobKey?: Uint8Array | undefined;
  readonly cipher?: CoLocatedEngineOpenOptions["cipher"] | undefined;
  readonly dbName: string;
  readonly key: string;
  readonly onEngineWait?:
    | ((reason: EngineWaitReason | null) => void)
    | undefined;
  readonly persistence?: CoLocatedEngineOpenOptions["persistence"] | undefined;
  readonly runtimePeerSeed?: string | undefined;
  readonly scopeKey: string;
  readonly workerUrl?: string | URL | undefined;
}): EngineClient {
  const resolvedWorkerUrl = resolveBrowserWorkerUrl(
    options.workerUrl,
    options.allowLocalSeeding,
  );
  const coordinator = createBrowserRustEngineCoordinator({
    ...(options.onEngineWait !== undefined
      ? { onEngineWait: options.onEngineWait }
      : {}),
    openOptions: {
      ...(options.blobKey !== undefined ? { blobKey: options.blobKey } : {}),
      cipher: options.cipher ?? "chacha20",
      dbName: options.dbName,
      key: options.key,
      ...(options.persistence !== undefined
        ? { persistence: options.persistence }
        : {}),
      ...(options.runtimePeerSeed !== undefined
        ? { runtimePeerSeed: options.runtimePeerSeed }
        : {}),
      scopeKey: options.scopeKey,
    },
    ...(resolvedWorkerUrl !== undefined
      ? { workerUrl: resolvedWorkerUrl }
      : {}),
  });
  return createEngineClient(
    createWorkerEngineTransport(coordinator, {
      ...(options.allowLocalSeeding === true
        ? { allowLocalSeeding: true }
        : {}),
      closeCoordinatorOnClose: true,
    }),
  );
}
