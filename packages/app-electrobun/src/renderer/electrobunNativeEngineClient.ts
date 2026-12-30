import {
  createEngineClient,
  createNativeEngineIdentityKeys,
  createRemoteEngineTransport,
  type EngineClient,
  type EngineIdentityKeys,
  remoteEngineOpenParams,
} from "@tearleads/client-sdk";
import { clearLoroLifetimeMarkers } from "@tearleads/client-sdk/sqlite";
import type {
  CreateEngineClientOptions,
  DeleteEngineDatabaseOptions,
} from "app/host/AppHostConfig";
import {
  ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER,
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
} from "../nativeBridgeProtocol";
import {
  type ElectrobunNativeSyncBridge,
  setupElectrobunNativeSync,
} from "./electrobunNativeSync";
import {
  type ElectrobunNativeEngineClientEvent,
  type ElectrobunNativeEngineClientState,
  INITIAL_ELECTROBUN_NATIVE_ENGINE_CLIENT_STATE,
  transitionElectrobunNativeEngineClientState,
} from "./electrobunNativeSyncState";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

const UNEXPECTED_CLOSE_RELOAD_STORAGE_KEY =
  "tearleads:electrobun:native-sync-reload-at";
const UNEXPECTED_CLOSE_RELOAD_COOLDOWN_MS = 30_000;

function parseRpcEnvelope(raw: unknown): {
  readonly message?: string;
  readonly ok: boolean;
} {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Electrobun native engine returned malformed RPC payload.");
  }
  const ok = Reflect.get(raw, "ok");
  if (typeof ok !== "boolean") {
    throw new Error("Electrobun native engine returned missing ok flag.");
  }
  const message = Reflect.get(raw, "message");
  return {
    ...(typeof message === "string" ? { message } : {}),
    ok,
  };
}

async function openElectrobunNativeConnection(
  bridge: ElectrobunNativeBridgeClient,
  connectionId: string,
  options: CreateEngineClientOptions,
): Promise<void> {
  const rawOpen = await bridge.postJson(ELECTROBUN_NATIVE_ENGINE_PATH, {
    connectionId,
    method: "open",
    params: await remoteEngineOpenParams(options),
  });
  let openEnvelope: ReturnType<typeof parseRpcEnvelope>;
  try {
    openEnvelope = parseRpcEnvelope(rawOpen);
  } catch (parseError) {
    await closeElectrobunNativeConnection(bridge, connectionId).catch(
      () => undefined,
    );
    throw parseError;
  }
  if (!openEnvelope.ok) {
    throw new Error(
      openEnvelope.message ?? "Failed to open Electrobun native Rust engine.",
    );
  }
}

