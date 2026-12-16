import {
  createEngineClient,
  createRemoteEngineTransport,
  deriveRemoteEngineBlobKey,
  type EngineClient,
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
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

function encodeSmallBytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function parseRpcEnvelope(raw: unknown): {
  readonly message?: string;
  readonly ok: boolean;
  readonly responseJson?: string;
} {
  if (typeof raw !== "object" || raw === null) {
    throw new Error("Electrobun native engine returned malformed RPC payload.");
  }
  const ok = Reflect.get(raw, "ok");
  if (typeof ok !== "boolean") {
    throw new Error("Electrobun native engine returned missing ok flag.");
  }
  const message = Reflect.get(raw, "message");
  const responseJson = Reflect.get(raw, "responseJson");
  return {
    ...(typeof message === "string" ? { message } : {}),
    ok,
    ...(typeof responseJson === "string" ? { responseJson } : {}),
  };
}

/**
 * Opens a reactive {@link EngineClient} backed by Electrobun's Bun main-process
 * native Rust engine bridge (`/__electrobun/native/engine`).
 */
export async function createElectrobunNativeEngineClient(
  bridge: ElectrobunNativeBridgeClient,
  options: CreateEngineClientOptions,
): Promise<EngineClient> {
  const connectionId = crypto.randomUUID();
  let blobKeyBytes: Uint8Array | null = null;
  try {
    let blobKeyBase64: string | undefined;
    if (options.persistence === "opfs-sahpool") {
      blobKeyBytes = options.blobKey
        ? options.blobKey.slice()
        : await deriveRemoteEngineBlobKey(options.key, options.scopeKey);
      blobKeyBase64 = encodeSmallBytesBase64(blobKeyBytes);
    }
    const rawOpen = await bridge.postJson(ELECTROBUN_NATIVE_ENGINE_PATH, {
      connectionId,
      method: "open",
      params: {
        ...(blobKeyBase64 !== undefined ? { blobKeyBase64 } : {}),
        blobNamespace: options.blobNamespace ?? options.scopeKey,
        cipher: "chacha20",
        dbName: options.dbName,
        key: options.key,
        persistence: options.persistence,
        ...(options.runtimePeerSeed !== undefined
          ? { runtimePeerSeed: options.runtimePeerSeed }
          : {}),
      },
    });
    let openEnvelope: ReturnType<typeof parseRpcEnvelope>;
    try {
      openEnvelope = parseRpcEnvelope(rawOpen);
    } catch (parseError) {
      await bridge
        .postJson(
          ELECTROBUN_NATIVE_ENGINE_PATH,
          { connectionId, method: "close" },
          { keepalive: true },
        )
        .catch(() => undefined);
      throw parseError;
    }
    if (!openEnvelope.ok) {
      throw new Error(
        openEnvelope.message ?? "Failed to open Electrobun native Rust engine.",
      );
    }
  } finally {
    blobKeyBytes?.fill(0);
  }

  const transport = createRemoteEngineTransport(
    {
      async callRawJson(requestJson) {
        const envelope = parseRpcEnvelope(
          await bridge.postJson(ELECTROBUN_NATIVE_ENGINE_PATH, {
            connectionId,
            method: "call",
            params: { requestJson },
          }),
        );
        if (!envelope.ok || typeof envelope.responseJson !== "string") {
          throw new Error(
            envelope.message ?? "Electrobun native Rust engine command failed.",
          );
        }
        return envelope.responseJson;
      },
      callRawProto(requestBytes) {
        return bridge.postBinary(
          ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
          requestBytes,
          { [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: connectionId },
        );
      },
      async close() {
        await bridge.postJson(
          ELECTROBUN_NATIVE_ENGINE_PATH,
          { connectionId, method: "close" },
          { keepalive: true },
        );
      },
    },
    {
      closeChannelOnClose: true,
      deleteDatabase: () => postElectrobunEngineDelete(bridge, connectionId),
      runtimePeerSeed: options.runtimePeerSeed,
      syncNetwork: {},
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
