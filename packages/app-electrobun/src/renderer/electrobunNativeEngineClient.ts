import {
  createEngineClient,
  createNativeEngineIdentityKeys,
  createRemoteEngineTransport,
  type EngineClient,
  type EngineIdentityKeys,
  remoteEngineOpenParams,
} from "@tearleads/client-sdk";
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
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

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
  await openElectrobunNativeConnection(bridge, connectionId, options);

  let nativeSync: ElectrobunNativeSyncBridge;
  try {
    nativeSync = await setupElectrobunNativeSync(bridge, connectionId);
  } catch (error) {
    await closeElectrobunNativeConnection(bridge, connectionId).catch(
      () => undefined,
    );
    throw error;
  }

  // Release the main-process NativeSyncDriver and decrypted SQLite handle
  // immediately when the WebView reloads or navigates (e.g. onto a PIN lock
  // screen) so an orphaned sync driver cannot continue running behind the lock.
  let pageHideCleanup: (() => void) | null = null;
  const pageHideHost =
    typeof globalThis.addEventListener === "function" &&
    typeof globalThis.removeEventListener === "function"
      ? globalThis
      : null;
  if (pageHideHost) {
    const onPageHide = () => {
      pageHideCleanup?.();
      void nativeSync.close();
      void closeElectrobunNativeConnection(bridge, connectionId).catch(
        () => undefined,
      );
    };
    pageHideHost.addEventListener("pagehide", onPageHide);
    pageHideCleanup = () => {
      pageHideCleanup = null;
      pageHideHost.removeEventListener("pagehide", onPageHide);
    };
  }

  const transport = createRemoteEngineTransport(
    {
      callRawProto: (requestBytes) =>
        callElectrobunNativeEngine(bridge, connectionId, requestBytes),
      async close() {
        pageHideCleanup?.();
        try {
          await nativeSync.close();
        } finally {
          await closeElectrobunNativeConnection(bridge, connectionId);
        }
      },
    },
    {
      closeChannelOnClose: true,
      deleteDatabase: () => postElectrobunEngineDelete(bridge, connectionId),
      nativeSyncTransport: nativeSync.transport,
      runtimePeerSeed: options.runtimePeerSeed,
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
}
