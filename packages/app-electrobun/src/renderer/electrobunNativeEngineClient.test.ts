import { describe, expect, test } from "bun:test";
import {
  ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER,
  ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
} from "../nativeBridgeProtocol";
import {
  createElectrobunNativeEngineClient,
  deleteElectrobunNativeEngineDatabase,
} from "./electrobunNativeEngineClient";
import {
  INITIAL_ELECTROBUN_NATIVE_SYNC_STATE,
  transitionElectrobunNativeSyncState,
} from "./electrobunNativeSyncState";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

// Encoded RpcResponse { payload: GetVersionResponse { version: "0.1.0",
// schema_version: 27, table_count: 85, registered_kinds: ["note"] } }.
// The byte after 0x18, the tag of table_count, is that number.
const STUB_VERSION_RPC_RESPONSE = new Uint8Array([
  0x0a, 0x11, 0x0a, 0x05, 0x30, 0x2e, 0x31, 0x2e, 0x30, 0x10, 27, 0x18, 85,
  0x22, 0x04, 0x6e, 0x6f, 0x74, 0x65,
]);

// Encoded RpcResponse { payload: TakeRemoteWorkflowResultResponse { found: false, workflow_id: 1 } }.
const STUB_CLAIM_RPC_RESPONSE = new Uint8Array([0x0a, 0x02, 0x10, 0x01]);

function makeStubBridge(
  postJson: ElectrobunNativeBridgeClient["postJson"],
  postBinary: ElectrobunNativeBridgeClient["postBinary"] = async () =>
    STUB_VERSION_RPC_RESPONSE.slice(),
): ElectrobunNativeBridgeClient {
  return {
    postBinary,
    postEmpty: async () => undefined,
    postJson,
    postJsonNoContent: async () => undefined,
    wipeStorage: async () => undefined,
  };
}

