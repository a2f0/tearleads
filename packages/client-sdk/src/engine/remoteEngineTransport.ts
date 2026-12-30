import {
  type AsyncEngineHost,
  createAsyncEngineHost,
  decodeEngineSyncStatusProto,
  diffEngineSliceRevisions,
  type EngineSliceId,
  indexEngineSliceRevisions,
} from "@tearleads/core/engine-wasm";
import { base64ToBytes } from "@tearleads/encoding";
import { dispatchAsyncRustEngineCommand } from "../sqlite/engine-worker/coLocatedRustAsyncDispatch";
import type { NativeSyncDispatchHooks } from "../sqlite/engine-worker/coLocatedRustDispatchSync";
import { assertLocalSeedingAllowed } from "../sqlite/engine-worker/coLocatedRustEngineMutationDispatch";
import { CoLocatedRustPushEventHub } from "../sqlite/engine-worker/coLocatedRustPushHub";
import type { EngineHttpMetricEvent } from "../sqlite/engine-worker/coLocatedRustSyncHttp";
import type {
  CoLocatedRustSyncEffectRunner,
  CoLocatedSyncNetworkOptions,
} from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import {
  createRemoteLoroHostLifetimeTracker,
  type RemoteEngineLoroLifetimeOptions,
  runWithLoroLifetime,
} from "../sqlite/engine-worker/loro-lifetime/loroHostLifetime";
import type {
  EngineClientCommand,
  EngineClientCommandResult,
  EngineTransport,
} from "./engineClientTypes";
import { ENGINE_READ_ONLY_METHODS } from "./engineReadOnlyMethods";
import {
  createOptionalTransportSyncRunner,
  type EngineInvalidationBatcher,
  extractCommandSyncStatus,
} from "./engineTransportSyncHelpers";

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

/**
 * Push event emitted by the in-process Rust `NativeSyncDriver`
 * (`tearleads_native_engine_poll_events`).
 */
export type NativeSyncPushEvent =
  | {
      readonly sliceKeys: ReadonlyArray<string>;
      readonly type: "invalidateSlices";
    }
  | {
      readonly statusProtoBase64: string;
      readonly type: "syncStatus";
    }
  | {
      readonly organizationId: string;
      readonly type: "paymentRequired";
    }
  | {
      readonly event: EngineHttpMetricEvent;
      readonly type: "httpMetric";
    }
  | {
      readonly message: string;
      readonly type: "syncError";
    }
  | {
      readonly message: string;
      readonly type: "syncTrace";
    };

/**
 * Push-event subscription source for a remote engine whose sync effects run
 * natively in Rust (`NativeSyncDriver`) rather than via JS `syncNetwork`.
 */
export interface NativeSyncTransportSource {
  subscribe(listener: (event: NativeSyncPushEvent) => void): () => void;
}

export type { RemoteEngineLoroLifetimeOptions };

