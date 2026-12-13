import { expect, test } from "bun:test";
import { base64ToBytes } from "@tearleads/encoding";
import {
  createCapacitorNativeEngineClient,
  deleteCapacitorNativeEngineDatabase,
} from "./capacitorNativeEngineClient";
import {
  resolveCapacitorNativeEngineCapabilities,
  type TearleadsEnginePlugin,
} from "./tearleadsEnginePlugin";

function assert32ByteBlobKeyBase64(paramsJson: string | undefined): void {
  const openParams: unknown = JSON.parse(paramsJson ?? "{}");
  const blobKeyBase64 =
    typeof openParams === "object" && openParams !== null
      ? Reflect.get(openParams, "blobKeyBase64")
      : null;
  expect(typeof blobKeyBase64).toBe("string");
  if (typeof blobKeyBase64 === "string") {
    expect(base64ToBytes(blobKeyBase64).byteLength).toBe(32);
  }
}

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
    assert32ByteBlobKeyBase64(rpcCalls[0]?.paramsJson);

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

test("createCapacitorNativeEngineClient wires deleteDatabase and deleteCapacitorNativeEngineDatabase handles unopened deletes safely", async () => {
  const rpcCalls: Array<{
    readonly connectionId: string;
    readonly method: string;
    readonly paramsJson?: string;
  }> = [];
  let failDelete = false;
  let failOpen = false;
  const plugin: Pick<TearleadsEnginePlugin, "engineRpc"> = {
    async engineRpc({ connectionId, method, paramsJson }) {
      rpcCalls.push({
        connectionId,
        method,
        ...(paramsJson !== undefined ? { paramsJson } : {}),
      });
      if (method === "open" && failOpen) {
        return {
          responseJson: JSON.stringify({
            message: "corrupt sqlite header",
            ok: false,
          }),
        };
      }
      if (method === "delete" && failDelete) {
        return {
          responseJson: JSON.stringify({ message: "delete failed", ok: false }),
        };
      }
      return { responseJson: JSON.stringify({ ok: true }) };
    },
  };

  const client = await createCapacitorNativeEngineClient(plugin, {
    dbName: "mobile-active",
    key: "secret-key",
    persistence: "opfs-sahpool",
    scopeKey: "mobile-scope",
  });
  expect(client.deleteDatabase).toBeFunction();
  await client.deleteDatabase?.();
  expect(rpcCalls.map((c) => c.method)).toEqual(["open", "close", "delete"]);
  expect(rpcCalls[2]?.connectionId).toBe(rpcCalls[0]?.connectionId);

  // Unopened persistent delete without key fails closed, and lazy resolveKey errors preserve cause.
  await expect(
    deleteCapacitorNativeEngineDatabase(plugin, {
      dbName: "mobile-unopened",
      persistence: "opfs-sahpool",
      resolveKey: async () => {
        throw new Error("keyring locked");
      },
      scopeKey: "mobile-scope-2",
    }),
  ).rejects.toThrow(/keyring locked/);

  // Unopened persistent delete opens short-lived handle with derived 32-byte blob key then deletes.
  rpcCalls.length = 0;
  await deleteCapacitorNativeEngineDatabase(plugin, {
    dbName: "mobile-unopened",
    key: "secret-key",
    persistence: "opfs-sahpool",
    scopeKey: "mobile-scope-2",
  });
  expect(rpcCalls.map((c) => c.method)).toEqual(["open", "delete"]);
  assert32ByteBlobKeyBase64(rpcCalls[0]?.paramsJson);

  // If delete RPC fails, close is still dispatched to avoid leaking the temporary handle.
  rpcCalls.length = 0;
  failDelete = true;
  await expect(
    deleteCapacitorNativeEngineDatabase(plugin, {
      dbName: "mobile-unopened",
      key: "secret-key",
      persistence: "opfs-sahpool",
      scopeKey: "mobile-scope-2",
    }),
  ).rejects.toThrow("delete failed");
  expect(rpcCalls.map((c) => c.method)).toEqual(["open", "delete", "close"]);

  // If open fails (e.g. corrupt header), fail closed rather than issuing a
  // no-op delete that native managers would answer with `{ ok: true }`.
  rpcCalls.length = 0;
  failDelete = false;
  failOpen = true;
  await expect(
    deleteCapacitorNativeEngineDatabase(plugin, {
      dbName: "mobile-corrupt",
      key: "secret-key",
      persistence: "opfs-sahpool",
      scopeKey: "mobile-scope-3",
    }),
  ).rejects.toThrow("corrupt sqlite header");
  expect(rpcCalls.map((c) => c.method)).toEqual(["open"]);
});
