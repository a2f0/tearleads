import {
  createBrowserEngineIdentityKeys,
  createBrowserRustEngineClient,
  createEngineClient,
  createNativeEngineIdentityKeys,
  createRemoteEngineTransport,
  type EngineClient,
  type EngineIdentityKeys,
  type RemoteEngineOpenOptions,
  remoteEngineOpenParams,
} from "@tearleads/client-sdk";
import { deleteBrowserRustEngineDatabase } from "@tearleads/client-sdk/sqlite";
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

/**
 * Opens a reactive {@link EngineClient} backed by Capacitor's native
 * `TearleadsEngine.engineRpc` bridge (Android JNI + iOS Swift C-ABI over
 * `libtearleads_native`).
 */
export async function createCapacitorNativeEngineClient(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
  options: CreateEngineClientOptions,
): Promise<EngineClient> {
  const connectionId = crypto.randomUUID();
  await openCapacitorNativeConnection(plugin, connectionId, options);

  const transport = createRemoteEngineTransport(
    {
      callRawProto: (requestBytes) =>
        callCapacitorNativeEngine(plugin, connectionId, requestBytes),
      async close() {
        await plugin.engineRpc({ connectionId, method: "close" });
      },
    },
    {
      closeChannelOnClose: true,
      deleteDatabase: () => runCapacitorEngineDelete(plugin, connectionId),
      runtimePeerSeed: options.runtimePeerSeed,
      syncNetwork: {},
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