export interface CreateRemoteEngineTransportOptions {
  /** Optional device-local CRDT peer seed forwarded to `saveDocument`. */
  readonly runtimePeerSeed?: string | undefined;
  /** Optional network/timer bindings for driving Rust sync effects from the renderer. */
  readonly syncNetwork?: CoLocatedSyncNetworkOptions | undefined;
  /**
   * Optional native Rust sync push-event source (mutually exclusive with
   * {@link syncNetwork}). When set, sync HTTP/WebSocket/timer effects run
   * inside `libtearleads_native` and pushed events route directly into the
   * transport's push hub.
   */
  readonly nativeSyncTransport?: NativeSyncTransportSource | undefined;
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
  /** Optional host clean-exit marker config enabling `LoroWindowPolicy::CountVisibleDeaths`. */
  readonly loroLifetime?: RemoteEngineLoroLifetimeOptions | undefined;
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
  nativeSync?: NativeSyncDispatchHooks,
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
      nativeSync,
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
    if (nativeSync) {
      nativeSync.onSyncStatus(syncStatus);
    } else {
      pushHub.emitSyncStatus(syncStatus);
    }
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

function dispatchNativeSyncPushEvent(
  event: NativeSyncPushEvent,
  pushHub: CoLocatedRustPushEventHub,
  onLifecycleActiveChange: (active: boolean) => void,
): void {
  switch (event.type) {
    case "invalidateSlices":
      if (event.sliceKeys.length > 0) {
        pushHub.emitInvalidation(event.sliceKeys);
      }
      return;
    case "syncStatus":
      try {
        const bytes = base64ToBytes(event.statusProtoBase64);
        const decoded = decodeEngineSyncStatusProto(bytes);
        onLifecycleActiveChange(decoded.lifecycle === "active");
        pushHub.emitSyncStatus(decoded);
      } catch (error: unknown) {
        const message =
          error instanceof Error ? error.message : "Invalid syncStatus proto.";
        pushHub.emitSyncError(
          `Failed to decode native syncStatus push event: ${message}`,
        );
      }
      return;
    case "paymentRequired":
      pushHub.emitPaymentRequired(event.organizationId);
      return;
    case "httpMetric":
      pushHub.emitHttpMetric(event.event);
      return;
    case "syncError":
      pushHub.emitSyncError(event.message);
      return;
    case "syncTrace":
      pushHub.emitSyncTrace(event.message);
      return;
  }
}

function subscribeNativeSyncPush(
  source: NativeSyncTransportSource | undefined,
  isClosed: () => boolean,
  pushHub: CoLocatedRustPushEventHub,
  onLifecycleActiveChange: (active: boolean) => void,
): (() => void) | undefined {
  return source?.subscribe((event) => {
    if (!isClosed()) {
      dispatchNativeSyncPushEvent(event, pushHub, onLifecycleActiveChange);
    }
  });
}

function createRemoteTransportCloser(input: {
  readonly channel: RemoteEngineChannel;
  readonly closeChannelOnClose: boolean;
  readonly closeTimeoutMs: number;
  readonly getQueue: () => Promise<void>;
  readonly markClosed: () => void;
  readonly pushHub: CoLocatedRustPushEventHub;
  readonly syncRunner: CoLocatedRustSyncEffectRunner | undefined;
  readonly unsubscribeNativePush: (() => void) | undefined;
}): () => Promise<boolean> {
  let closePromise: Promise<boolean> | null = null;
  return () => {
    closePromise ??= (async () => {
      input.markClosed();
      input.unsubscribeNativePush?.();
      input.syncRunner?.stop();
      input.pushHub.clear();
      const drained = await drainQueueWithTimeout(
        input.getQueue(),
        input.closeTimeoutMs,
      );
      if (input.closeChannelOnClose) {
        await input.channel.close?.();
      }
      return drained;
    })();
    return closePromise;
  };
}

function createRemoteDeleteHandler(
  deleteDatabase: (() => Promise<void> | void) | undefined,
  closeTransportAndDrain: () => Promise<boolean>,
  closeTimeoutMs: number,
): Partial<Pick<EngineTransport, "deleteDatabase">> {
  if (!deleteDatabase) return {};
  return {
    async deleteDatabase() {
      const drained = await closeTransportAndDrain();
      if (!drained) {
        throw new Error(
          `Timed out after ${closeTimeoutMs}ms waiting for in-flight remote engine RPCs to drain before deleting database.`,
        );
      }
      await deleteDatabase();
    },
  };
}

function createNativeSyncState(
  source: NativeSyncTransportSource | undefined,
  isClosed: () => boolean,
  pushHub: CoLocatedRustPushEventHub,
): {
  readonly hooks: NativeSyncDispatchHooks | undefined;
  readonly markInactive: () => void;
  readonly unsubscribe: (() => void) | undefined;
} {
  if (!source) {
    return {
      hooks: undefined,
      markInactive: () => undefined,
      unsubscribe: undefined,
    };
  }
  let active = false;
  const unsubscribe = subscribeNativeSyncPush(
    source,
    isClosed,
    pushHub,
    (next) => {
      active = next;
    },
  );
  return {
    hooks: {
      isSyncActive: () => active,
      onSyncError: (message) => {
        pushHub.emitSyncError(message);
      },
      onSyncStatus: (status) => {
        active = status.lifecycle === "active";
        pushHub.emitSyncStatus(status);
      },
    },
    markInactive: () => {
      active = false;
    },
    unsubscribe,
  };
}

function createSerializedCommandRunner(
  getQueue: () => Promise<void>,
  setQueue: (next: Promise<void>) => void,
  isClosed: () => boolean,
): <T>(fn: () => Promise<T>) => Promise<T> {
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = getQueue().then(() => {
      if (isClosed()) {
        throw new Error("Remote Rust engine transport is closed.");
      }
      return fn();
    });
    setQueue(
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  };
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
  if (options.syncNetwork && options.nativeSyncTransport) {
    throw new Error(
      "createRemoteEngineTransport cannot configure both syncNetwork and nativeSyncTransport.",
    );
  }
  const pushHub = new CoLocatedRustPushEventHub({});
  const batcher: EngineInvalidationBatcher = { pendingSlices: null };
  const closeChannelOnClose = options.closeChannelOnClose ?? true;
  const closeTimeoutMs = resolveCloseTimeoutMs(options.closeTimeoutMs);
  const loroLifetime = createRemoteLoroHostLifetimeTracker(
    options.loroLifetime,
  );
  let closed = false;
  let queue: Promise<void> = Promise.resolve();
  const engine = createRemoteAsyncEngineHost(channel, options.runtimePeerSeed);
  const nativeSync = createNativeSyncState(
    options.nativeSyncTransport,
    () => closed,
    pushHub,
  );
  const getQueue = () => queue;
  const setQueue = (next: Promise<void>) => {
    queue = next;
  };
  const isClosed = () => closed;
  const runSerialized = createSerializedCommandRunner(
    getQueue,
    setQueue,
    isClosed,
  );
  const syncRunner = createOptionalTransportSyncRunner(
    engine,
    options.syncNetwork,
    pushHub,
    batcher,
    getQueue,
    setQueue,
    isClosed,
  );
  const closeTransportAndDrain = createRemoteTransportCloser({
    channel,
    closeChannelOnClose,
    closeTimeoutMs,
    getQueue,
    markClosed: () => {
      closed = true;
      loroLifetime?.markCleanExit();
      nativeSync.markInactive();
    },
    pushHub,
    syncRunner,
    unsubscribeNativePush: nativeSync.unsubscribe,
  });
  return {
    close: async () => {
      await closeTransportAndDrain();
    },
    isClosed,
    ...createRemoteDeleteHandler(
      options.deleteDatabase,
      closeTransportAndDrain,
      closeTimeoutMs,
    ),
    execute: (command) =>
      runSerialized(() => {
        assertLocalSeedingAllowed(command.method, options.allowLocalSeeding);
        return runWithLoroLifetime(loroLifetime, command, (enriched) =>
          executeRemoteCommand(
            engine,
            enriched,
            pushHub,
            batcher,
            syncRunner,
            isClosed,
            nativeSync.hooks,
          ),
        );
      }),
    subscribePushEvents: (handlers) => pushHub.subscribe(handlers),
  };
}