describe("createElectrobunNativeEngineClient (stub bridge)", () => {
  test("closes native handle if open returns a malformed envelope", async () => {
    const calls: Array<{ readonly method: unknown; readonly path: string }> =
      [];
    const bridge = makeStubBridge(async (path, payload) => {
      const method =
        typeof payload === "object" && payload !== null
          ? Reflect.get(payload, "method")
          : null;
      calls.push({ method, path });
      if (method === "open") {
        return { missingOk: true };
      }
      return { ok: true };
    });

    await expect(
      createElectrobunNativeEngineClient(bridge, {
        dbName: "bad-envelope-db",
        key: "memory-key",
        persistence: "memory",
        scopeKey: "scope-bad",
      }),
    ).rejects.toThrow(/missing ok flag/);

    expect(calls).toEqual([
      { method: "open", path: ELECTROBUN_NATIVE_ENGINE_PATH },
      { method: "close", path: ELECTROBUN_NATIVE_ENGINE_PATH },
    ]);
  });

  test("rejects with server message when open returns ok: false", async () => {
    const calls: Array<unknown> = [];
    const bridge = makeStubBridge(async (_path, payload) => {
      const method =
        typeof payload === "object" && payload !== null
          ? Reflect.get(payload, "method")
          : null;
      calls.push(method);
      return { message: "invalid SQLite key", ok: false };
    });

    await expect(
      createElectrobunNativeEngineClient(bridge, {
        dbName: "denied-db",
        key: "bad-key",
        persistence: "memory",
        scopeKey: "scope-denied",
      }),
    ).rejects.toThrow("invalid SQLite key");

    expect(calls).toEqual(["open"]);
  });

  test("closes native handle if enableNativeSync fails", async () => {
    const calls: string[] = [];
    const bridge = makeStubBridge(async (_path, payload) => {
      const method =
        typeof payload === "object" && payload !== null
          ? String(Reflect.get(payload, "method"))
          : "";
      calls.push(method);
      if (method === "enableNativeSync") {
        return { message: "driver init failed", ok: false };
      }
      return { ok: true };
    });

    await expect(
      createElectrobunNativeEngineClient(bridge, {
        dbName: "sync-fail-db",
        key: "k",
        persistence: "memory",
        scopeKey: "scope-sync-fail",
      }),
    ).rejects.toThrow("driver init failed");

    expect(calls).toEqual(["open", "enableNativeSync", "close"]);
  });

  test("forwards proto, native sync events, and close RPCs through the bridge", async () => {
    const seenMethods: string[] = [];
    let openedConnectionId = "";
    let protoIndex = 0;
    let pollIndex = 0;
    const { promise: allowFirstPoll, resolve: releaseFirstPoll } =
      Promise.withResolvers<void>();
    const { promise: allowSecondPoll, resolve: releaseSecondPoll } =
      Promise.withResolvers<void>();
    const bridge = makeStubBridge(
      async (path, payload, options) => {
        if (path === ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH) {
          expect(
            options?.headers?.[ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER],
          ).toBe(openedConnectionId);
          pollIndex += 1;
          if (pollIndex === 1) {
            await allowFirstPoll;
            return {
              closed: false,
              epoch: 3,
              events: [
                { sliceKeys: ["explorer"], type: "invalidateSlices" },
                { message: "native-sync-err", type: "syncError" },
              ],
            };
          }
          await allowSecondPoll;
          return { closed: true, epoch: 3, events: [] };
        }
        if (typeof payload !== "object" || payload === null) {
          throw new Error("expected object payload");
        }
        const method = String(Reflect.get(payload, "method"));
        const connectionId = String(Reflect.get(payload, "connectionId"));
        seenMethods.push(method);
        if (method === "open") {
          openedConnectionId = connectionId;
          return { ok: true };
        }
        if (method === "enableNativeSync") {
          expect(connectionId).toBe(openedConnectionId);
          return { epoch: 3, ok: true };
        }
        expect(connectionId).toBe(openedConnectionId);
        return { ok: true };
      },
      async (path, body, headers) => {
        expect(path).toBe(ELECTROBUN_NATIVE_ENGINE_PROTO_PATH);
        expect(headers?.[ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]).toBe(
          openedConnectionId,
        );
        expect(body.byteLength).toBeGreaterThan(0);
        seenMethods.push("proto");
        protoIndex += 1;
        return protoIndex === 1
          ? STUB_VERSION_RPC_RESPONSE.slice()
          : STUB_CLAIM_RPC_RESPONSE.slice();
      },
    );

    const client = await createElectrobunNativeEngineClient(bridge, {
      dbName: "stub-db",
      key: "stub-key",
      persistence: "memory",
      scopeKey: "scope-ok",
    });
    const pushedSlices: Array<ReadonlyArray<string>> = [];
    const pushedErrors: string[] = [];
    client.onSlicesInvalidated?.((slices) => pushedSlices.push(slices));
    client.onSyncError((msg) => pushedErrors.push(msg));
    releaseFirstPoll();
    await Bun.sleep(10);

    const versionRes = await client.dispatch({ method: "version" });
    expect(versionRes).toEqual({
      kind: "version",
      version: {
        registeredKinds: ["note"],
        schemaVersion: 27,
        tableCount: 85,
        version: "0.1.0",
      },
    });
    const claimRes = await client.dispatch({
      claimToken: "tok-1",
      method: "takeRemoteWorkflowResult",
      workflowId: 1,
    });
    expect(claimRes).toEqual({
      kind: "remoteWorkflowResult",
      result: { found: false, workflowId: 1 },
    });
    expect(pushedSlices).toEqual([["explorer"]]);
    expect(pushedErrors).toEqual(["native-sync-err"]);
    releaseSecondPoll();
    await Bun.sleep(10);
    expect(pushedErrors).toEqual([
      "native-sync-err",
      "Electrobun native Rust sync event stream closed unexpectedly.",
    ]);
    await client.close();
    expect(seenMethods).toEqual([
      "open",
      "enableNativeSync",
      "proto",
      "proto",
      "close",
    ]);

    // State machine refuses late enable after close and aborts the late controller.
    const lateController = new AbortController();
    const closed = transitionElectrobunNativeSyncState(
      INITIAL_ELECTROBUN_NATIVE_SYNC_STATE,
      { type: "close" },
    );
    expect(closed.state.status).toBe("closed");
    const late = transitionElectrobunNativeSyncState(closed.state, {
      abortController: lateController,
      epoch: 1,
      type: "enabled",
    });
    expect(late.state.status).toBe("closed");
    expect(late.abortToCancel).toBe(lateController);
  });

  test("routes client.deleteDatabase() and deleteElectrobunNativeEngineDatabase() through /__electrobun/native/engine", async () => {
    const calls: Array<{
      readonly connectionId: unknown;
      readonly method: unknown;
      readonly params: unknown;
    }> = [];
    const bridge = makeStubBridge(async (path, payload) => {
      if (path === ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH) {
        return { closed: true, epoch: 1, events: [] };
      }
      expect(path).toBe(ELECTROBUN_NATIVE_ENGINE_PATH);
      if (typeof payload === "object" && payload !== null) {
        const method = Reflect.get(payload, "method");
        calls.push({
          connectionId: Reflect.get(payload, "connectionId"),
          method,
          params: Reflect.get(payload, "params"),
        });
        if (method === "enableNativeSync") {
          return { epoch: 1, ok: true };
        }
      }
      return { ok: true };
    });

    const client = await createElectrobunNativeEngineClient(bridge, {
      dbName: "active-db",
      key: "active-key",
      persistence: "memory",
      scopeKey: "scope-active",
    });
    expect(client.deleteDatabase).toBeFunction();
    await client.deleteDatabase?.();

    await deleteElectrobunNativeEngineDatabase(bridge, {
      dbName: "/app-identity-other.db",
      persistence: "opfs-sahpool",
      scopeKey: "scope-other",
    });

    expect(calls.map((c) => c.method)).toEqual([
      "open",
      "enableNativeSync",
      "close",
      "delete",
      "delete",
    ]);
    expect(calls[3]?.connectionId).toBe(calls[0]?.connectionId);
    expect(calls[4]?.params).toEqual({ dbName: "/app-identity-other.db" });
  });
});

