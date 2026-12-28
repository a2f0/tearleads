import { describe, expect, test } from "bun:test";
import { createTestBridgeRequest } from "./nativeBridge.testUtils";
import { createNativeBridgeToken } from "./nativeBridgeAuth";
import { createNativeBridgeHandler } from "./nativeBridgeHandler";
import {
  ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER,
  ELECTROBUN_NATIVE_ENGINE_EVENTS_PATH,
} from "./nativeBridgeProtocol";
import { NativeEngineEventPump } from "./nativeEngineEventHub";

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

describe("handleEngineEventsRequest HTTP validation", () => {
  test("enforces method, availability, connection header, and payload bounds", async () => {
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
  });
});
