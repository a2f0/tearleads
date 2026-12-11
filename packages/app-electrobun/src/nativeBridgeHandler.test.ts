import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDatabaseConnectionLostError } from "@tearleads/client-sdk/sqlite";
import type { NativeSqliteDatabase } from "@tearleads/core/native";
import { NativeBlobManager } from "./nativeBlobManager";
import { createNativeBridgeToken } from "./nativeBridgeAuth";
import { createNativeBridgeHandler } from "./nativeBridgeHandler";
import {
  ELECTROBUN_BLOB_KEY_HEADER,
  ELECTROBUN_BLOB_NAMESPACE_HEADER,
  ELECTROBUN_NATIVE_BLOB_READ_PATH,
  ELECTROBUN_NATIVE_BLOB_STAT_PATH,
  ELECTROBUN_NATIVE_BLOB_WRITE_PATH,
  ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY,
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_SQLITE_PATH,
  ELECTROBUN_NATIVE_STORAGE_WIPE_PATH,
} from "./nativeBridgeProtocol";
import { NativeEngineManager } from "./nativeEngineManager";
import {
  type NativeSqliteBackend,
  NativeSqliteManager,
} from "./nativeSqliteManager";
import { createElectrobunNativeBlobStore } from "./renderer/electrobunNativeBlobStore";
import { createElectrobunNativeSQLiteRuntime } from "./renderer/electrobunNativeSqliteRuntime";
import { transitionNativeSqliteRuntimeState } from "./renderer/electrobunNativeSqliteRuntimeState";
import {
  createElectrobunNativeBridgeClient,
  readElectrobunNativeBridgeConfig,
  resolveElectrobunNativeStorageConfig,
} from "./renderer/nativeBridgeClient";

const ENCODER = new TextEncoder();