function installFakeLoroBrowserGlobals() {
  const entries = new Map<string, string>();
  const pageListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const fakeStorage = {
    getItem: (k: string) => entries.get(k) ?? null,
    key: (i: number) => Array.from(entries.keys())[i] ?? null,
    get length() {
      return entries.size;
    },
    removeItem: (k: string) => {
      entries.delete(k);
    },
    setItem: (k: string, v: string) => {
      entries.set(k, v);
    },
  };
  const fakeDoc = {
    addEventListener: (t: string, fn: () => void) => {
      const s = docListeners.get(t) ?? new Set<() => void>();
      s.add(fn);
      docListeners.set(t, s);
    },
    removeEventListener: (t: string, fn: () => void) => {
      docListeners.get(t)?.delete(fn);
    },
    visibilityState: "visible",
  };
  const origStorage = Reflect.get(globalThis, "localStorage");
  const origDoc = Reflect.get(globalThis, "document");
  const origAdd = globalThis.addEventListener;
  const origRemove = globalThis.removeEventListener;
  Reflect.set(globalThis, "localStorage", fakeStorage);
  Reflect.set(globalThis, "document", fakeDoc);
  globalThis.addEventListener = ((t: string, fn: () => void) => {
    const s = pageListeners.get(t) ?? new Set<() => void>();
    s.add(fn);
    pageListeners.set(t, s);
  }) as typeof globalThis.addEventListener;
  globalThis.removeEventListener = ((t: string, fn: () => void) => {
    pageListeners.get(t)?.delete(fn);
  }) as typeof globalThis.removeEventListener;
  return {
    emitPageHide() {
      for (const fn of [...(pageListeners.get("pagehide") ?? [])]) fn();
    },
    entries,
    pageHideListenerCount() {
      return pageListeners.get("pagehide")?.size ?? 0;
    },
    restore() {
      Reflect.set(globalThis, "localStorage", origStorage);
      Reflect.set(globalThis, "document", origDoc);
      globalThis.addEventListener = origAdd;
      globalThis.removeEventListener = origRemove;
    },
  };
}

