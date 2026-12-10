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
import type {
  EngineClientCommand,
  EngineClientCommandResult,
  EngineTransport,
} from "./engineClientTypes";
import { dispatchAsyncRustEngineCommand } from "./remoteEngineDispatch";

const REMOTE_BLOB_KEY_HKDF_SALT = new TextEncoder().encode(
  "tearleads.engine-worker.local-blob-key.hkdf-salt.v1",
);

/**
 * Derives a deterministic 32-byte AES-256-GCM local blob encryption key from a
 * vault's database key and scope key using the same HKDF-SHA256 domain
 * separation as `/engine-worker.js`.
 */
export async function deriveRemoteEngineBlobKey(
  key: string,
  scopeKey: string,
): Promise<Uint8Array> {
  const keyBytes = new TextEncoder().encode(key);
  try {
    const baseKey = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      "HKDF",
      false,
      ["deriveBits"],
    );
    const info = new TextEncoder().encode(
      `tearleads.engine-worker.local-blob-key.v1:${scopeKey}`,
    );
    const bits = await crypto.subtle.deriveBits(
      {
        hash: "SHA-256",
        info,
        name: "HKDF",
        salt: REMOTE_BLOB_KEY_HKDF_SALT,
      },
      baseKey,
      256,
    );
    return new Uint8Array(bits);
  } finally {
    keyBytes.fill(0);
  }
}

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
): Promise<EngineClientCommandResult> {
  const before = READ_ONLY_METHODS.has(command.method)
    ? null
    : indexEngineSliceRevisions(await engine.listSliceRevisions());
  const collected = new Set<string>();
  batcher.pendingSlices = collected;
  let result: EngineClientCommandResult;
  try {
    result = await dispatchAsyncRustEngineCommand(engine, command, syncRunner);
  } finally {
    batcher.pendingSlices = null;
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
  if (collected.size > 0) {
    pushHub.emitInvalidation(Array.from(collected));
  }
  if (result.kind === "syncStatus" && !syncRunner) {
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
      await queue;
      if (closeChannelOnClose) {
        await channel.close?.();
      }
    },
    execute(command: EngineClientCommand): Promise<EngineClientCommandResult> {
      return runSerialized(() =>
        executeRemoteCommand(engine, command, pushHub, batcher, syncRunner),
      );
    },
    subscribePushEvents(handlers) {
      return pushHub.subscribe(handlers);
    },
  };
}
