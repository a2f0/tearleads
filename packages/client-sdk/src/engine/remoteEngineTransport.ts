import {
  type AsyncEngineHost,
  createAsyncEngineHost,
  diffEngineSliceRevisions,
  type EngineSliceId,
  indexEngineSliceRevisions,
} from "@tearleads/core/engine-wasm";
import { dispatchAsyncRustEngineCommand } from "../sqlite/engine-worker/coLocatedRustAsyncDispatch";
import { assertLocalSeedingAllowed } from "../sqlite/engine-worker/coLocatedRustEngineMutationDispatch";
import { CoLocatedRustPushEventHub } from "../sqlite/engine-worker/coLocatedRustPushHub";
import type {
  CoLocatedRustSyncEffectRunner,
  CoLocatedSyncNetworkOptions,
} from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { deriveLocalEngineBlobKey } from "../sqlite/engine-worker/localEngineBlobKey";
import type {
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

export { deriveLocalEngineBlobKey as deriveRemoteEngineBlobKey };

/**
 * Low-level async channel bridging a WebView renderer (Electrobun or
 * Capacitor) to a native `libtearleads_native` engine handle in the host
 * process over binary Protobuf (`tearleads_native_engine_proto_call`).
 */
export interface RemoteEngineChannel {
  /**
   * Binary Protobuf transport sending one encoded
   * `tearleads.core.v1.RpcRequest` to `tearleads_native_engine_proto_call` and
   * returning the encoded `tearleads.core.v1.RpcResponse` bytes.
   */
  callRawProto(requestBytes: Uint8Array): Promise<Uint8Array>;
  close?(): Promise<void> | void;
}

export interface CreateRemoteEngineTransportOptions {
  /** Optional device-local CRDT peer seed forwarded to `saveDocument`. */
  readonly runtimePeerSeed?: string | undefined;
  /** Optional network/timer bindings for driving Rust sync effects from the renderer. */
  readonly syncNetwork?: CoLocatedSyncNetworkOptions | undefined;
  /** When `true`, `EngineClient.close()` also invokes `channel.close?.()`. Defaults to `true`. */
  readonly closeChannelOnClose?: boolean | undefined;
  /** Maximum milliseconds `close()` waits for in-flight RPCs to drain before closing the channel (default 5000). */
  readonly closeTimeoutMs?: number | undefined;
  /**
   * Optional vault-purge callback exposed as `EngineTransport.deleteDatabase()`.
   * Closes the transport and drains queued work before invoking the callback.
   */
  readonly deleteDatabase?: (() => Promise<void> | void) | undefined;
  /** Opt-in gate enabling mutating local seed commands (`seedLocalContinuity`, `seedLocalSyncRefusals`). Defaults to `false`. */
  readonly allowLocalSeeding?: boolean | undefined;
}

const DEFAULT_CLOSE_TIMEOUT_MS = 5000;

async function drainQueueWithTimeout(
  queue: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      queue.then(() => true),
      new Promise<boolean>((resolve) => {
        timeoutHandle = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}

async function collectRemoteInvalidations(
  engine: AsyncEngineHost,
  method: EngineClientCommand["method"],
  before: ReadonlyMap<EngineSliceId, number> | null,
  collected: Set<string>,
): Promise<void> {
  if (before === null) return;
  for (const slice of diffEngineSliceRevisions(
    before,
    await engine.listSliceRevisions(),
  )) {
    collected.add(slice);
  }
  if (
    collected.size === 0 &&
    (method === "writeBlob" || method === "deleteBlob")
  ) {
    collected.add("blobs");
  }
}

async function executeRemoteCommand(
  engine: AsyncEngineHost,
  command: EngineClientCommand,
  pushHub: CoLocatedRustPushEventHub,
  batcher: EngineInvalidationBatcher,
  syncRunner: CoLocatedRustSyncEffectRunner | undefined,
  isClosed: () => boolean,
): Promise<EngineClientCommandResult> {
  const before = ENGINE_READ_ONLY_METHODS.has(command.method)
    ? null
    : indexEngineSliceRevisions(await engine.listSliceRevisions());
  const collected = new Set<string>();
  batcher.pendingSlices = collected;
  let result: EngineClientCommandResult;
  try {
    result = await dispatchAsyncRustEngineCommand(
      engine,
      command,
      syncRunner,
      isClosed,
    );
  } finally {
    batcher.pendingSlices = null;
  }
  if (isClosed()) {
    return result;
  }
  await collectRemoteInvalidations(engine, command.method, before, collected);
  if (!isClosed() && collected.size > 0) {
    pushHub.emitInvalidation(Array.from(collected));
  }
  const syncStatus =
    isClosed() || syncRunner ? null : extractCommandSyncStatus(result);
  if (syncStatus) {
    pushHub.emitSyncStatus(syncStatus);
  }
  return result;
}

function resolveCloseTimeoutMs(raw: number | undefined): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0
    ? raw
    : DEFAULT_CLOSE_TIMEOUT_MS;
}

function createRemoteAsyncEngineHost(
  channel: RemoteEngineChannel,
  runtimePeerSeed: string | undefined,
): AsyncEngineHost {
  return createAsyncEngineHost(
    { dispatch: (requestBytes) => channel.callRawProto(requestBytes) },
    runtimePeerSeed,
  );
}

/**
 * Wraps an async remote native engine channel (Electrobun loopback bridge or
 * Capacitor Android/iOS plugin bridge) as an {@link EngineTransport} for
 * {@link createEngineClient}, routing all stateful `tearleads.engine.*` RPCs
 * over binary Protobuf (`channel.callRawProto`).
 */
export function createRemoteEngineTransport(
  channel: RemoteEngineChannel,
  options: CreateRemoteEngineTransportOptions = {},
): EngineTransport {
  const pushHub = new CoLocatedRustPushEventHub({});
  const batcher: EngineInvalidationBatcher = { pendingSlices: null };
  const closeChannelOnClose = options.closeChannelOnClose ?? true;
  const closeTimeoutMs = resolveCloseTimeoutMs(options.closeTimeoutMs);
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const engine = createRemoteAsyncEngineHost(channel, options.runtimePeerSeed);

  const runSerialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(() => {
      if (closed) {
        throw new Error("Remote Rust engine transport is closed.");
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
        engine,
        options.syncNetwork,
        pushHub,
        batcher,
        runSerializedSync,
      )
    : undefined;

  let closePromise: Promise<boolean> | null = null;
  const closeTransportAndDrain = (): Promise<boolean> => {
    closePromise ??= (async () => {
      closed = true;
      syncRunner?.stop();
      pushHub.clear();
      const drained = await drainQueueWithTimeout(queue, closeTimeoutMs);
      if (closeChannelOnClose) {
        await channel.close?.();
      }
      return drained;
    })();
    return closePromise;
  };

  return {
    async close() {
      await closeTransportAndDrain();
    },
    isClosed: () => closed,
    ...(options.deleteDatabase
      ? {
          async deleteDatabase() {
            const drained = await closeTransportAndDrain();
            if (!drained) {
              throw new Error(
                `Timed out after ${closeTimeoutMs}ms waiting for in-flight remote engine RPCs to drain before deleting database.`,
              );
            }
            await options.deleteDatabase?.();
          },
        }
      : {}),
    execute(command: EngineClientCommand): Promise<EngineClientCommandResult> {
      return runSerialized(async () => {
        assertLocalSeedingAllowed(command.method, options.allowLocalSeeding);
        return executeRemoteCommand(
          engine,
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