describe("createElectrobunNativeEngineClient Loro visibility markers", () => {
  test("sets positive visibility marker on syncStart, clears on close/delete, and preserves on server-closed reload", async () => {
    const env = installFakeLoroBrowserGlobals();
    const activeStatus = new Uint8Array([
      0x0a, 0x09, 0x0a, 0x07, 0x08, 0x01, 0x20, 0x01, 0xa8, 0x01, 0x01,
    ]);
    try {
      const pollHolder: { release: () => void } = {
        release: () => undefined,
      };
      const makeBridge = () =>
        makeStubBridge(
          async (path, payload, options) => {
            if (path === ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH) {
              await new Promise<void>((resolve) => {
                pollHolder.release = resolve;
                options?.signal?.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
              return { closed: true, epoch: 1, events: [] };
            }
            const method =
              typeof payload === "object" && payload !== null
                ? Reflect.get(payload, "method")
                : null;
            return method === "enableNativeSync"
              ? { epoch: 1, ok: true }
              : { ok: true };
          },
          async (_path, body) => {
            const raw = new TextDecoder().decode(body);
            return raw.includes("/SyncInit") || raw.includes("/SyncStep")
              ? activeStatus.slice()
              : new Uint8Array([0x0a, 0x00]);
          },
        );

      const visibleKeys = () =>
        Array.from(env.entries.keys()).filter((k) =>
          k.startsWith("tearleads-loro-visible:"),
        );

      const cleanClient = await createElectrobunNativeEngineClient(
        makeBridge(),
        {
          dbName: "electrobun-loro-clean",
          key: "a".repeat(64),
          persistence: "opfs-sahpool",
          scopeKey: "scope-eb-clean",
        },
      );
      expect(visibleKeys()).toEqual([]);
      await cleanClient.dispatch({
        config: {
          apiOrigin: "https://api.example",
          deviceId: "dev-eb",
          userId: "u-eb",
        },
        method: "syncStart",
      });
      expect(visibleKeys()).toHaveLength(1);
      await cleanClient.close();
      expect(visibleKeys()).toEqual([]);

      pollHolder.release = () => undefined;
      const crashClient = await createElectrobunNativeEngineClient(
        makeBridge(),
        {
          dbName: "electrobun-loro-crash",
          key: "b".repeat(64),
          persistence: "opfs-sahpool",
          scopeKey: "scope-eb-crash",
        },
      );
      await crashClient.dispatch({
        config: {
          apiOrigin: "https://api.example",
          deviceId: "dev-eb",
          userId: "u-eb",
        },
        method: "syncStart",
      });
      expect(visibleKeys()).toHaveLength(1);
      pollHolder.release();
      const deadline = Date.now() + 2000;
      while (env.pageHideListenerCount() > 0) {
        if (Date.now() >= deadline) {
          throw new Error("Timed out waiting for server-closed crash detach.");
        }
        await Bun.sleep(5);
      }
      env.emitPageHide();
      await crashClient.close();
      expect(visibleKeys()).toHaveLength(1);

      await deleteElectrobunNativeEngineDatabase(makeBridge(), {
        dbName: "electrobun-loro-crash",
        persistence: "opfs-sahpool",
        scopeKey: "scope-eb-crash",
      });
      expect(visibleKeys()).toEqual([]);
    } finally {
      env.restore();
    }
  });
});
