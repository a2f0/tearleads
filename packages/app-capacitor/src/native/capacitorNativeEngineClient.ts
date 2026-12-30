import {
  createBrowserEngineIdentityKeys,
  createBrowserRustEngineClient,
  createEngineClient,
  createNativeEngineIdentityKeys,
  createRemoteEngineTransport,
  type EngineClient,
  type EngineIdentityKeys,
  type NativeSyncPushEvent,
  type NativeSyncTransportSource,
  parseNativeSyncPushPayload,
  type RemoteEngineOpenOptions,
  remoteEngineOpenParams,
} from "@tearleads/client-sdk";
import {
  clearLoroLifetimeMarkers,
  deleteBrowserRustEngineDatabase,
} from "@tearleads/client-sdk/sqlite";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import type {
  CreateEngineClientOptions,
  DeleteEngineDatabaseOptions,
} from "app/host/AppHostConfig";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

// Root-absolute worker URL matching CAPACITOR_SQLITE_WORKER_URL so nested
// routes inside Capacitor WebViews resolve `/engine-worker.js` cleanly.
const CAPACITOR_ENGINE_WORKER_URL = "/engine-worker.js";

function parseEngineRpcResponse(rawJson: string): {
  readonly message?: string;
  readonly ok: boolean;
  readonly responseBase64?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error("TearleadsEngine.engineRpc returned invalid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("TearleadsEngine.engineRpc returned non-object JSON.");
  }
  const ok = Reflect.get(parsed, "ok");
  if (typeof ok !== "boolean") {
    throw new Error("TearleadsEngine.engineRpc returned missing ok flag.");
  }
  const message = Reflect.get(parsed, "message");
  const responseBase64 = Reflect.get(parsed, "responseBase64");
  return {
    ...(typeof message === "string" ? { message } : {}),
    ok,
    ...(typeof responseBase64 === "string" ? { responseBase64 } : {}),
  };
}

async function openCapacitorNativeConnection(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
  connectionId: string,
  options: RemoteEngineOpenOptions,
): Promise<void> {
  const openResult = await plugin.engineRpc({
    connectionId,
    method: "open",
    paramsJson: JSON.stringify(await remoteEngineOpenParams(options)),
  });
  let parsedOpen: ReturnType<typeof parseEngineRpcResponse>;
  try {
    parsedOpen = parseEngineRpcResponse(openResult.responseJson);
  } catch (parseError) {
    await plugin
      .engineRpc({ connectionId, method: "close" })
      .catch(() => undefined);
    throw parseError;
  }
  if (!parsedOpen.ok) {
    throw new Error(
      parsedOpen.message ?? "Failed to open Capacitor native Rust engine.",
    );
  }
}

async function callCapacitorNativeEngine(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
  connectionId: string,
  requestBytes: Uint8Array,
): Promise<Uint8Array> {
  const result = await plugin.engineRpc({
    connectionId,
    method: "callProto",
    paramsJson: JSON.stringify({
      requestBase64: bytesToBase64(requestBytes),
    }),
  });
  const parsed = parseEngineRpcResponse(result.responseJson);
  if (!parsed.ok || typeof parsed.responseBase64 !== "string") {
    throw new Error(
      parsed.message ?? "Capacitor native Rust engine command failed.",
    );
  }
  return base64ToBytes(parsed.responseBase64);
}

/** Creates and derives identity keys in a native engine. */
export function createCapacitorNativeEngineIdentityKeys(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
): EngineIdentityKeys {
  return createNativeEngineIdentityKeys({
    call: (connectionId, requestBytes) =>
      callCapacitorNativeEngine(plugin, connectionId, requestBytes),
    async close(connectionId) {
      await plugin.engineRpc({ connectionId, method: "close" });
    },
    open: (connectionId, options) =>
      openCapacitorNativeConnection(plugin, connectionId, options),
  });
}

/** Browser / non-native WebView fallback for the same calls. */
export function createCapacitorWebEngineIdentityKeys(): EngineIdentityKeys {
  return createBrowserEngineIdentityKeys({
    workerUrl: CAPACITOR_ENGINE_WORKER_URL,
  });
}

async function runCapacitorEngineDelete(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
  connectionId: string,
  dbName?: string,
): Promise<void> {
  const result = await plugin.engineRpc({
    connectionId,
    method: "delete",
    ...(dbName !== undefined ? { paramsJson: JSON.stringify({ dbName }) } : {}),
  });
  const parsed = parseEngineRpcResponse(result.responseJson);
  if (!parsed.ok) {
    throw new Error(
      parsed.message ??
        "Failed to delete Capacitor native Rust engine database.",
    );
  }
}

const MAX_BUFFERED_PUSH_EVENTS = 1024;

interface NativeSyncSubscriptionBridge {
  readonly close: () => Promise<void>;
  readonly transport: NativeSyncTransportSource;
}

