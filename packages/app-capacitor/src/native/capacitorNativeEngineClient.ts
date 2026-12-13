import {
  createBrowserRustEngineClient,
  createEngineClient,
  createRemoteEngineTransport,
  deriveRemoteEngineBlobKey,
  type EngineClient,
} from "@tearleads/client-sdk";
import { deleteBrowserRustEngineDatabase } from "@tearleads/client-sdk/sqlite";
import { bytesToBase64 } from "@tearleads/encoding";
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
  readonly responseJson?: string;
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
  const responseJson = Reflect.get(parsed, "responseJson");
  return {
    ...(typeof message === "string" ? { message } : {}),
    ok,
    ...(typeof responseJson === "string" ? { responseJson } : {}),
  };
}

async function openCapacitorNativeConnection(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
  connectionId: string,
  options: Pick<
    CreateEngineClientOptions,
    | "blobKey"
    | "blobNamespace"
    | "dbName"
    | "key"
    | "persistence"
    | "runtimePeerSeed"
    | "scopeKey"
  >,
): Promise<void> {
  let blobKeyBytes: Uint8Array | null = null;
  try {
    let blobKeyBase64: string | undefined;
    if (options.persistence === "opfs-sahpool") {
      blobKeyBytes = options.blobKey
        ? options.blobKey.slice()
        : await deriveRemoteEngineBlobKey(options.key, options.scopeKey);
      blobKeyBase64 = bytesToBase64(blobKeyBytes);
    }
    const openResult = await plugin.engineRpc({
      connectionId,
      method: "open",
      paramsJson: JSON.stringify({
        ...(blobKeyBase64 !== undefined ? { blobKeyBase64 } : {}),
        blobNamespace: options.blobNamespace ?? options.scopeKey,
        cipher: "chacha20",
        dbName: options.dbName,
        key: options.key,
        persistence: options.persistence,
        ...(options.runtimePeerSeed !== undefined
          ? { runtimePeerSeed: options.runtimePeerSeed }
          : {}),
      }),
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
  } finally {
    blobKeyBytes?.fill(0);
  }
}

async function runCapacitorEngineDelete(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
  connectionId: string,
): Promise<void> {
  const result = await plugin.engineRpc({
    connectionId,
    method: "delete",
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
 * `libtearleads_native` ABI v4).
 */
export async function createCapacitorNativeEngineClient(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
  options: CreateEngineClientOptions,
): Promise<EngineClient> {
  const connectionId = crypto.randomUUID();
  await openCapacitorNativeConnection(plugin, connectionId, options);

  const transport = createRemoteEngineTransport(
    {
      async callRawJson(requestJson) {
        const result = await plugin.engineRpc({
          connectionId,
          method: "call",
          paramsJson: JSON.stringify({ requestJson }),
        });
        const parsed = parseEngineRpcResponse(result.responseJson);
        if (!parsed.ok || typeof parsed.responseJson !== "string") {
          throw new Error(
            parsed.message ?? "Capacitor native Rust engine command failed.",
          );
        }
        return parsed.responseJson;
      },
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
 * encrypted blob directory by opening a short-lived handle with the SQLite
 * cipher key and immediately issuing `method: "delete"`.
 */
export async function deleteCapacitorNativeEngineDatabase(
  plugin: Pick<TearleadsEnginePlugin, "engineRpc">,
  options: DeleteEngineDatabaseOptions,
): Promise<void> {
  if (options.persistence === "memory") return;
  if (!options.key || options.key.length === 0) {
    throw new Error(
      "Deleting an unopened Capacitor native Rust engine database requires the SQLite cipher key.",
    );
  }
  const connectionId = crypto.randomUUID();
  let openError: unknown;
  try {
    await openCapacitorNativeConnection(plugin, connectionId, {
      dbName: options.dbName,
      key: options.key,
      persistence: "opfs-sahpool",
      scopeKey: options.scopeKey,
    });
  } catch (error) {
    // Native iOS/Android managers remember the persistent target before opening
    // SQLite so `method: "delete"` can still remove a corrupt or mismatched-key
    // vault on the same `connectionId` even when `open` failed.
    openError = error;
  }
  let deleted = false;
  try {
    await runCapacitorEngineDelete(plugin, connectionId);
    deleted = true;
  } catch (deleteError) {
    if (openError !== undefined) {
      throw openError;
    }
    throw deleteError;
  } finally {
    if (!deleted && openError === undefined) {
      await plugin
        .engineRpc({ connectionId, method: "close" })
        .catch(() => undefined);
    }
  }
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
