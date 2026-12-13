import {
  diffEngineSliceRevisions,
  type EngineWasmSyncStatus,
  indexEngineSliceRevisions,
} from "@tearleads/core/engine-wasm";
import { dispatchRustEngineCommand } from "../sqlite/engine-worker/coLocatedRustEngineDispatch";
import { CoLocatedRustPushEventHub } from "../sqlite/engine-worker/coLocatedRustPushHub";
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
import { ENGINE_READ_ONLY_METHODS } from "./engineReadOnlyMethods";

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
  /**
   * Optional vault-purge callback exposed as `EngineTransport.deleteDatabase()`.
   * Closes the transport and drains queued work before invoking the callback.
   */
  readonly deleteDatabase?: (() => Promise<void> | void) | undefined;
}

interface DirectInvalidationBatcher {
  pendingSlices: Set<string> | null;
}

function createDirectSyncRunner(
  host: DirectEngineHost,
  syncNetwork: CoLocatedSyncNetworkOptions,
  pushHub: CoLocatedRustPushEventHub,
  batcher: DirectInvalidationBatcher,
  runSerializedSync: (fn: () => Promise<unknown> | unknown) => Promise<void>,
): CoLocatedRustSyncEffectRunner {
  return new CoLocatedRustSyncEffectRunner(
    {
      runSerializedSyncCallback: (fn) => runSerializedSync(() => fn(host)),
    },
    {
      ...syncNetwork,
      onInvalidateSlices: (sliceKeys) => {
        syncNetwork.onInvalidateSlices?.(sliceKeys);
        if (batcher.pendingSlices !== null) {
          for (const key of sliceKeys) {
            batcher.pendingSlices.add(key);
          }
          return;
        }
        pushHub.emitInvalidation(sliceKeys);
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
  batcher: DirectInvalidationBatcher,
  syncRunner: CoLocatedRustSyncEffectRunner | undefined,
): EngineClientCommandResult {
  const before = ENGINE_READ_ONLY_METHODS.has(command.method)
    ? null
    : indexEngineSliceRevisions(host.listSliceRevisions());
  const collected = new Set<string>();
  batcher.pendingSlices = collected;
  let result: EngineClientCommandResult;
  try {
    result = dispatchRustEngineCommand(host, command, syncRunner);
  } finally {
    batcher.pendingSlices = null;
  }
  if (before !== null) {
    for (const slice of diffEngineSliceRevisions(
      before,
      host.listSliceRevisions(),
    )) {
      collected.add(slice);
    }
    if (
      collected.size === 0 &&
      (command.method === "writeBlob" || command.method === "deleteBlob")
    ) {
      collected.add("blobs");
    }
  }
  if (collected.size > 0) {
    pushHub.emitInvalidation(Array.from(collected));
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
  const batcher: DirectInvalidationBatcher = { pendingSlices: null };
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

  const runSerializedSync = (
    fn: () => Promise<unknown> | unknown,
  ): Promise<void> => {
    const next = queue
      .then(async () => {
        if (closed) {
          return;
        }
        try {
          await fn();
        } catch (error: unknown) {
          const err = error instanceof Error ? error : new Error(String(error));
          try {
            options.syncNetwork?.onSyncError?.(err);
          } catch {
            // Host sync error callbacks must never poison the serialized queue.
          }
          pushHub.emitSyncError(err.message);
        }
      })
      .catch(() => {
        // Never leak unhandled rejections from fire-and-forget sync callbacks.
      });
    queue = next;
    return next;
  };

  const syncRunner = options.syncNetwork
    ? createDirectSyncRunner(
        host,
        options.syncNetwork,
        pushHub,
        batcher,
        runSerializedSync,
      )
    : undefined;

  let closePromise: Promise<void> | null = null;
  const closeTransport = (): Promise<void> => {
    if (closePromise !== null) {
      return closePromise;
    }
    closed = true;
    syncRunner?.stop();
    pushHub.clear();
    closePromise = (async () => {
      await queue;
      if (closeHostOnClose) {
        host.close?.();
        host.dispose?.();
      }
    })();
    return closePromise;
  };

  return {
    close: closeTransport,
    isClosed: () => closed,
    ...(options.deleteDatabase
      ? {
          async deleteDatabase() {
            await closeTransport();
            await options.deleteDatabase?.();
          },
        }
      : {}),
    execute(command: EngineClientCommand): Promise<EngineClientCommandResult> {
      return runSerialized(() =>
        executeDirectCommand(host, command, pushHub, batcher, syncRunner),
      );
    },
    subscribePushEvents(handlers) {
      return pushHub.subscribe(handlers);
    },
  };
}