function callElectrobunNativeEngine(
  bridge: ElectrobunNativeBridgeClient,
  connectionId: string,
  requestBytes: Uint8Array,
): Promise<Uint8Array> {
  return bridge.postBinary(ELECTROBUN_NATIVE_ENGINE_PROTO_PATH, requestBytes, {
    [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: connectionId,
  });
}

async function closeElectrobunNativeConnection(
  bridge: ElectrobunNativeBridgeClient,
  connectionId: string,
): Promise<void> {
  await bridge.postJson(
    ELECTROBUN_NATIVE_ENGINE_PATH,
    { connectionId, method: "close" },
    { keepalive: true },
  );
}

/** Creates and derives identity keys in a native engine. */
export function createElectrobunNativeEngineIdentityKeys(
  bridge: ElectrobunNativeBridgeClient,
): EngineIdentityKeys {
  return createNativeEngineIdentityKeys({
    call: (connectionId, requestBytes) =>
      callElectrobunNativeEngine(bridge, connectionId, requestBytes),
    close: (connectionId) =>
      closeElectrobunNativeConnection(bridge, connectionId),
    open: (connectionId, options) =>
      openElectrobunNativeConnection(bridge, connectionId, options),
  });
}

function canTriggerAutomaticReload(nowMs = Date.now()): boolean {
  try {
    const storage = globalThis.sessionStorage;
    if (!storage) {
      return true;
    }
    const raw = storage.getItem(UNEXPECTED_CLOSE_RELOAD_STORAGE_KEY);
    const lastMs = raw === null ? Number.NaN : Number(raw);
    if (
      Number.isFinite(lastMs) &&
      nowMs - lastMs >= 0 &&
      nowMs - lastMs < UNEXPECTED_CLOSE_RELOAD_COOLDOWN_MS
    ) {
      return false;
    }
    storage.setItem(UNEXPECTED_CLOSE_RELOAD_STORAGE_KEY, String(nowMs));
    return true;
  } catch {
    return true;
  }
}

function reloadRendererOnUnexpectedClose(): void {
  const reload = globalThis.location?.reload;
  if (typeof reload === "function" && canTriggerAutomaticReload()) {
    reload.call(globalThis.location);
  }
}

function startupAbortMessage(
  status: ElectrobunNativeEngineClientState["status"],
): string | null {
  switch (status) {
    case "hidden":
      return "Electrobun native engine setup aborted by pagehide.";
    case "server-closed":
      return "Electrobun native engine closed unexpectedly during setup.";
    case "closing":
      return "Electrobun native engine setup cancelled.";
    default:
      return null;
  }
}

function registerPageHideTeardown(onHide: () => void): () => void {
  if (
    typeof globalThis.addEventListener !== "function" ||
    typeof globalThis.removeEventListener !== "function"
  ) {
    return () => undefined;
  }
  let cleaned = false;
  const handlePageHide = () => {
    cleanup();
    onHide();
  };
  const cleanup = () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    globalThis.removeEventListener("pagehide", handlePageHide);
  };
  globalThis.addEventListener("pagehide", handlePageHide);
  return cleanup;
}

async function openAndEnableNativeSync(input: {
  readonly bridge: ElectrobunNativeBridgeClient;
  readonly connectionId: string;
  readonly getStatus: () => ElectrobunNativeEngineClientState["status"];
  readonly onUnexpectedClose: () => void;
  readonly options: CreateEngineClientOptions;
}): Promise<ElectrobunNativeSyncBridge> {
  await openElectrobunNativeConnection(
    input.bridge,
    input.connectionId,
    input.options,
  );
  const afterOpenAbort = startupAbortMessage(input.getStatus());
  if (afterOpenAbort !== null) {
    await closeElectrobunNativeConnection(
      input.bridge,
      input.connectionId,
    ).catch(() => undefined);
    throw new Error(afterOpenAbort);
  }
  let nativeSync: ElectrobunNativeSyncBridge;
  try {
    nativeSync = await setupElectrobunNativeSync(
      input.bridge,
      input.connectionId,
      { onUnexpectedClose: input.onUnexpectedClose },
    );
  } catch (error) {
    await closeElectrobunNativeConnection(
      input.bridge,
      input.connectionId,
    ).catch(() => undefined);
    throw error;
  }
  const afterSyncAbort = startupAbortMessage(input.getStatus());
  if (afterSyncAbort !== null) {
    await nativeSync.close().catch(() => undefined);
    await closeElectrobunNativeConnection(
      input.bridge,
      input.connectionId,
    ).catch(() => undefined);
    throw new Error(afterSyncAbort);
  }
  return nativeSync;
}

/**
 * Opens a reactive {@link EngineClient} backed by Electrobun's Bun main-process
 * native Rust engine bridge (`/__electrobun/native/engine`) with the in-process
 * Rust `NativeSyncDriver` enabled for HTTP, WebSocket, and timer sync effects.
 */
