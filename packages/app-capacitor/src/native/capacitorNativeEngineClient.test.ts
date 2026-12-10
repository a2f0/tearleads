import { expect, test } from "bun:test";
import { base64ToBytes } from "@tearleads/encoding";
import { createCapacitorNativeEngineClient } from "./capacitorNativeEngineClient";
import {
  resolveCapacitorNativeEngineCapabilities,
  type TearleadsEnginePlugin,
} from "./tearleadsEnginePlugin";

test("createCapacitorNativeEngineClient opens persistent native engine, dispatches commands, and closes cleanly", async () => {
  const rpcCalls: Array<{
    readonly connectionId: string;
    readonly method: string;
    readonly paramsJson?: string;
  }> = [];

  const plugin: Pick<TearleadsEnginePlugin, "engineRpc"> = {
    async engineRpc({ connectionId, method, paramsJson }) {
      rpcCalls.push({
        connectionId,
        method,
        ...(paramsJson !== undefined ? { paramsJson } : {}),
      });
      if (method === "open") {
        return { responseJson: JSON.stringify({ ok: true }) };
      }
      if (method === "call") {
        const parsed: unknown = paramsJson ? JSON.parse(paramsJson) : {};
        const reqJson =
          typeof parsed === "object" && parsed !== null
            ? Reflect.get(parsed, "requestJson")
            : null;
        const inner: unknown =
          typeof reqJson === "string" ? JSON.parse(reqJson) : {};
        const innerMethod =
          typeof inner === "object" && inner !== null
            ? Reflect.get(inner, "method")
            : null;
        if (innerMethod === "version") {
          return {
            responseJson: JSON.stringify({
              ok: true,
              responseJson: JSON.stringify({
                ok: true,
                result: {
                  registeredKinds: ["note"],
                  schemaVersion: 1,
                  tableCount: 74,
                  version: "0.1.0",
                },
              }),
            }),
          };
        }
        return {
          responseJson: JSON.stringify({
            ok: true,
            responseJson: JSON.stringify({
              ok: true,
              result: { revisions: [] },
            }),
          }),
        };
      }
      if (method === "close") {
        return { responseJson: JSON.stringify({ ok: true }) };
      }
      return {
        responseJson: JSON.stringify({ message: "unknown", ok: false }),
      };
    },
  };

  const client = await createCapacitorNativeEngineClient(plugin, {
    dbName: "mobile-vault",
    key: "secret-mobile-key",
    persistence: "opfs-sahpool",
    runtimePeerSeed: "mobile-peer-1",
    scopeKey: "mobile-scope",
  });

  try {
    expect(rpcCalls[0]?.method).toBe("open");
    const openParams: unknown = JSON.parse(rpcCalls[0]?.paramsJson ?? "{}");
    const blobKeyBase64 =
      typeof openParams === "object" && openParams !== null
        ? Reflect.get(openParams, "blobKeyBase64")
        : null;
    expect(typeof blobKeyBase64).toBe("string");
    if (typeof blobKeyBase64 === "string") {
      expect(base64ToBytes(blobKeyBase64).byteLength).toBe(32);
    }

    const versionRes = await client.dispatch({ method: "version" });
    expect(versionRes).toEqual({
      kind: "version",
      version: {
        registeredKinds: ["note"],
        schemaVersion: 1,
        tableCount: 74,
        version: "0.1.0",
      },
    });
  } finally {
    await client.close();
  }

  expect(rpcCalls.at(-1)?.method).toBe("close");
  expect(rpcCalls.at(-1)?.connectionId).toBe(rpcCalls[0]?.connectionId);
});

test("createCapacitorNativeEngineClient surfaces open failure and malformed RPC responses", async () => {
  await expect(
    createCapacitorNativeEngineClient(
      {
        async engineRpc() {
          return {
            responseJson: JSON.stringify({
              message: "wrong key",
              ok: false,
            }),
          };
        },
      },
      {
        dbName: "mobile-vault",
        key: "bad-key",
        persistence: "opfs-sahpool",
        scopeKey: "mobile-scope",
      },
    ),
  ).rejects.toThrow("wrong key");

  await expect(
    createCapacitorNativeEngineClient(
      {
        async engineRpc() {
          return { responseJson: "not-json" };
        },
      },
      {
        dbName: "mobile-vault",
        key: "",
        persistence: "memory",
        scopeKey: "mobile-scope",
      },
    ),
  ).rejects.toThrow("invalid JSON");
});

test("resolveCapacitorNativeEngineCapabilities rejects malformed nativeEngine and defaults omitted to false", async () => {
  const basePlugin = {
    blobDelete: async () => undefined,
    blobRead: async () => ({ exists: false, totalByteLength: 0 }),
    blobStat: async () => ({ byteLength: 0, exists: false }),
    blobWrite: async () => undefined,
    blobWriteAbort: async () => undefined,
    blobWriteBegin: async () => ({ uploadId: "u" }),
    blobWriteChunk: async () => undefined,
    blobWriteCommit: async () => undefined,
    engineRpc: async () => ({ responseJson: '{"ok":true}' }),
    keystoreDelete: async () => undefined,
    keystoreEnsure: async () => ({ keyId: "k", provider: "ios-keychain" }),
    keystoreUnwrap: async () => ({ plaintextBase64: "" }),
    keystoreWrap: async () => ({
      algorithm: "aes-256-gcm",
      ciphertextBase64: "",
      ivBase64: "",
      keyId: "k",
      provider: "ios-keychain",
    }),
    sqliteRpc: async () => ({ responseJson: '{"ok":true}' }),
    storageWipe: async () => undefined,
  };

  await expect(
    resolveCapacitorNativeEngineCapabilities({
      ...basePlugin,
      getCapabilities: async () =>
        JSON.parse(
          '{"hasNativeData":false,"nativeBlobs":true,"nativeEngine":"yes","nativeSqlite":true}',
        ),
    }),
  ).rejects.toThrow("malformed flags");

  expect(
    await resolveCapacitorNativeEngineCapabilities({
      ...basePlugin,
      getCapabilities: async () =>
        JSON.parse(
          '{"hasNativeData":false,"nativeBlobs":true,"nativeSqlite":true}',
        ),
    }),
  ).toEqual({
    hasNativeData: false,
    nativeBlobs: true,
    nativeEngine: false,
    nativeKeystore: false,
    nativeSqlite: true,
  });
});
