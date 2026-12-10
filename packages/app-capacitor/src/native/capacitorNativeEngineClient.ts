import {
  createEngineClient,
  createRemoteEngineTransport,
  deriveRemoteEngineBlobKey,
  type EngineClient,
} from "@tearleads/client-sdk";
import { bytesToBase64 } from "@tearleads/encoding";
import type { CreateEngineClientOptions } from "app/host/AppHostConfig";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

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
      runtimePeerSeed: options.runtimePeerSeed,
      syncNetwork: {},
    },
  );
  return createEngineClient(transport);
}
