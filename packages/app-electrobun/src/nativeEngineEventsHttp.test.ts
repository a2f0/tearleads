import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createStubNativeSyncHandleMethods,
  createTestBridgeRequest,
} from "./nativeBridge.testUtils";
import { createNativeBridgeToken } from "./nativeBridgeAuth";
import {
  createNativeBridgeHandler,
  ELECTROBUN_APP_SERVER_DEFAULTS,
  ELECTROBUN_BRIDGE_SERVER_IDLE_TIMEOUT_SECONDS,
} from "./nativeBridgeHandler";
import {
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER,
  ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
  ELECTROBUN_NATIVE_ENGINE_PATH,
} from "./nativeBridgeProtocol";
import { NativeEngineManager } from "./nativeEngineManager";
import {
  MAX_ENGINE_EVENTS_POLL_TIMEOUT_MS,
  parseEnableNativeSyncParams,
} from "./nativeEngineParams";

describe("handleEngineEventsRequest HTTP validation and Bun.serve idle timeout", () => {
  const tempDirs: string[] = [];
  const defaultHost = "127.0.0.1:3002";
  const defaultOrigin = `http://${defaultHost}`;

  afterEach(async () => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      await rm(dir, { force: true, recursive: true });
    }
  });

  async function createStubSyncManager(options?: {
    readonly onClose?: () => void;
    readonly pollEventsJson?: (epoch: number) => string;
    readonly syncLeaseGraceMs?: number;
  }): Promise<NativeEngineManager> {
    const dir = await mkdtemp(join(tmpdir(), "tearleads-eb-events-"));
    tempDirs.push(dir);
    return new NativeEngineManager({
      backend: {
        openMemory: () => ({
          ...createStubNativeSyncHandleMethods(),
          callRawProto: () => new Uint8Array([1]),
          close() {
            options?.onClose?.();
          },
          enableNativeSync: ({ enabled }) => ({
            epoch: enabled ? 1 : 0,
            ok: true as const,
          }),
          ...(options?.pollEventsJson
            ? { pollEventsJson: options.pollEventsJson }
            : {}),
        }),
        openPersistent: () => {
          throw new Error("unused");
        },
      },
      engineDir: join(dir, "native-engine"),
      syncLeaseGraceMs: options?.syncLeaseGraceMs,
    });
  }

  test("enforces method, availability, connection header, params, and payload bounds", async () => {
    const token = createNativeBridgeToken();
    const authPolicy = {
      allowedHost: defaultHost,
      allowedOrigin: defaultOrigin,
      token,
    };
    const unavailableHandler = createNativeBridgeHandler({
      authPolicy,
      engineManager: null,
    });

    const getRes = await unavailableHandler(
      createTestBridgeRequest(ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH, {
        method: "GET",
        token,
      }),
    );
    expect(getRes?.status).toBe(405);
    expect(getRes?.headers.get("cache-control")).toBe("no-store");

    const unavailRes = await unavailableHandler(
      createTestBridgeRequest(ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH, {
        body: { epoch: 1 },
        headers: { [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: "c-1" },
        token,
      }),
    );
    expect(unavailRes?.status).toBe(503);

    const manager = await createStubSyncManager();
    const handler = createNativeBridgeHandler({
      authPolicy,
      engineManager: manager,
    });
    try {
      const missingHeader = await handler(
        createTestBridgeRequest(ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH, {
          body: { epoch: 1 },
          token,
        }),
      );
      expect(missingHeader?.status).toBe(400);

      for (const badBody of [
        { epoch: -1 },
        { epoch: "1" },
        { epoch: 1, timeoutMs: -5 },
        { epoch: 1, timeoutMs: "bad" },
      ]) {
        const badRes = await handler(
          createTestBridgeRequest(ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH, {
            body: badBody,
            headers: { [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: "c-1" },
            token,
          }),
        );
        expect(badRes?.status).toBe(400);
      }

      const oversized = await handler(
        createTestBridgeRequest(ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH, {
          body: { epoch: 1, pad: "x".repeat(70 * 1024) },
          headers: { [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: "c-1" },
          token,
        }),
      );
      expect(oversized?.status).toBe(413);
    } finally {
      manager.closeAll();
    }
  });

  test("rejects malformed enableNativeSync params", () => {
    for (const bad of [
      null,
      [],
      {},
      { enabled: "true" },
      { apiOrigin: 123, enabled: true },
      { enabled: true, httpTimeoutMs: 0 },
      { enabled: true, httpTimeoutMs: 1.5 },
      { enabled: true, wsConnectTimeoutMs: -10 },
    ]) {
      expect(() => parseEnableNativeSyncParams(bad)).toThrow();
    }
    expect(
      parseEnableNativeSyncParams({
        apiOrigin: "https://api.example",
        enabled: true,
        httpTimeoutMs: 5_000,
        wsConnectTimeoutMs: 3_000,
      }),
    ).toEqual({
      apiOrigin: "https://api.example",
      enabled: true,
      httpTimeoutMs: 5_000,
      wsConnectTimeoutMs: 3_000,
    });
  });

  test("configures Bun.serve idleTimeout strictly above poll cap and serves parked long-polls over TCP", async () => {
    expect(ELECTROBUN_APP_SERVER_DEFAULTS.idleTimeout).toBe(
      ELECTROBUN_BRIDGE_SERVER_IDLE_TIMEOUT_SECONDS,
    );
    expect(ELECTROBUN_APP_SERVER_DEFAULTS.idleTimeout * 1_000).toBeGreaterThan(
      MAX_ENGINE_EVENTS_POLL_TIMEOUT_MS,
    );

    const token = createNativeBridgeToken();
    const queued: Array<{ readonly message: string; readonly type: string }> =
      [];
    const manager = await createStubSyncManager({
      pollEventsJson: (epoch) =>
        JSON.stringify({
          closed: false,
          epoch,
          events: queued.splice(0, queued.length),
        }),
    });
    let serverHost = "";
    let serverOrigin = "";
    const server = Bun.serve({
      async fetch(req) {
        const handler = createNativeBridgeHandler({
          authPolicy: {
            allowedHost: serverHost,
            allowedOrigin: serverOrigin,
            token,
          },
          engineManager: manager,
        });
        return (
          (await handler(req)) ?? new Response("Not found", { status: 404 })
        );
      },
      hostname: "127.0.0.1",
      ...ELECTROBUN_APP_SERVER_DEFAULTS,
      port: 0,
    });
    serverHost = server.url.host;
    serverOrigin = server.url.origin;

    try {
      const baseHeaders = {
        "content-type": "application/json",
        origin: serverOrigin,
        [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
      };
      const postRpc = (body: object, extraHeaders?: Record<string, string>) =>
        fetch(`${serverOrigin}${ELECTROBUN_NATIVE_ENGINE_PATH}`, {
          body: JSON.stringify(body),
          headers: { ...baseHeaders, ...extraHeaders },
          method: "POST",
        });
      expect(
        (
          await postRpc({
            connectionId: "tcp-1",
            method: "open",
            params: {
              cipher: "chacha20",
              dbName: "tcp-db",
              key: "",
              persistence: "memory",
            },
          })
        ).status,
      ).toBe(200);
      expect(
        await (
          await postRpc({
            connectionId: "tcp-1",
            method: "enableNativeSync",
            params: { enabled: true },
          })
        ).json(),
      ).toEqual({ epoch: 1, ok: true });

      const pollPromise = fetch(
        `${serverOrigin}${ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH}`,
        {
          body: JSON.stringify({ epoch: 1, timeoutMs: 2_500 }),
          headers: {
            ...baseHeaders,
            [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: "tcp-1",
          },
          method: "POST",
        },
      );
      await Bun.sleep(40);
      queued.push({ message: "tcp-event", type: "syncTrace" });

      const pollRes = await pollPromise;
      expect(pollRes.status).toBe(200);
      expect(await pollRes.json()).toEqual({
        closed: false,
        epoch: 1,
        events: [{ message: "tcp-event", type: "syncTrace" }],
      });
    } finally {
      manager.closeAll();
      await server.stop(true);
    }
  });

  test("maps pollEventsJson errors to HTTP 500 and expires abandoned sync connections automatically", async () => {
    const token = createNativeBridgeToken();
    let closedHandles = 0;
    let shouldThrow = true;
    const manager = await createStubSyncManager({
      onClose: () => {
        closedHandles += 1;
      },
      pollEventsJson: (epoch) => {
        if (shouldThrow) {
          throw new Error("poll boom");
        }
        return JSON.stringify({ closed: false, epoch, events: [] });
      },
      syncLeaseGraceMs: 45,
    });
    const handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: defaultHost,
        allowedOrigin: defaultOrigin,
        token,
      },
      engineManager: manager,
    });

    const originalError = console.error;
    console.error = () => {};
    try {
      await manager.handleRequest({
        connectionId: "orphan-1",
        method: "open",
        params: {
          cipher: "chacha20",
          dbName: "orphan-db",
          key: "",
          persistence: "memory",
        },
      });
      expect(
        await manager.handleRequest({
          connectionId: "orphan-1",
          method: "enableNativeSync",
          params: { enabled: true },
        }),
      ).toEqual({ epoch: 1, ok: true });

      const errRes = await handler(
        createTestBridgeRequest(ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH, {
          body: { epoch: 1, timeoutMs: 200 },
          headers: { [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: "orphan-1" },
          token,
        }),
      );
      expect(errRes?.status).toBe(500);
      expect(await errRes?.text()).toBe("poll boom");

      // Pump remains active after HTTP 500; a subsequent poll parks cleanly.
      shouldThrow = false;
      const okRes = await handler(
        createTestBridgeRequest(ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH, {
          body: { epoch: 1, timeoutMs: 25 },
          headers: { [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: "orphan-1" },
          token,
        }),
      );
      expect(okRes?.status).toBe(200);
      expect(closedHandles).toBe(0);

      // Abandoning the connection without polling closes the handle after lease grace.
      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline && closedHandles === 0) {
        await Bun.sleep(10);
      }
      expect(closedHandles).toBe(1);
      expect(
        await manager.handleProtoCall("orphan-1", new Uint8Array([1])),
      ).toMatchObject({ ok: false, status: 400 });
    } finally {
      console.error = originalError;
      manager.closeAll();
    }
  });
});
