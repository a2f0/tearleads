import {
  type AsyncEngineHost,
  createAsyncEngineHost,
  diffEngineSliceRevisions,
  type EngineWasmSyncStatus,
  indexEngineSliceRevisions,
  unwrapEngineResponseEnvelope,
} from "@tearleads/core/engine-wasm";
import { CoLocatedRustPushEventHub } from "../sqlite/engine-worker/coLocatedRustPushHub";
import {
  CoLocatedRustSyncEffectRunner,
  type CoLocatedSyncNetworkOptions,
} from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { deriveLocalEngineBlobKey } from "../sqlite/engine-worker/localEngineBlobKey";
import type {
  EngineClientCommand,
  EngineClientCommandResult,
  EngineTransport,
} from "./engineClientTypes";
import { dispatchAsyncRustEngineCommand } from "./remoteEngineDispatch";

export { deriveLocalEngineBlobKey as deriveRemoteEngineBlobKey };

/**
 * Low-level async JSON-RPC channel bridging a WebView renderer (Electrobun or
 * Capacitor) to a native `tearleads_native_engine_call` handle in the host
 * process.
 */
export interface RemoteEngineChannel {
  /**
   * Sends one raw JSON command string (`{"method":...,"params":...}`) to
   * `tearleads_native_engine_call` and returns the raw UTF-8 JSON response
   * envelope (`{"ok":true,"result":{...}}` or `{"ok":false,"error":{...}}`).
   */
  callRawJson(requestJson: string): Promise<string>;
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
}

const DEFAULT_CLOSE_TIMEOUT_MS = 5000;

async function drainQueueWithTimeout(
  queue: Promise<void>,
  timeoutMs: number,
): Promise<void> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      queue,
      new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}

const READ_ONLY_METHODS: ReadonlySet<EngineClientCommand["method"]> = new Set<
  EngineClientCommand["method"]
>([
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

interface RemoteInvalidationBatcher {
  pendingSlices: Set<string> | null;
}

function createRemoteSyncRunner(
  engine: AsyncEngineHost,
  syncNetwork: CoLocatedSyncNetworkOptions,
  pushHub: CoLocatedRustPushEventHub,
  batcher: RemoteInvalidationBatcher,
  runSerializedSync: (fn: () => Promise<unknown> | unknown) => Promise<void>,
): CoLocatedRustSyncEffectRunner {
  return new CoLocatedRustSyncEffectRunner(
    {
      runSerializedSyncCallback: (fn) => runSerializedSync(() => fn(engine)),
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

async function executeRemoteCommand(
  engine: AsyncEngineHost,
  command: EngineClientCommand,
  pushHub: CoLocatedRustPushEventHub,
  batcher: RemoteInvalidationBatcher,
  syncRunner: CoLocatedRustSyncEffectRunner | undefined,
  isClosed: () => boolean,
): Promise<EngineClientCommandResult> {
  const before = READ_ONLY_METHODS.has(command.method)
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
  if (before !== null) {
    for (const slice of diffEngineSliceRevisions(
      before,
      await engine.listSliceRevisions(),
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
  if (!isClosed() && result.kind === "syncStatus" && !syncRunner) {
    pushHub.emitSyncStatus(result.status);
  }
  return result;
}

/**
 * Wraps an async remote native engine JSON-RPC channel (Electrobun loopback
 * bridge or Capacitor Android/iOS plugin bridge) as an {@link EngineTransport}
 * for {@link createEngineClient}.
 */
export function createRemoteEngineTransport(
  channel: RemoteEngineChannel,
  options: CreateRemoteEngineTransportOptions = {},
): EngineTransport {
  const pushHub = new CoLocatedRustPushEventHub({});
  const batcher: RemoteInvalidationBatcher = { pendingSlices: null };
  const closeChannelOnClose = options.closeChannelOnClose ?? true;
  const closeTimeoutMs =
    typeof options.closeTimeoutMs === "number" &&
    Number.isFinite(options.closeTimeoutMs) &&
    options.closeTimeoutMs >= 0
      ? options.closeTimeoutMs
      : DEFAULT_CLOSE_TIMEOUT_MS;
  let closed = false;
  let queue: Promise<void> = Promise.resolve();

  const engine = createAsyncEngineHost(async (method, params) => {
    const raw = await channel.callRawJson(JSON.stringify({ method, params }));
    const parsed: unknown = JSON.parse(raw);
    return unwrapEngineResponseEnvelope(parsed);
  }, options.runtimePeerSeed);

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
    ? createRemoteSyncRunner(
        engine,
        options.syncNetwork,
        pushHub,
        batcher,
        runSerializedSync,
      )
    : undefined;

  return {
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      syncRunner?.stop();
      pushHub.clear();
      await drainQueueWithTimeout(queue, closeTimeoutMs);
      if (closeChannelOnClose) {
        await channel.close?.();
      }
    },
    execute(command: EngineClientCommand): Promise<EngineClientCommandResult> {
      return runSerialized(() =>
        executeRemoteCommand(
          engine,
          command,
          pushHub,
          batcher,
          syncRunner,
          () => closed,
        ),
      );
    },
    subscribePushEvents(handlers) {
      return pushHub.subscribe(handlers);
    },
  };
}