export async function createElectrobunNativeEngineClient(
  bridge: ElectrobunNativeBridgeClient,
  options: CreateEngineClientOptions,
): Promise<EngineClient> {
  const connectionId = crypto.randomUUID();
  let clientState: ElectrobunNativeEngineClientState =
    INITIAL_ELECTROBUN_NATIVE_ENGINE_CLIENT_STATE;
  let nativeSync: ElectrobunNativeSyncBridge | null = null;
  let detachLoroLifetimeOnCrash: (() => void) | null = null;

  const dispatchClientEvent = (event: ElectrobunNativeEngineClientEvent) => {
    const transition = transitionElectrobunNativeEngineClientState(
      clientState,
      event,
    );
    clientState = transition.state;
    if (transition.shouldRemovePageHide) {
      cleanupPageHide();
    }
    return transition;
  };

  // Register before `open` so a reload during startup still tears down the
  // main-process decrypted SQLite handle and NativeSyncDriver immediately.
  const cleanupPageHide = registerPageHideTeardown(() => {
    const transition = dispatchClientEvent({ type: "pagehide" });
    if (transition.shouldCloseHandle) {
      void nativeSync?.close();
      void closeElectrobunNativeConnection(bridge, connectionId).catch(
        () => undefined,
      );
    }
  });

  try {
    nativeSync = await openAndEnableNativeSync({
      bridge,
      connectionId,
      getStatus: () => clientState.status,
      onUnexpectedClose: () => {
        // Detach before location.reload() fires pagehide so a visible native crash counts.
        detachLoroLifetimeOnCrash?.();
        const transition = dispatchClientEvent({ type: "server-closed" });
        if (transition.shouldCloseHandle) {
          void closeElectrobunNativeConnection(bridge, connectionId).catch(
            () => undefined,
          );
        }
        if (transition.shouldReload) {
          reloadRendererOnUnexpectedClose();
        }
      },
      options,
    });
    dispatchClientEvent({ type: "opened" });
  } catch (error) {
    cleanupPageHide();
    throw error;
  }

  const activeSync = nativeSync;
  const transport = createRemoteEngineTransport(
    {
      callRawProto: (requestBytes) =>
        callElectrobunNativeEngine(bridge, connectionId, requestBytes),
      async close() {
        const transition = dispatchClientEvent({ type: "close" });
        try {
          await activeSync.close();
        } finally {
          if (transition.shouldCloseHandle) {
            await closeElectrobunNativeConnection(bridge, connectionId);
          }
        }
      },
    },
    {
      closeChannelOnClose: true,
      deleteDatabase: () => postElectrobunEngineDelete(bridge, connectionId),
      loroLifetime: {
        dbName: options.dbName,
        persistence: options.persistence,
        registerCrashDetach: (detach) => {
          detachLoroLifetimeOnCrash = detach;
        },
      },
      nativeSyncTransport: activeSync.transport,
      runtimePeerSeed: options.runtimePeerSeed,
      transparencyTrustManifestJson: options.transparencyTrustManifestJson,
    },
  );
  return createEngineClient(transport);
}

async function postElectrobunEngineDelete(
  bridge: ElectrobunNativeBridgeClient,
  connectionId: string,
  dbName?: string,
): Promise<void> {
  const envelope = parseRpcEnvelope(
    await bridge.postJson(
      ELECTROBUN_NATIVE_ENGINE_PATH,
      {
        connectionId,
        method: "delete",
        ...(dbName !== undefined ? { params: { dbName } } : {}),
      },
      { keepalive: true },
    ),
  );
  if (!envelope.ok) {
    throw new Error(
      envelope.message ??
        "Failed to delete Electrobun native Rust engine database.",
    );
  }
}

/**
 * Deletes an unopened persistent Electrobun native Rust engine database and
 * its encrypted blob directory by `dbName`.
 */
export async function deleteElectrobunNativeEngineDatabase(
  bridge: ElectrobunNativeBridgeClient,
  options: DeleteEngineDatabaseOptions,
): Promise<void> {
  if (options.persistence === "memory") {
    return;
  }
  await postElectrobunEngineDelete(bridge, crypto.randomUUID(), options.dbName);
  clearLoroLifetimeMarkers(options.dbName);
}
