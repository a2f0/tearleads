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
  ELECTROBUN_BRIDGE_SERVER_IDLE_TIMEOUT_SECONDS,
} from "./nativeBridgeHandler";
import {
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER,
  ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
  ELECTROBUN_NATIVE_ENGINE_PATH,
} from "./nativeBridgeProtocol";
import { NativeEngineEventPump } from "./nativeEngineEventHub";
import { NativeEngineManager } from "./nativeEngineManager";
import {
  MAX_ENGINE_EVENTS_POLL_TIMEOUT_MS,
  parseEnableNativeSyncParams,
} from "./nativeEngineParams";

describe("NativeEngineEventPump", () => {
  test("returns closed immediately for stale or disabled epochs and delivers queued batches", async () => {
    const queued: Array<{ readonly type: string; readonly message: string }> =
      [];
    let pollCalls = 0;
    const pump = new NativeEngineEventPump((epoch) => {
      pollCalls += 1;
      const events = queued.splice(0, queued.length);
      return JSON.stringify({ closed: false, epoch, events });
    });

    // Disabled (epoch 0) returns closed immediately without polling.
    expect(JSON.parse(await pump.waitForEvents(1, 500))).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });
    expect(pollCalls).toBe(0);

    pump.setEpoch(2);
    // Stale epoch 1 returns closed immediately.
    expect(JSON.parse(await pump.waitForEvents(1, 500))).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });

    // Parked waiter wakes immediately when markActivity flushes a queued event.
    const pending = pump.waitForEvents(2, 5_000);
    queued.push({ message: "arrived", type: "syncTrace" });
    pump.markActivity();
    expect(JSON.parse(await pending)).toEqual({
      closed: false,
      epoch: 2,
      events: [{ message: "arrived", type: "syncTrace" }],
    });

    // AbortSignal unparks cleanly with an empty non-closed batch.
    const abortController = new AbortController();
    const abortedWait = pump.waitForEvents(2, 5_000, abortController.signal);
    abortController.abort();
    expect(JSON.parse(await abortedWait)).toEqual({
      closed: false,
      epoch: 2,
      events: [],
    });

    // Advancing epoch or closing resolves all parked waiters with closed: true.
    const waiterA = pump.waitForEvents(2, 5_000);
    const waiterB = pump.waitForEvents(2, 5_000);
    pump.close();
    expect(JSON.parse(await waiterA)).toEqual({
      closed: true,
      epoch: 2,
      events: [],
    });
    expect(JSON.parse(await waiterB)).toEqual({
      closed: true,
      epoch: 2,
      events: [],
    });
  });

  test("resolves all waiters on the same epoch when poll returns closed: true", async () => {
    let closed = false;
    const pump = new NativeEngineEventPump((epoch) =>
      JSON.stringify({ closed, epoch, events: [] }),
    );
    pump.setEpoch(1);
    const w1 = pump.waitForEvents(1, 5_000);
    const w2 = pump.waitForEvents(1, 5_000);
    closed = true;
    pump.flush();
    expect(JSON.parse(await w1)).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });
    expect(JSON.parse(await w2)).toEqual({
      closed: true,
      epoch: 1,
      events: [],
    });
  });
});

describe("handleEngineEventsRequest HTTP validation and Bun.serve idle timeout", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0, tempDirs.length)) {
      await rm(dir, { force: true, recursive: true });
    }
  });

  test("enforces method, availability, connection header, params, and payload bounds", async () => {
    const token = createNativeBridgeToken();
    const unavailableHandler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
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

    const dir = await mkdtemp(join(tmpdir(), "tearleads-eb-events-http-"));
    tempDirs.push(dir);
    const manager = new NativeEngineManager({
      backend: {
        openMemory: () => ({
          ...createStubNativeSyncHandleMethods(),
          callRawProto: () => new Uint8Array(),
          close() {},
        }),
        openPersistent: () => {
          throw new Error("unused");
        },
      },
      engineDir: join(dir, "native-engine"),
    });
    const handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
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
    expect(
      ELECTROBUN_BRIDGE_SERVER_IDLE_TIMEOUT_SECONDS * 1_000,
    ).toBeGreaterThan(MAX_ENGINE_EVENTS_POLL_TIMEOUT_MS);

    const dir = await mkdtemp(join(tmpdir(), "tearleads-eb-serve-poll-"));
    tempDirs.push(dir);
    const token = createNativeBridgeToken();
    const queued: Array<{ readonly message: string; readonly type: string }> =
      [];
    const manager = new NativeEngineManager({
      backend: {
        openMemory: () => ({
          callRawProto: () => new Uint8Array(),
          close() {},
          enableNativeSync: ({ enabled }) => ({
            epoch: enabled ? 1 : 0,
            ok: true as const,
          }),
          pollEventsJson: (epoch) =>
            JSON.stringify({
              closed: false,
              epoch,
              events: queued.splice(0, queued.length),
            }),
        }),
        openPersistent: () => {
          throw new Error("unused");
        },
      },
      engineDir: join(dir, "native-engine"),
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
      idleTimeout: ELECTROBUN_BRIDGE_SERVER_IDLE_TIMEOUT_SECONDS,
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
      const openRes = await fetch(
        `${serverOrigin}${ELECTROBUN_NATIVE_ENGINE_PATH}`,
        {
          body: JSON.stringify({
            connectionId: "tcp-1",
            method: "open",
            params: {
              cipher: "chacha20",
              dbName: "tcp-db",
              key: "",
              persistence: "memory",
            },
          }),
          headers: baseHeaders,
          method: "POST",
        },
      );
      expect(openRes.status).toBe(200);
      const enableRes = await fetch(
        `${serverOrigin}${ELECTROBUN_NATIVE_ENGINE_PATH}`,
        {
          body: JSON.stringify({
            connectionId: "tcp-1",
            method: "enableNativeSync",
            params: { enabled: true },
          }),
          headers: baseHeaders,
          method: "POST",
        },
      );
      expect(await enableRes.json()).toEqual({ epoch: 1, ok: true });

      const pollPromise = fetch(
        `${serverOrigin}${ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH}`,
        {
          body: JSON.stringify({ epoch: 1, timeoutMs: 2_000 }),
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
});
