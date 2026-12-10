import type {
  EngineSliceId,
  EngineSliceRevisionEntry,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { CoLocatedRustPushEventHub } from "../sqlite/engine-worker/coLocatedRustCoordinatorTypes";
import { dispatchRustEngineCommand } from "../sqlite/engine-worker/coLocatedRustEngineDispatch";
import {
  CoLocatedRustSyncEffectRunner,
  type CoLocatedSyncNetworkOptions,
} from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type {
  DirectEngineHost,
  EngineClientCommand,
  EngineClientCommandResult,
  EngineTransport,
} from "./engineClientTypes";

export interface CreateDirectEngineTransportOptions {
  /**
   * Optional network/timer bindings for driving step-based Rust sync effects
   * (`syncStart`, `syncSetSession`, `syncNow`, `syncLogout`) in-process on
   * native or CLI hosts.
   */
  readonly syncNetwork?: CoLocatedSyncNetworkOptions;
  /**
   * When `true`, calling `EngineClient.close()` also invokes `host.close?.()`
   * or `host.dispose?.()`. Defaults to `false`.
   */
  readonly closeHostOnClose?: boolean;
}

const READ_ONLY_METHODS = new Set<string>([
  "version",
  "listContainers",
  "getContainer",
  "listChildContainers",
  "searchContainers",
  "readDocument",
  "listDocuments",
  "searchDocuments",
  "queryCalendar",
  "readBlob",
  "exportBackup",
  "inspectBackup",
  "listDocumentContainerLinks",
  "listDocumentHistory",
  "listContacts",
  "getOrgReadModel",
  "listOrgSyncPauses",
  "listLocalIntents",
  "listLocalSyncNotices",
  "listSecurityIncidents",
  "getDeviceEnrollment",
  "listSliceRevisions",
  "getSliceSnapshot",
  "syncStatus",
]);

function indexRevisions(
  entries: ReadonlyArray<EngineSliceRevisionEntry>,
): Map<EngineSliceId, number> {
  const map = new Map<EngineSliceId, number>();
  for (const entry of entries) {
    map.set(entry.slice, entry.revision);
  }
  return map;
}

function diffRevisions(
  before: ReadonlyMap<EngineSliceId, number>,
  after: ReadonlyArray<EngineSliceRevisionEntry>,
): ReadonlyArray<EngineSliceId> {
  const dirty: EngineSliceId[] = [];
  for (const entry of after) {
    if (before.get(entry.slice) !== entry.revision) {
      dirty.push(entry.slice);
    }
  }
  return dirty;
}

function createDirectSyncRunner(
  host: DirectEngineHost,
  syncNetwork: CoLocatedSyncNetworkOptions,
  pushHub: CoLocatedRustPushEventHub,
  runSerialized: <T>(fn: () => T) => Promise<T>,
): CoLocatedRustSyncEffectRunner {
  let pendingCallbackSlices: Set<string> | null = null;
  return new CoLocatedRustSyncEffectRunner(
    {
      runSerializedSyncCallback: async (fn) => {
        await runSerialized(() => {
          const before = indexRevisions(host.listSliceRevisions());
          const collected = new Set<string>();
          pendingCallbackSlices = collected;
          try {
            const status = fn(host);
            for (const slice of diffRevisions(
              before,
              host.listSliceRevisions(),
            )) {
              collected.add(slice);
            }
            if (collected.size > 0) {
              pushHub.emitInvalidation(Array.from(collected));
            }
            return status;
          } finally {
            pendingCallbackSlices = null;
          }
        });
      },
    },
    {
      ...syncNetwork,
      onInvalidateSlices: (sliceKeys) => {
        syncNetwork.onInvalidateSlices?.(sliceKeys);
        if (pendingCallbackSlices !== null) {
          for (const key of sliceKeys) {
            pendingCallbackSlices.add(key);
          }
        } else {
          pushHub.emitInvalidation(sliceKeys);
        }
      },
      onSyncError: (error) => {
        syncNetwork.onSyncError?.(error);
        pushHub.emitSyncError(error.message);
      },
      onSyncStatus: (status: EngineWasmSyncStatus) => {
        syncNetwork.onSyncStatus?.(status);
        pushHub.emitSyncStatus(status);
      },
    },
  );
}

function executeDirectCommand(
  host: DirectEngineHost,
  command: EngineClientCommand,
  pushHub: CoLocatedRustPushEventHub,
  syncRunner: CoLocatedRustSyncEffectRunner | undefined,
): EngineClientCommandResult {
  const before = READ_ONLY_METHODS.has(command.method)
    ? null
    : indexRevisions(host.listSliceRevisions());
  const result = dispatchRustEngineCommand(host, command, syncRunner);
  if (before !== null) {
    const dirty = diffRevisions(before, host.listSliceRevisions());
    if (dirty.length > 0) {
      pushHub.emitInvalidation(dirty);
    } else if (
      command.method === "writeBlob" ||
      command.method === "deleteBlob"
    ) {
      pushHub.emitInvalidation(["blobs"]);
    }
  }
  if (result.kind === "syncStatus" && !syncRunner) {
    pushHub.emitSyncStatus(result.status);
  }
  return result;
}

/**
 * Wraps an in-process Rust engine host (`NativeEngineHost` from
 * `@tearleads/core/native` or `EngineWasmHost` from `@tearleads/core/engine-wasm`)
 * as an {@link EngineTransport}.
 *
 * Computes dirty slices directly from Rust's authoritative `listSliceRevisions()`
 * deltas after every mutating command, with zero TypeScript duplication.
 */
export function createDirectEngineTransport(
  host: DirectEngineHost,
  options: CreateDirectEngineTransportOptions = {},
): EngineTransport {
  const pushHub = new CoLocatedRustPushEventHub({});
  const closeHostOnClose = options.closeHostOnClose ?? false;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const runSerialized = <T>(fn: () => T): Promise<T> => {
    const run = queue.then(() => {
      if (closed) {
        throw new Error("Direct Rust engine transport is closed.");
      }
      return fn();
    });
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const syncRunner = options.syncNetwork
    ? createDirectSyncRunner(host, options.syncNetwork, pushHub, runSerialized)
    : undefined;

  return {
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      syncRunner?.stop();
      pushHub.clear();
      await queue;
      if (closeHostOnClose) {
        host.close?.();
        host.dispose?.();
      }
    },
    execute(command: EngineClientCommand): Promise<EngineClientCommandResult> {
      return runSerialized(() =>
        executeDirectCommand(host, command, pushHub, syncRunner),
      );
    },
    subscribePushEvents(handlers) {
      return pushHub.subscribe(handlers);
    },
  };
}
