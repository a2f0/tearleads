import { describe, expect, test } from "bun:test";
import { ELECTROBUN_NATIVE_ENGINE_PATH } from "../nativeBridgeProtocol";
import { createElectrobunNativeEngineClient } from "./electrobunNativeEngineClient";
import type { ElectrobunNativeBridgeClient } from "./nativeBridgeClient";

function makeStubBridge(
  postJson: ElectrobunNativeBridgeClient["postJson"],
): ElectrobunNativeBridgeClient {
  return {
    postBinary: async () => undefined,
    postEmpty: async () => undefined,
    postJson,
    postJsonForBytes: async () => null,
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

  test("forwards call and close RPCs through the bridge", async () => {
    const seenMethods: string[] = [];
    let openedConnectionId = "";
    const bridge = makeStubBridge(async (_path, payload) => {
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
      expect(connectionId).toBe(openedConnectionId);
      if (method === "call") {
        return {
          ok: true,
          responseJson: JSON.stringify({
            ok: true,
            result: {
              registeredKinds: ["note"],
              schemaVersion: 25,
              tableCount: 74,
              version: "0.1.0",
            },
          }),
        };
      }
      return { ok: true };
    });

    const client = await createElectrobunNativeEngineClient(bridge, {
      dbName: "stub-db",
      key: "stub-key",
      persistence: "memory",
      scopeKey: "scope-ok",
    });
    const res = await client.dispatch({ method: "version" });
    expect(res.kind).toBe("version");
    await client.close();
    expect(seenMethods).toEqual(["open", "call", "close"]);
  });
});
