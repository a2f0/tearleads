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
import { setupElectrobunNativeSync } from "./electrobunNativeSync";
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

  test("retries transient poll errors with exponential backoff, surfaces syncError on 3rd consecutive failure, and aborts cleanly", async () => {
    let pollAttempt = 0;
    const pollTimestamps: number[] = [];
    const bridge = makeStubBridge(async (path, payload) => {
      if (path === ELECTROBUN_NATIVE_ENGINE_PATH) {
        const method =
          typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "method")
            : null;
        if (method === "enableNativeSync") {
          return { epoch: 4, ok: true };
        }
        return { ok: true };
      }
      pollAttempt += 1;
      pollTimestamps.push(Date.now());
      if (pollAttempt === 1) {
        throw new Error("temporary loopback error");
      }
      if (pollAttempt === 2) {
        // Malformed payload parses to epoch 0 !== 4 -> must back off instead of spinning.
        return "not-an-object";
      }
      if (pollAttempt === 3) {
        throw new Error("third consecutive failure");
      }
      if (pollAttempt === 4) {
        return {
          closed: false,
          epoch: 4,
          events: [{ message: "recovered-after-retry", type: "syncTrace" }],
        };
      }
      throw new Error("stay in backoff until close");
    });

    const nativeSync = await setupElectrobunNativeSync(bridge, "conn-retry", {
      pollTimeoutMs: 500,
      retryDelayMs: 30,
    });
    const receivedTraces: string[] = [];
    const receivedErrors: string[] = [];
    nativeSync.transport.subscribe((ev) => {
      if (ev.type === "syncTrace") {
        receivedTraces.push(ev.message);
      } else if (ev.type === "syncError") {
        receivedErrors.push(ev.message);
      }
    });

    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && receivedTraces.length === 0) {
      await Bun.sleep(10);
    }
    expect(receivedTraces).toEqual(["recovered-after-retry"]);
    expect(receivedErrors).toEqual([
      "Electrobun native Rust sync event poll failed repeatedly.",
    ]);
    expect(pollAttempt).toBeGreaterThanOrEqual(4);
    // Exponential backoff grows from ~30 ms -> ~60 ms -> ~120 ms across 3 failures.
    const delay1 = (pollTimestamps[1] ?? 0) - (pollTimestamps[0] ?? 0);
    const delay2 = (pollTimestamps[2] ?? 0) - (pollTimestamps[1] ?? 0);
    const delay3 = (pollTimestamps[3] ?? 0) - (pollTimestamps[2] ?? 0);
    expect(delay1).toBeGreaterThanOrEqual(20);
    expect(delay2).toBeGreaterThanOrEqual(45);
    expect(delay3).toBeGreaterThanOrEqual(90);

    // Wait briefly so attempt 5 enters backoff sleep, then close must cancel promptly.
    await Bun.sleep(15);
    const closeStart = Date.now();
    await nativeSync.close();
    expect(Date.now() - closeStart).toBeLessThan(200);
  });

  test("releases main-process handle immediately on pagehide and unregisters listener on close", async () => {
    const closeCalls: Array<{
      readonly connectionId: unknown;
      readonly keepalive: boolean | undefined;
    }> = [];
    let pollAborted = false;
    const bridge = makeStubBridge(async (path, payload, options) => {
      if (path === ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH) {
        return await new Promise((resolve) => {
          options?.signal?.addEventListener(
            "abort",
            () => {
              pollAborted = true;
              resolve({ closed: false, epoch: 1, events: [] });
            },
            { once: true },
          );
        });
      }
      const method =
        typeof payload === "object" && payload !== null
          ? Reflect.get(payload, "method")
          : null;
      if (method === "enableNativeSync") {
        return { epoch: 1, ok: true };
      }
      if (method === "close") {
        closeCalls.push({
          connectionId:
            typeof payload === "object" && payload !== null
              ? Reflect.get(payload, "connectionId")
              : null,
          keepalive: options?.keepalive,
        });
      }
      return { ok: true };
    });

    const client1 = await createElectrobunNativeEngineClient(bridge, {
      dbName: "reload-db",
      key: "reload-key",
      persistence: "memory",
      scopeKey: "scope-reload",
    });
    await Bun.sleep(10);

    // Simulating WebView reload (pagehide) aborts polling and sends keepalive close.
    globalThis.dispatchEvent(new Event("pagehide"));
    await Bun.sleep(10);
    expect(pollAborted).toBe(true);
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0]?.keepalive).toBe(true);
    await client1.close();

    // Closing normally unregisters the pagehide listener so later pagehide events
    // do not issue extra closes.
    closeCalls.length = 0;
    const client2 = await createElectrobunNativeEngineClient(bridge, {
      dbName: "normal-close-db",
      key: "normal-close-key",
      persistence: "memory",
      scopeKey: "scope-normal-close",
    });
    await client2.close();
    expect(closeCalls).toHaveLength(1);
    globalThis.dispatchEvent(new Event("pagehide"));
    await Bun.sleep(10);
    expect(closeCalls).toHaveLength(1);
  });
});
