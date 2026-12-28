import type { CoreAsyncTransport } from "@tearleads/core";
import {
  type AsyncEngineHost,
  diffEngineSliceRevisions,
  indexEngineSliceRevisions,
} from "@tearleads/core/engine-wasm";
import { dispatchAsyncRustEngineCommand } from "../sqlite/engine-worker/coLocatedRustAsyncDispatch";
import { assertLocalSeedingAllowed } from "../sqlite/engine-worker/coLocatedRustEngineMutationDispatch";
import { CoLocatedRustPushEventHub } from "../sqlite/engine-worker/coLocatedRustPushHub";
import type {
  CoLocatedRustSyncEffectRunner,
  CoLocatedSyncNetworkOptions,
} from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import type {
  DirectEngineHost,
  EngineClientCommand,
  EngineClientCommandResult,
  EngineTransport,
} from "./engineClientTypes";
import { ENGINE_READ_ONLY_METHODS } from "./engineReadOnlyMethods";
import {
  createSerializedSyncQueueRunner,
  createTransportSyncRunner,
  type EngineInvalidationBatcher,
  extractCommandSyncStatus,
} from "./engineTransportSyncHelpers";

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
  /** Opt-in gate enabling mutating local seed commands (`seedLocalContinuity`, `seedLocalSyncRefusals`). Defaults to `false`. */
  readonly allowLocalSeeding?: boolean | undefined;
}

/**
 * Adapts a synchronous in-process {@link DirectEngineHost} (`NativeEngineHost`
 * or `EngineWasmHost`) to {@link AsyncEngineHost} so direct and remote
 * transports share the single async command dispatcher.
 */
export function wrapDirectEngineHostAsAsync(
  host: DirectEngineHost,
): AsyncEngineHost {
  return new Proxy({} as AsyncEngineHost, {
    get(_target, prop) {
      if (prop === "protoTransport") {
        return (): CoreAsyncTransport => {
          if (typeof host.protoTransport !== "function") {
            throw new Error(
              "DirectEngineHost must provide protoTransport() to execute billing workflows.",
            );
          }
          const syncTransport = host.protoTransport();
          return {
            dispatch: async (bytes) => syncTransport.dispatch(bytes),
          };
        };
      }
      const value: unknown = Reflect.get(host, prop, host);
      if (typeof value !== "function") {
        return value;
      }
      return async (...args: ReadonlyArray<unknown>) =>
        Reflect.apply(value, host, args);
    },
  });
}

async function executeDirectCommand(
  host: DirectEngineHost,
  asyncHost: AsyncEngineHost,
  command: EngineClientCommand,
  pushHub: CoLocatedRustPushEventHub,
  batcher: EngineInvalidationBatcher,
  syncRunner: CoLocatedRustSyncEffectRunner | undefined,
  isClosed: () => boolean,
): Promise<EngineClientCommandResult> {
  const before = ENGINE_READ_ONLY_METHODS.has(command.method)
    ? null
    : indexEngineSliceRevisions(host.listSliceRevisions());
  const collected = new Set<string>();
  batcher.pendingSlices = collected;
  let result: EngineClientCommandResult;
  try {
    result = await dispatchAsyncRustEngineCommand(
      asyncHost,
      command,
      syncRunner,
      isClosed,
    );
  } finally {
    batcher.pendingSlices = null;
  }
  if (!isClosed() && before !== null) {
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
  if (!isClosed() && collected.size > 0) {
    pushHub.emitInvalidation(Array.from(collected));
  }
  const syncStatus =
    syncRunner || isClosed() ? null : extractCommandSyncStatus(result);
  if (syncStatus) {
    pushHub.emitSyncStatus(syncStatus);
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
  const asyncHost = wrapDirectEngineHostAsAsync(host);
  const pushHub = new CoLocatedRustPushEventHub({});
  const batcher: EngineInvalidationBatcher = { pendingSlices: null };
  const closeHostOnClose = options.closeHostOnClose ?? false;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const runSerialized = <T>(fn: () => Promise<T> | T): Promise<T> => {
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

  const runSerializedSync = createSerializedSyncQueueRunner(
    () => queue,
    (next) => {
      queue = next;
    },
    () => closed,
    pushHub,
    options.syncNetwork?.onSyncError,
  );

  const syncRunner = options.syncNetwork
    ? createTransportSyncRunner(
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
      return runSerialized(() => {
        assertLocalSeedingAllowed(command.method, options.allowLocalSeeding);
        return executeDirectCommand(
          host,
          asyncHost,
          command,
          pushHub,
          batcher,
          syncRunner,
          () => closed,
        );
      });
    },
    subscribePushEvents(handlers) {
      return pushHub.subscribe(handlers);
    },
  };
}
