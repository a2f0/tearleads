import { describe, expect, test } from "bun:test";
import {
  ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
  ELECTROBUN_NATIVE_ENGINE_PATH,
} from "../nativeBridgeProtocol";
import { createElectrobunNativeEngineClient } from "./electrobunNativeEngineClient";
import { setupElectrobunNativeSync } from "./electrobunNativeSync";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

function makeSyncStubBridge(
  postJson: ElectrobunNativeBridgeClient["postJson"],
): ElectrobunNativeBridgeClient {
  return {
    postBinary: async () => new Uint8Array(),
    postEmpty: async () => undefined,
    postJson,
    postJsonNoContent: async () => undefined,
    wipeStorage: async () => undefined,
  };
}

describe("Electrobun native sync lifecycle and recovery", () => {
  test("retries transient poll errors with exponential backoff, surfaces syncError on 3rd consecutive failure, and aborts cleanly", async () => {
    let pollAttempt = 0;
    const pollTimestamps: number[] = [];
    const bridge = makeSyncStubBridge(async (path, payload) => {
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
    const delay1 = (pollTimestamps[1] ?? 0) - (pollTimestamps[0] ?? 0);
    const delay2 = (pollTimestamps[2] ?? 0) - (pollTimestamps[1] ?? 0);
    const delay3 = (pollTimestamps[3] ?? 0) - (pollTimestamps[2] ?? 0);
    expect(delay1).toBeGreaterThanOrEqual(20);
    expect(delay2).toBeGreaterThanOrEqual(45);
    expect(delay3).toBeGreaterThanOrEqual(90);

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
    const bridge = makeSyncStubBridge(async (path, payload, options) => {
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

    globalThis.dispatchEvent(new Event("pagehide"));
    await Bun.sleep(10);
    expect(pollAborted).toBe(true);
    expect(closeCalls).toHaveLength(1);
    expect(closeCalls[0]?.keepalive).toBe(true);
    await client1.close();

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

  test("aborts startup and closes handle if pagehide fires while open is in flight", async () => {
    const methods: string[] = [];
    const { promise: holdOpen, resolve: releaseOpen } =
      Promise.withResolvers<void>();
    const bridge = makeSyncStubBridge(async (_path, payload) => {
      const method =
        typeof payload === "object" && payload !== null
          ? String(Reflect.get(payload, "method"))
          : "";
      methods.push(method);
      if (method === "open") {
        await holdOpen;
      }
      return { ok: true };
    });

    const pending = createElectrobunNativeEngineClient(bridge, {
      dbName: "inflight-open-db",
      key: "k",
      persistence: "memory",
      scopeKey: "scope-inflight",
    });
    await Bun.sleep(5);
    globalThis.dispatchEvent(new Event("pagehide"));
    releaseOpen();

    await expect(pending).rejects.toThrow(/aborted by pagehide/);
    expect(methods).not.toContain("enableNativeSync");
    expect(methods.filter((m) => m === "close").length).toBeGreaterThanOrEqual(
      1,
    );
  });

  test("sends keepalive close and rate-limits reload on unexpected stream closure, never reloading on intentional close", async () => {
    let reloadCount = 0;
    const storageMap = new Map<string, string>();
    const originalLocation = Object.getOwnPropertyDescriptor(
      globalThis,
      "location",
    );
    const originalSessionStorage = Object.getOwnPropertyDescriptor(
      globalThis,
      "sessionStorage",
    );
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: {
        reload() {
          reloadCount += 1;
        },
      },
      writable: true,
    });
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: {
        getItem: (key: string) => storageMap.get(key) ?? null,
        setItem: (key: string, value: string) => {
          storageMap.set(key, value);
        },
      },
      writable: true,
    });
    try {
      const runUnexpectedClose = async () => {
        const closeCalls: Array<{
          readonly connectionId: unknown;
          readonly keepalive: boolean | undefined;
        }> = [];
        let openedConnectionId: unknown = null;
        const { promise: allowClosedPoll, resolve: triggerUnexpectedClose } =
          Promise.withResolvers<void>();
        const bridge = makeSyncStubBridge(async (path, payload, options) => {
          if (path === ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH) {
            await allowClosedPoll;
            return { closed: true, epoch: 1, events: [] };
          }
          const method =
            typeof payload === "object" && payload !== null
              ? Reflect.get(payload, "method")
              : null;
          const connectionId =
            typeof payload === "object" && payload !== null
              ? Reflect.get(payload, "connectionId")
              : null;
          if (method === "open") {
            openedConnectionId = connectionId;
          } else if (method === "enableNativeSync") {
            return { epoch: 1, ok: true };
          } else if (method === "close") {
            closeCalls.push({ connectionId, keepalive: options?.keepalive });
          }
          return { ok: true };
        });

        const client = await createElectrobunNativeEngineClient(bridge, {
          dbName: "reload-on-close-db",
          key: "k",
          persistence: "memory",
          scopeKey: "scope-reload-on-close",
        });
        triggerUnexpectedClose();
        await Bun.sleep(20);
        expect(closeCalls).toEqual([
          { connectionId: openedConnectionId, keepalive: true },
        ]);
        await client.close();
      };

      // First unexpected close sends keepalive close and triggers reload.
      await runUnexpectedClose();
      expect(reloadCount).toBe(1);

      // Immediate repeat within cooldown still closes the handle but does not reload-loop.
      await runUnexpectedClose();
      expect(reloadCount).toBe(1);

      // Intentional client.close() before server close must not trigger reload.
      storageMap.clear();
      reloadCount = 0;
      const bridge2 = makeSyncStubBridge(async (path, payload, options) => {
        if (path === ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH) {
          return await new Promise((resolve) => {
            options?.signal?.addEventListener(
              "abort",
              () => resolve({ closed: true, epoch: 1, events: [] }),
              { once: true },
            );
          });
        }
        const method =
          typeof payload === "object" && payload !== null
            ? Reflect.get(payload, "method")
            : null;
        return method === "enableNativeSync"
          ? { epoch: 1, ok: true }
          : { ok: true };
      });
      const client2 = await createElectrobunNativeEngineClient(bridge2, {
        dbName: "no-reload-on-close-db",
        key: "k",
        persistence: "memory",
        scopeKey: "scope-no-reload",
      });
      await client2.close();
      await Bun.sleep(15);
      expect(reloadCount).toBe(0);
    } finally {
      if (originalLocation) {
        Object.defineProperty(globalThis, "location", originalLocation);
      } else {
        Reflect.deleteProperty(globalThis, "location");
      }
      if (originalSessionStorage) {
        Object.defineProperty(
          globalThis,
          "sessionStorage",
          originalSessionStorage,
        );
      } else {
        Reflect.deleteProperty(globalThis, "sessionStorage");
      }
    }
  });
});