async function setupCapacitorNativeSync(
  plugin: Pick<TearleadsEnginePlugin, "addListener" | "engineRpc">,
  connectionId: string,
): Promise<NativeSyncSubscriptionBridge> {
  let closed = false;
  let subscriber: ((event: NativeSyncPushEvent) => void) | null = null;
  const buffered: NativeSyncPushEvent[] = [];

  const listenerHandle = await plugin.addListener("enginePush", (event) => {
    if (closed || event.connectionId !== connectionId) {
      return;
    }
    const batch = parseNativeSyncPushPayload(event.payloadJson);
    for (const item of batch) {
      if (subscriber) {
        subscriber(item);
      } else if (buffered.length < MAX_BUFFERED_PUSH_EVENTS) {
        buffered.push(item);
      }
    }
  });

  try {
    const result = await plugin.engineRpc({
      connectionId,
      method: "enableNativeSync",
      paramsJson: JSON.stringify({ enabled: true }),
    });
    const parsed = parseEngineRpcResponse(result.responseJson);
    if (!parsed.ok) {
      throw new Error(
        parsed.message ?? "Failed to enable Capacitor native Rust sync driver.",
      );
    }
  } catch (error) {
    closed = true;
    buffered.length = 0;
    await listenerHandle.remove().catch(() => undefined);
    throw error;
  }

  return {
    async close() {
      closed = true;
      subscriber = null;
      buffered.length = 0;
      await listenerHandle.remove().catch(() => undefined);
    },
    transport: {
      subscribe(listener) {
        subscriber = listener;
        if (buffered.length > 0) {
          const pending = buffered.splice(0, buffered.length);
          for (const item of pending) {
            if (subscriber === listener && !closed) {
              listener(item);
            }
          }
        }
        return () => {
          if (subscriber === listener) {
            subscriber = null;
          }
        };
      },
    },
  };
}

/**
 * Opens a reactive {@link EngineClient} backed by Capacitor's native
 * `TearleadsEngine.engineRpc` bridge (Android JNI + iOS Swift C-ABI over
 * `libtearleads_native`) with the in-process Rust `NativeSyncDriver` enabled
 * for HTTP, WebSocket, and timer sync effects.
 */
export async function createCapacitorNativeEngineClient(
  plugin: Pick<TearleadsEnginePlugin, "addListener" | "engineRpc">,
  options: CreateEngineClientOptions,
): Promise<EngineClient> {
  const connectionId = crypto.randomUUID();
  await openCapacitorNativeConnection(plugin, connectionId, options);

  let nativeSync: NativeSyncSubscriptionBridge;
  try {
    nativeSync = await setupCapacitorNativeSync(plugin, connectionId);
  } catch (error) {
    await plugin
      .engineRpc({ connectionId, method: "close" })
      .catch(() => undefined);
    throw error;
  }

  const transport = createRemoteEngineTransport(
    {
      callRawProto: (requestBytes) =>
        callCapacitorNativeEngine(plugin, connectionId, requestBytes),
      async close() {
        try {
          await nativeSync.close();
        } finally {
          await plugin.engineRpc({ connectionId, method: "close" });
        }
      },
    },
    {
      closeChannelOnClose: true,
      deleteDatabase: () => runCapacitorEngineDelete(plugin, connectionId),
      loroLifetime: {
        dbName: options.dbName,
        persistence: options.persistence,
      },
      nativeSyncTransport: nativeSync.transport,
      runtimePeerSeed: options.runtimePeerSeed,
      transparencyTrustManifestJson: options.transparencyTrustManifestJson,
    },
  );
  return createEngineClient(transport);
}

/**
 * Deletes an unopened persistent Capacitor native Rust engine database and its
 * encrypted blob directory by `dbName` without requiring the SQLite cipher key
 * (handled by iOS/Android `TearleadsNativeEngineManager.handleDelete`, which
 * refuses while any active connection holds the vault open).
 */
export async function deleteCapacitorNativeEngineDatabase(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
  options: DeleteEngineDatabaseOptions,
): Promise<void> {
  if (options.persistence === "memory") return;
  await runCapacitorEngineDelete(plugin, crypto.randomUUID(), options.dbName);
  clearLoroLifetimeMarkers(options.dbName);
}

/**
 * Browser / non-native WebView fallback opening `/engine-worker.js` when
 * Capacitor runs in the dev shell or legacy WebView storage mode.
 */
export async function createCapacitorWebEngineClient(
  options: CreateEngineClientOptions,
): Promise<EngineClient> {
  return createBrowserRustEngineClient({
    ...options,
    workerUrl: CAPACITOR_ENGINE_WORKER_URL,
  });
}

/** Browser / non-native WebView unopened database delete fallback. */
export function deleteCapacitorWebEngineDatabase(
  options: DeleteEngineDatabaseOptions,
): Promise<void> {
  return deleteBrowserRustEngineDatabase({
    ...options,
    workerUrl: CAPACITOR_ENGINE_WORKER_URL,
  });
}
