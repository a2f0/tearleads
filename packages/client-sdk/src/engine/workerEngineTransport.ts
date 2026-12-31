import { createBrowserRustEngineCoordinator } from "../sqlite/engine-worker/browserRustEngineCoordinator";
import type { CoLocatedRustEngineCoordinator } from "../sqlite/engine-worker/coLocatedRustCoordinatorTypes";
import { assertLocalSeedingAllowed } from "../sqlite/engine-worker/dispatch/coLocatedRustEngineMutationDispatch";
import type { EngineWaitReason } from "../sqlite/engine-worker/engineWaitNotice";
import type { CoLocatedEngineOpenOptions } from "../sqlite/engine-worker/protocol";
import { createEngineClient } from "./engineClient";
import type { EngineClient, EngineTransport } from "./engineClientTypes";
import {
  applyHostTransparencyTrustManifest,
  normalizeHostTransparencyTrustManifest,
} from "./engineTransportSyncHelpers";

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
  /**
   * Optional host-pinned Gate 3 transparency trust manifest JSON applied to
   * every `syncStart` dispatched through this transport.
   */
  readonly transparencyTrustManifestJson?: string | undefined;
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
  const hostTransparencyManifest = normalizeHostTransparencyTrustManifest(
    options.transparencyTrustManifestJson,
  );
  return {
    close() {
      return closeCoordinatorOnClose ? coordinator.close() : undefined;
    },
    deleteDatabase() {
      return coordinator.deleteDatabase();
    },
    async execute(command) {
      assertLocalSeedingAllowed(command.method, options.allowLocalSeeding);
      return coordinator.execute(
        applyHostTransparencyTrustManifest(command, hostTransparencyManifest),
      );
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
  readonly transparencyTrustManifestJson?: string | undefined;
  readonly workerUrl?: string | URL | undefined;
}): EngineClient {
  const coordinator = createBrowserRustEngineCoordinator({
    ...(options.allowLocalSeeding === true ? { allowLocalSeeding: true } : {}),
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
    ...(options.workerUrl !== undefined
      ? { workerUrl: options.workerUrl }
      : {}),
  });
  return createEngineClient(
    createWorkerEngineTransport(coordinator, {
      ...(options.allowLocalSeeding === true
        ? { allowLocalSeeding: true }
        : {}),
      closeCoordinatorOnClose: true,
      ...(options.transparencyTrustManifestJson !== undefined
        ? {
            transparencyTrustManifestJson:
              options.transparencyTrustManifestJson,
          }
        : {}),
    }),
  );
}
