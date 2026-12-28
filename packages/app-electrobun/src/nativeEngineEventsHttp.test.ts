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

  async function openAndEnableSync(
    manager: NativeEngineManager,
    connectionId: string,
    dbName: string,
  ): Promise<void> {
    await manager.handleRequest({
      connectionId,
      method: "open",
      params: { cipher: "chacha20", dbName, key: "", persistence: "memory" },
    });
    expect(
      await manager.handleRequest({
        connectionId,
        method: "enableNativeSync",
        params: { enabled: true },
      }),
    ).toEqual({ epoch: 1, ok: true });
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
      await openAndEnableSync(manager, "orphan-1", "orphan-db");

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

  test("keeps sync handle alive across proto traffic and cancels queued close when a poll returns", async () => {
    let liveClosed = 0;
    const manager = await createStubSyncManager({
      onClose: () => {
        liveClosed += 1;
      },
      syncLeaseGraceMs: 55,
    });
    try {
      await openAndEnableSync(manager, "live-1", "live-db");

      // Proto RPC activity keeps the lease alive across >2x syncLeaseGraceMs.
      for (let i = 0; i < 4; i += 1) {
        await Bun.sleep(30);
        expect(
          await manager.handleProtoCall("live-1", new Uint8Array([i])),
        ).toMatchObject({ ok: true });
      }
      expect(liveClosed).toBe(0);
    } finally {
      manager.closeAll();
    }

    // Prove that when another connection's slow callRawProto blocks the event
    // loop past syncLeaseGraceMs so the lease timer fires, a poll arriving on
    // the connection before the yielded queued close runs cancels the close.
    let raceClosed = 0;
    const raceDir = await mkdtemp(join(tmpdir(), "tearleads-eb-race-"));
    tempDirs.push(raceDir);
    let openIndex = 0;
    const blocker = new NativeEngineManager({
      backend: {
        openMemory: () => {
          const isBlocker = openIndex === 1;
          openIndex += 1;
          return {
            ...createStubNativeSyncHandleMethods(),
            callRawProto: () => {
              if (isBlocker) {
                const until = Date.now() + 65;
                while (Date.now() < until) {
                  // Intentional busy-wait simulating slow native FFI call.
                }
              }
              return new Uint8Array([9]);
            },
            close() {
              if (!isBlocker) {
                raceClosed += 1;
              }
            },
            enableNativeSync: ({ enabled }) => ({
              epoch: enabled ? 1 : 0,
              ok: true as const,
            }),
            pollEventsJson: (epoch) =>
              JSON.stringify({ closed: false, epoch, events: [] }),
          };
        },
        openPersistent: () => {
          throw new Error("unused");
        },
      },
      engineDir: join(raceDir, "native-engine"),
      syncLeaseGraceMs: 35,
    });
    try {
      for (const [connectionId, dbName] of [
        ["race-1", "race-db"],
        ["other-1", "other-db"],
      ] as const) {
        await blocker.handleRequest({
          connectionId,
          method: "open",
          params: {
            cipher: "chacha20",
            dbName,
            key: "",
            persistence: "memory",
          },
        });
      }
      await blocker.handleRequest({
        connectionId: "race-1",
        method: "enableNativeSync",
        params: { enabled: true },
      });
      // Block the event loop past race-1's 35 ms grace on an unrelated handle
      // (so race-1 gets no markActivity), then immediately attach a poll.
      expect(
        await blocker.handleProtoCall("other-1", new Uint8Array([1])),
      ).toMatchObject({ ok: true });
      const ac = new AbortController();
      const poll = blocker.waitForEvents("race-1", 1, 5_000, ac.signal);
      await Bun.sleep(60);
      expect(raceClosed).toBe(0);
      expect(
        await blocker.handleProtoCall("race-1", new Uint8Array([2])),
      ).toMatchObject({ ok: true });
      ac.abort();
      await poll;
    } finally {
      blocker.closeAll();
    }
  });

  test("closes engine handle automatically when Rust driver poll returns closed: true", async () => {
    let closedHandles = 0;
    const manager = await createStubSyncManager({
      onClose: () => {
        closedHandles += 1;
      },
      pollEventsJson: (epoch) =>
        JSON.stringify({ closed: true, epoch, events: [] }),
    });
    try {
      await openAndEnableSync(manager, "driver-exit-1", "driver-exit-db");
      const pollRes = await manager.waitForEvents("driver-exit-1", 1, 200);
      expect(pollRes.ok).toBe(true);
      const deadline = Date.now() + 500;
      while (Date.now() < deadline && closedHandles === 0) {
        await Bun.sleep(5);
      }
      expect(closedHandles).toBe(1);
      expect(
        await manager.handleProtoCall("driver-exit-1", new Uint8Array([1])),
      ).toMatchObject({ ok: false, status: 400 });
    } finally {
      manager.closeAll();
    }
  });
});