describe("nativeBridgeHandler and renderer adapters (dylib-free)", () => {
  let rootDir = "";
  let token = "";
  let sqliteDir = "";
  let blobsDir = "";
  let blobManager: NativeBlobManager;
  let sqliteManager: NativeSqliteManager;
  let handler: (req: Request) => Promise<Response | null>;

  function authedRequest(path: string, body?: unknown): Request {
    return new Request(`http://127.0.0.1:3002${path}`, {
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      headers: {
        "content-type": "application/json",
        host: "127.0.0.1:3002",
        origin: "http://127.0.0.1:3002",
        [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
      },
      method: "POST",
    });
  }

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-electrobun-handler-"));
    token = createNativeBridgeToken();
    sqliteDir = join(rootDir, "native-sqlite");
    blobsDir = join(rootDir, "native-blobs");
    blobManager = new NativeBlobManager(blobsDir);
    const makeDb = (): NativeSqliteDatabase => ({
      close() {},
      exec(options) {
        return {
          rows:
            options.rowMode === "array"
              ? [[options.sql]]
              : [{ sql: options.sql }],
        };
      },
    });
    const backend: NativeSqliteBackend = {
      openMemory: makeDb,
      openPersistent(databaseFile) {
        writeFileSync(databaseFile, "stub");
        return makeDb();
      },
    };
    sqliteManager = new NativeSqliteManager({
      backend,
      onWipeBlobs: () => blobManager.wipeAll(),
      sqliteDir,
    });
    handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      blobManager,
      sqliteManager,
    });
  });

  afterEach(async () => {
    sqliteManager.closeAll();
    await blobManager.closeAll();
    await rm(rootDir, { force: true, recursive: true });
  });

  test("ignores non-bridge paths and returns 503 when managers are absent", async () => {
    expect(
      await handler(new Request("http://127.0.0.1:3002/index.html")),
    ).toBeNull();

    const unavailable = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      blobManager: null,
      sqliteManager: null,
    });
    expect(
      (
        await unavailable(
          authedRequest(ELECTROBUN_NATIVE_ENGINE_PATH, {
            connectionId: "e1",
            method: "ping",
          }),
        )
      )?.status,
    ).toBe(503);
    expect(
      (
        await unavailable(
          authedRequest(ELECTROBUN_NATIVE_SQLITE_PATH, {
            connectionId: "c1",
            method: "ping",
          }),
        )
      )?.status,
    ).toBe(503);
    expect(
      (
        await unavailable(
          authedRequest(ELECTROBUN_NATIVE_BLOB_STAT_PATH, {
            namespace: "ns",
            storageKey: "k",
          }),
        )
      )?.status,
    ).toBe(503);
    expect(
      (await unavailable(authedRequest(ELECTROBUN_NATIVE_STORAGE_WIPE_PATH)))
        ?.status,
    ).toBe(503);
  });

  test("returns 400 on malformed payloads and invalid blob ranges, 413 on oversized single writes, and 404 on unknown routes", async () => {
    expect(
      (await handler(authedRequest("/__electrobun/native/blobs/unknown")))
        ?.status,
    ).toBe(404);
    expect(
      (await handler(authedRequest(ELECTROBUN_NATIVE_SQLITE_PATH, {})))?.status,
    ).toBe(400);
    expect(
      (
        await handler(
          authedRequest(ELECTROBUN_NATIVE_BLOB_READ_PATH, {
            byteLength: -5,
            namespace: "ns",
            offset: 0,
            storageKey: "k",
          }),
        )
      )?.status,
    ).toBe(400);

    const oversizedWrite = new Request(
      `http://127.0.0.1:3002${ELECTROBUN_NATIVE_BLOB_WRITE_PATH}`,
      {
        body: new Uint8Array(4 * 1024 * 1024 + 1),
        headers: {
          [ELECTROBUN_BLOB_KEY_HEADER]: "huge",
          [ELECTROBUN_BLOB_NAMESPACE_HEADER]: "ns",
          host: "127.0.0.1:3002",
          origin: "http://127.0.0.1:3002",
          [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
        },
        method: "POST",
      },
    );
    expect((await handler(oversizedWrite))?.status).toBe(413);
  });

  test("drives SQLite runtime, chunked blob store, and storage wipe without dylib", async () => {
    const scope: Record<string, unknown> = {
      [ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY]: {
        nativeKeystore: true,
        nativeStorage: true,
        token,
      },
    };
    expect(readElectrobunNativeBridgeConfig(scope)).toEqual({
      nativeKeystore: true,
      nativeStorage: true,
      token,
    });

    const bridgeClient = createElectrobunNativeBridgeClient(
      token,
      async (path, init) => {
        const headers = new Headers(init?.headers);
        headers.set("host", "127.0.0.1:3002");
        headers.set("origin", "http://127.0.0.1:3002");
        const res = await handler(
          new Request(`http://127.0.0.1:3002${path}`, { ...init, headers }),
        );
        if (!res) throw new Error(`Unhandled ${path}`);
        return res;
      },
    );

    const runtime = createElectrobunNativeSQLiteRuntime(bridgeClient);
    await runtime.client.init({
      cipher: "chacha20",
      dbName: "mock-db",
      key: randomBytes(32).toString("base64"),
      persistence: "opfs-sahpool",
    });
    expect(
      await runtime.client.exec({ rowMode: "object", sql: "SELECT 1" }),
    ).toEqual({ ok: true, rows: [{ sql: "SELECT 1" }] });

    // Cancelled delete(current) closes instead of deleting.
    await runtime.client.delete(() => false);
    expect(existsSync(sqliteDir)).toBe(true);

    const store = createElectrobunNativeBlobStore(bridgeClient, "ns-1");
    await store.writeBytes("slot-1", ENCODER.encode("hello-chunked-read"));
    expect(await store.readBytes("slot-1")).toEqual(
      ENCODER.encode("hello-chunked-read"),
    );

    // Device reset clearNativeCache wipes BOTH native SQLite and native blobs.
    await bridgeClient.wipeStorage();
    expect(existsSync(sqliteDir)).toBe(false);
    expect(existsSync(blobsDir)).toBe(false);
    expect(await store.readBytes("slot-1")).toBeNull();

    runtime.destroy();
    await expect(runtime.client.ping()).rejects.toThrow("destroyed");
  });

  test("surfaces HTTP failure details from nativeBridgeClient and obeys runtime state transitions", async () => {
    const failingClient = createElectrobunNativeBridgeClient(
      token,
      async () => new Response("Denied", { status: 403 }),
    );
    await expect(
      failingClient.postJson(ELECTROBUN_NATIVE_SQLITE_PATH, {}),
    ).rejects.toThrow("Denied");
    await expect(failingClient.wipeStorage()).rejects.toThrow("Denied");

    const dummySlot = {
      client: {} as ReturnType<
        typeof createElectrobunNativeSQLiteRuntime
      >["client"],
      closeBestEffort: async () => undefined,
      id: "slot-1",
    };
    const closed = transitionNativeSqliteRuntimeState(
      { active: dummySlot, status: "active" },
      { keepalive: true, type: "close" },
    );
    expect(closed.nextState.status).toBe("closed");
    expect(closed.effect).toEqual({
      keepalive: true,
      slot: dummySlot,
      type: "retire",
    });
    expect(
      transitionNativeSqliteRuntimeState(closed.nextState, {
        keepalive: false,
        type: "close",
      }).effect,
    ).toEqual({ type: "none" });
  });

  test("notifies subscribeWorkerError with DatabaseConnectionLostError when another page supersedes the connection", async () => {
    const bridgeClient = createElectrobunNativeBridgeClient(
      token,
      async (path, init) => {
        const headers = new Headers(init?.headers);
        headers.set("host", "127.0.0.1:3002");
        headers.set("origin", "http://127.0.0.1:3002");
        const res = await handler(
          new Request(`http://127.0.0.1:3002${path}`, { ...init, headers }),
        );
        if (!res) throw new Error(`Unhandled ${path}`);
        return res;
      },
    );
    const key = randomBytes(32).toString("base64");
    const pageA = createElectrobunNativeSQLiteRuntime(bridgeClient);
    const pageB = createElectrobunNativeSQLiteRuntime(bridgeClient);
    const observedErrors: Error[] = [];
    const unsubscribe = pageA.subscribeWorkerError?.((error) => {
      observedErrors.push(error);
    });
    try {
      await pageA.client.init({
        cipher: "chacha20",
        dbName: "bfcache-db",
        key,
        persistence: "opfs-sahpool",
      });
      await pageB.client.init({
        cipher: "chacha20",
        dbName: "bfcache-db",
        key,
        persistence: "opfs-sahpool",
      });

      let caught: unknown;
      try {
        await pageA.client.exec({ sql: "SELECT 1" });
      } catch (error) {
        caught = error;
      }
      expect(isDatabaseConnectionLostError(caught)).toBe(true);
      expect(observedErrors).toHaveLength(1);
      expect(isDatabaseConnectionLostError(observedErrors[0])).toBe(true);
    } finally {
      unsubscribe?.();
      pageA.destroy();
      pageB.destroy();
    }
  });

  test("fails closed when preload bridge config is missing or disabled", () => {
    expect(() => resolveElectrobunNativeStorageConfig(null)).toThrow(
      "was not injected by the host preload",
    );
    expect(() =>
      resolveElectrobunNativeStorageConfig({
        nativeKeystore: false,
        nativeStorage: false,
        token,
      }),
    ).toThrow("was not injected by the host preload");
    expect(
      resolveElectrobunNativeStorageConfig({
        nativeKeystore: true,
        nativeStorage: true,
        token,
      }),
    ).toEqual({ nativeKeystore: true, nativeStorage: true, token });
  });

  test("validates engine RPC routing, malformed payloads, and 413 size bounds without dylib", async () => {
    const engineManager = new NativeEngineManager({
      backend: {
        openMemory: () => ({
          callRawJson: () => '{"ok":true,"result":{}}',
          close: () => undefined,
        }),
        openPersistent: () => {
          throw new Error("unexpected persistent open");
        },
      },
      engineDir: join(rootDir, "native-engine"),
    });
    const engineHandler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      blobManager,
      engineManager,
      sqliteManager,
    });
    try {
      expect(
        (
          await engineHandler(
            authedRequest(ELECTROBUN_NATIVE_ENGINE_PATH, {
              connectionId: "e1",
              method: "ping",
            }),
          )
        )?.status,
      ).toBe(200);
      expect(
        (await engineHandler(authedRequest(ELECTROBUN_NATIVE_ENGINE_PATH, {})))
          ?.status,
      ).toBe(400);
      expect(
        (
          await engineHandler(
            authedRequest(ELECTROBUN_NATIVE_ENGINE_PATH, {
              connectionId: "e1",
              method: "unsupportedMethod",
            }),
          )
        )?.status,
      ).toBe(400);
      const oversized = new Request(
        `http://127.0.0.1:3002${ELECTROBUN_NATIVE_ENGINE_PATH}`,
        {
          body: "{}",
          headers: {
            "content-length": String(400 * 1024 * 1024),
            "content-type": "application/json",
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
            [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
          },
          method: "POST",
        },
      );
      expect((await engineHandler(oversized))?.status).toBe(413);
      const oversizedSqlite = new Request(
        `http://127.0.0.1:3002${ELECTROBUN_NATIVE_SQLITE_PATH}`,
        {
          body: "{}",
          headers: {
            "content-length": String(65 * 1024 * 1024),
            "content-type": "application/json",
            host: "127.0.0.1:3002",
            origin: "http://127.0.0.1:3002",
            [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
          },
          method: "POST",
        },
      );
      expect((await engineHandler(oversizedSqlite))?.status).toBe(413);
    } finally {
      engineManager.closeAll();
    }
  });

  test("routes oversized writeBytes payloads through chunked streaming", async () => {
    const requestedPaths: string[] = [];
    const bridgeClient = createElectrobunNativeBridgeClient(
      token,
      async (path, init) => {
        requestedPaths.push(path);
        const headers = new Headers(init?.headers);
        headers.set("host", "127.0.0.1:3002");
        headers.set("origin", "http://127.0.0.1:3002");
        const res = await handler(
          new Request(`http://127.0.0.1:3002${path}`, { ...init, headers }),
        );
        if (!res) throw new Error(`Unhandled ${path}`);
        return res;
      },
    );
    const store = createElectrobunNativeBlobStore(bridgeClient, "stream-write");
    const payload = new Uint8Array(4 * 1024 * 1024 + 64);
    payload.fill(7);
    await store.writeBytes("oversized-direct", payload);
    expect(requestedPaths).toContain("/__electrobun/native/blobs/write-begin");
    expect(requestedPaths).toContain("/__electrobun/native/blobs/write-commit");
    expect((await store.readBytes("oversized-direct"))?.byteLength).toBe(
      payload.byteLength,
    );
  });
});
