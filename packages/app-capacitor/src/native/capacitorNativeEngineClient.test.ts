import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  createCapacitorNativeEngineClient,
  createCapacitorNativeEngineIdentityKeys,
  createCapacitorWebEngineIdentityKeys,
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

  const pbStr = (field: number, value: string): number[] => {
    const bytes = new TextEncoder().encode(value);
    return [(field << 3) | 2, bytes.length, ...bytes];
  };
  const decodeRpcMethod = (bytes: Uint8Array): string => {
    if (bytes[0] !== 0x0a) return "";
    const len = bytes[1] ?? 0;
    return new TextDecoder().decode(bytes.subarray(2, 2 + len));
  };
  const wrapRpcPayload = (payload: number[]): Uint8Array =>
    new Uint8Array([0x0a, payload.length, ...payload]);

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
      if (method === "callProto") {
        const parsed: unknown = paramsJson ? JSON.parse(paramsJson) : {};
        const reqB64 =
          typeof parsed === "object" && parsed !== null
            ? Reflect.get(parsed, "requestBase64")
            : null;
        if (typeof reqB64 !== "string") {
          return {
            responseJson: JSON.stringify({
              message: "missing requestBase64",
              ok: false,
            }),
          };
        }
        const rpcMethod = decodeRpcMethod(base64ToBytes(reqB64));
        const respBytes = rpcMethod.endsWith("/GetVersion")
          ? wrapRpcPayload([
              ...pbStr(1, "0.1.0"),
              0x10,
              1,
              // table_count: the tag of field 3, then the number itself.
              0x18,
              85,
              ...pbStr(4, "note"),
            ])
          : wrapRpcPayload([]);
        return {
          responseJson: JSON.stringify({
            ok: true,
            responseBase64: bytesToBase64(respBytes),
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
        tableCount: 85,
        version: "0.1.0",
      },
    });
    expect(rpcCalls.some((c) => c.method === "callProto")).toBe(true);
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

test("resolveCapacitorNativeEngineCapabilities rejects malformed or missing capability flags", async () => {
  const basePlugin = {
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
    storageWipe: async () => undefined,
  };

  await expect(
    resolveCapacitorNativeEngineCapabilities({
      ...basePlugin,
      getCapabilities: async () =>
        JSON.parse(
          '{"hasNativeData":false,"nativeEngine":"yes","nativeKeystore":true}',
        ),
    }),
  ).rejects.toThrow("malformed flags");

  await expect(
    resolveCapacitorNativeEngineCapabilities({
      ...basePlugin,
      getCapabilities: async () => JSON.parse('{"hasNativeData":false}'),
    }),
  ).rejects.toThrow("malformed flags");

  expect(
    await resolveCapacitorNativeEngineCapabilities({
      ...basePlugin,
      getCapabilities: async () =>
        JSON.parse(
          '{"hasNativeData":true,"nativeEngine":true,"nativeKeystore":true}',
        ),
    }),
  ).toEqual({
    hasNativeData: true,
    nativeEngine: true,
    nativeKeystore: true,
  });
});

test("createCapacitorNativeEngineClient wires deleteDatabase and deleteCapacitorNativeEngineDatabase sends keyless params.dbName", async () => {
  const rpcCalls: Array<{
    readonly connectionId: string;
    readonly method: string;
    readonly paramsJson?: string;
  }> = [];
  let failDelete = false;
  const plugin: Pick<TearleadsEnginePlugin, "engineRpc"> = {
    async engineRpc({ connectionId, method, paramsJson }) {
      rpcCalls.push({
        connectionId,
        method,
        ...(paramsJson !== undefined ? { paramsJson } : {}),
      });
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

  // Unopened persistent delete sends method: "delete" with params.dbName directly (no open/key required).
  rpcCalls.length = 0;
  await deleteCapacitorNativeEngineDatabase(plugin, {
    dbName: "mobile-unopened",
    persistence: "opfs-sahpool",
    scopeKey: "mobile-scope-2",
  });
  expect(rpcCalls.map((c) => c.method)).toEqual(["delete"]);
  expect(JSON.parse(rpcCalls[0]?.paramsJson ?? "{}")).toEqual({
    dbName: "mobile-unopened",
  });

  // Memory persistence is a no-op.
  rpcCalls.length = 0;
  await deleteCapacitorNativeEngineDatabase(plugin, {
    dbName: "mobile-mem",
    persistence: "memory",
    scopeKey: "mobile-scope-mem",
  });
  expect(rpcCalls).toHaveLength(0);

  // Native delete errors propagate cleanly.
  failDelete = true;
  await expect(
    deleteCapacitorNativeEngineDatabase(plugin, {
      dbName: "mobile-locked",
      persistence: "opfs-sahpool",
      scopeKey: "mobile-scope-3",
    }),
  ).rejects.toThrow("delete failed");
});

test("createCapacitorNativeEngineIdentityKeys opens an in-memory engine, calls callProto, and closes it", async () => {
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
      if (method === "callProto") {
        return {
          responseJson: JSON.stringify({
            message: "identity bridge failed",
            ok: false,
          }),
        };
      }
      return { responseJson: JSON.stringify({ ok: true }) };
    },
  };

  const identityKeys = createCapacitorNativeEngineIdentityKeys(plugin);
  await expect(identityKeys.create()).rejects.toThrow("identity bridge failed");
  expect(rpcCalls.map((c) => c.method)).toEqual(["open", "callProto", "close"]);
  expect(new Set(rpcCalls.map((c) => c.connectionId)).size).toBe(1);
  expect(JSON.parse(rpcCalls[0]?.paramsJson ?? "{}")).toMatchObject({
    blobNamespace: "identity-keys",
    persistence: "memory",
  });
});

test("createCapacitorWebEngineIdentityKeys posts rawProto to /engine-worker.js", async () => {
  const spawnedUrls: Array<string | URL> = [];
  const postedMethods: string[] = [];
  class StubWorker {
    private readonly listeners = new Set<(event: MessageEvent) => void>();
    constructor(url: string | URL) {
      spawnedUrls.push(url);
    }
    addEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.add(fn);
    }
    removeEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.delete(fn);
    }
    postMessage(raw: unknown) {
      const id = Reflect.get(raw as object, "id");
      postedMethods.push(String(Reflect.get(raw as object, "method")));
      queueMicrotask(() => {
        for (const fn of this.listeners) {
          fn(
            new MessageEvent("message", {
              data: { error: "stub worker refused", id, ok: false },
            }),
          );
        }
      });
    }
    terminate() {}
  }

  const savedWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker");
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: StubWorker,
    writable: true,
  });
  try {
    const identityKeys = createCapacitorWebEngineIdentityKeys();
    await expect(identityKeys.create()).rejects.toThrow("stub worker refused");
  } finally {
    if (savedWorker) {
      Object.defineProperty(globalThis, "Worker", savedWorker);
    } else {
      Reflect.deleteProperty(globalThis, "Worker");
    }
  }
  expect(spawnedUrls).toEqual(["/engine-worker.js"]);
  expect(postedMethods).toEqual(["rawProto"]);
});
