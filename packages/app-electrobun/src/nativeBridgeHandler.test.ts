import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNativeBridgeToken } from "./nativeBridgeAuth";
import { createNativeBridgeHandler } from "./nativeBridgeHandler";
import {
  ELECTROBUN_NATIVE_BRIDGE_GLOBAL_KEY,
  ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER,
  ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER,
  ELECTROBUN_NATIVE_ENGINE_PATH,
  ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
  ELECTROBUN_NATIVE_STORAGE_WIPE_PATH,
} from "./nativeBridgeProtocol";
import { NativeEngineManager } from "./nativeEngineManager";
import {
  createElectrobunNativeBridgeClient,
  readElectrobunNativeBridgeConfig,
  resolveElectrobunNativeStorageConfig,
} from "./renderer/nativeBridgeClient";

describe("nativeBridgeHandler and renderer client (dylib-free)", () => {
  let rootDir = "";
  let token = "";
  let engineDir = "";
  let engineManager: NativeEngineManager;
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

  function authedProtoRequest(
    body: Uint8Array,
    connectionId?: string,
    extraHeaders?: Record<string, string>,
  ): Request {
    return new Request(
      `http://127.0.0.1:3002${ELECTROBUN_NATIVE_ENGINE_PROTO_PATH}`,
      {
        body: new Uint8Array(body),
        headers: {
          "content-type": "application/octet-stream",
          host: "127.0.0.1:3002",
          origin: "http://127.0.0.1:3002",
          [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
          ...(connectionId !== undefined
            ? { [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: connectionId }
            : {}),
          ...extraHeaders,
        },
        method: "POST",
      },
    );
  }

  beforeEach(async () => {
    rootDir = await mkdtemp(join(tmpdir(), "tearleads-electrobun-handler-"));
    token = createNativeBridgeToken();
    engineDir = join(rootDir, "native-engine");
    engineManager = new NativeEngineManager({
      backend: {
        openMemory: () => ({
          callRawProto: (req) => new Uint8Array([...req, 0xaa]),
          close: () => undefined,
        }),
        openPersistent: () => {
          throw new Error("unexpected persistent open");
        },
      },
      engineDir,
    });
    handler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      engineManager,
    });
  });

  afterEach(async () => {
    engineManager.closeAll();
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
      engineManager: null,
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
      (await unavailable(authedRequest(ELECTROBUN_NATIVE_STORAGE_WIPE_PATH)))
        ?.status,
    ).toBe(503);
    expect(
      (await unavailable(authedRequest(ELECTROBUN_NATIVE_ENGINE_PROTO_PATH)))
        ?.status,
    ).toBe(503);
  });

  test("returns 404 on unknown or retired routes, 400 on malformed engine payloads, and 413 on oversized requests", async () => {
    expect(
      (await handler(authedRequest("/__electrobun/native/sqlite", {})))?.status,
    ).toBe(404);
    expect(
      (await handler(authedRequest("/__electrobun/native/blobs/stat", {})))
        ?.status,
    ).toBe(404);
    expect(
      (
        await handler(
          authedRequest(ELECTROBUN_NATIVE_ENGINE_PATH, {
            connectionId: "e1",
            method: "ping",
          }),
        )
      )?.status,
    ).toBe(200);
    expect(
      (await handler(authedRequest(ELECTROBUN_NATIVE_ENGINE_PATH, {})))?.status,
    ).toBe(400);
    expect(
      (
        await handler(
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
          "content-length": String(100 * 1024),
          "content-type": "application/json",
          host: "127.0.0.1:3002",
          origin: "http://127.0.0.1:3002",
          [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
        },
        method: "POST",
      },
    );
    expect((await handler(oversized))?.status).toBe(413);

    const oversizedNoContentLength = new Request(
      `http://127.0.0.1:3002${ELECTROBUN_NATIVE_ENGINE_PATH}`,
      {
        body: JSON.stringify({
          connectionId: "e1",
          method: "ping",
          pad: "x".repeat(70 * 1024),
        }),
        headers: {
          "content-type": "application/json",
          host: "127.0.0.1:3002",
          origin: "http://127.0.0.1:3002",
          [ELECTROBUN_NATIVE_BRIDGE_TOKEN_HEADER]: token,
        },
        method: "POST",
      },
    );
    expect((await handler(oversizedNoContentLength))?.status).toBe(413);

    // Binary proto endpoint rejects missing connection header, unopened handles,
    // oversized bodies, and backend exceptions cleanly.
    expect(
      (await handler(authedProtoRequest(new Uint8Array([1, 2, 3]))))?.status,
    ).toBe(400);
    expect(
      (
        await handler(
          authedProtoRequest(new Uint8Array([1]), "e-proto", {
            "content-length": String(400 * 1024 * 1024),
          }),
        )
      )?.status,
    ).toBe(413);
    expect(
      (
        await handler(
          authedProtoRequest(new Uint8Array([1, 2, 3]), "unopened-conn"),
        )
      )?.status,
    ).toBe(400);

    const throwingManager = new NativeEngineManager({
      backend: {
        openMemory: () => ({
          callRawProto: () => {
            throw new Error("native proto panic");
          },
          close: () => undefined,
        }),
        openPersistent: () => {
          throw new Error("unexpected persistent open");
        },
      },
      engineDir: join(rootDir, "native-engine-throw"),
    });
    const throwingHandler = createNativeBridgeHandler({
      authPolicy: {
        allowedHost: "127.0.0.1:3002",
        allowedOrigin: "http://127.0.0.1:3002",
        token,
      },
      engineManager: throwingManager,
    });
    await throwingHandler(
      authedRequest(ELECTROBUN_NATIVE_ENGINE_PATH, {
        connectionId: "boom",
        method: "open",
        params: {
          cipher: "chacha20",
          dbName: "boom",
          key: "",
          persistence: "memory",
        },
      }),
    );
    const failedProto = await throwingHandler(
      authedProtoRequest(new Uint8Array([1]), "boom"),
    );
    expect(failedProto?.status).toBe(500);
    expect(await failedProto?.text()).toContain("native proto panic");
    throwingManager.closeAll();
  });

  test("reads preload bridge config, drives engine ping and wipe, and surfaces HTTP failures", async () => {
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

    expect(
      await bridgeClient.postJson(ELECTROBUN_NATIVE_ENGINE_PATH, {
        connectionId: "e1",
        method: "ping",
      }),
    ).toEqual({ message: "pong", ok: true });

    await bridgeClient.postJson(ELECTROBUN_NATIVE_ENGINE_PATH, {
      connectionId: "e-bin",
      method: "open",
      params: {
        cipher: "chacha20",
        dbName: "bin",
        key: "",
        persistence: "memory",
      },
    });
    const protoResp = await bridgeClient.postBinary(
      ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
      new Uint8Array([10, 20, 30]),
      { [ELECTROBUN_NATIVE_ENGINE_CONNECTION_HEADER]: "e-bin" },
    );
    expect(protoResp).toEqual(new Uint8Array([10, 20, 30, 0xaa]));
    await bridgeClient.postJson(ELECTROBUN_NATIVE_ENGINE_PATH, {
      connectionId: "e-bin",
      method: "close",
    });

    await bridgeClient.wipeStorage();
    expect(existsSync(engineDir)).toBe(false);

    let capturedBinaryBody: Uint8Array | undefined;
    const failingClient = createElectrobunNativeBridgeClient(
      token,
      async (_path, init) => {
        if (init?.body instanceof Uint8Array) {
          capturedBinaryBody = init.body;
        }
        return new Response("Denied", { status: 403 });
      },
    );
    await expect(
      failingClient.postBinary(
        ELECTROBUN_NATIVE_ENGINE_PROTO_PATH,
        new Uint8Array([9, 8, 7]),
      ),
    ).rejects.toThrow("Denied");
    expect(capturedBinaryBody).toEqual(new Uint8Array([0, 0, 0]));
    await expect(
      failingClient.postJson(ELECTROBUN_NATIVE_ENGINE_PATH, {}),
    ).rejects.toThrow("Denied");
    await expect(failingClient.wipeStorage()).rejects.toThrow("Denied");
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
});
