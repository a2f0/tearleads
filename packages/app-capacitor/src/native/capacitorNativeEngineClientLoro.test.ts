import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  createCapacitorNativeEngineClient,
  deleteCapacitorNativeEngineDatabase,
} from "./capacitorNativeEngineClient";
import type { TearleadsEnginePlugin } from "./tearleadsEnginePlugin";

test("createCapacitorNativeEngineClient wires Loro CountVisibleDeaths on syncStart and clears marker on close and delete", async () => {
  const entries = new Map<string, string>();
  const origStorage = Reflect.get(globalThis, "localStorage");
  const origDoc = Reflect.get(globalThis, "document");
  const origAdd = globalThis.addEventListener;
  const origRemove = globalThis.removeEventListener;
  Reflect.set(globalThis, "localStorage", {
    getItem: (k: string) => entries.get(k) ?? null,
    key: (i: number) => Array.from(entries.keys())[i] ?? null,
    get length() {
      return entries.size;
    },
    removeItem: (k: string) => entries.delete(k),
    setItem: (k: string, v: string) => entries.set(k, v),
  });
  Reflect.set(globalThis, "document", {
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    visibilityState: "visible",
  });
  globalThis.addEventListener = (() =>
    undefined) as typeof globalThis.addEventListener;
  globalThis.removeEventListener = (() =>
    undefined) as typeof globalThis.removeEventListener;

  const syncInitBodies: Uint8Array[] = [];
  const activeStatusResp = new Uint8Array([
    0x0a, 0x09, 0x0a, 0x07, 0x08, 0x01, 0x20, 0x01, 0xa8, 0x01, 0x01,
  ]);
  const plugin: Pick<TearleadsEnginePlugin, "addListener" | "engineRpc"> = {
    addListener: async () => ({ remove: async () => undefined }),
    async engineRpc({ method, paramsJson }) {
      if (method === "enableNativeSync") {
        return { responseJson: JSON.stringify({ epoch: 1, ok: true }) };
      }
      if (method === "callProto") {
        const reqB64 = Reflect.get(
          JSON.parse(paramsJson ?? "{}") as object,
          "requestBase64",
        );
        const reqBytes =
          typeof reqB64 === "string" ? base64ToBytes(reqB64) : new Uint8Array();
        const rpcText = new TextDecoder().decode(reqBytes);
        if (rpcText.includes("/SyncInit")) syncInitBodies.push(reqBytes);
        const resp =
          rpcText.includes("/SyncInit") || rpcText.includes("/SyncStep")
            ? activeStatusResp
            : new Uint8Array([0x0a, 0x00]);
        return {
          responseJson: JSON.stringify({
            ok: true,
            responseBase64: bytesToBase64(resp),
          }),
        };
      }
      return { responseJson: JSON.stringify({ ok: true }) };
    },
  };

  try {
    const client = await createCapacitorNativeEngineClient(plugin, {
      dbName: "cap-loro-vault",
      key: "secret-key",
      persistence: "opfs-sahpool",
      scopeKey: "cap-loro-scope",
    });
    const visibleKeys = () =>
      Array.from(entries.keys()).filter((k) =>
        k.startsWith("tearleads-loro-visible:"),
      );
    expect(visibleKeys()).toEqual([]);

    await client.dispatch({
      config: {
        apiOrigin: "https://api.example",
        deviceId: "dev-cap",
        userId: "u-cap",
      },
      method: "syncStart",
    });
    expect(syncInitBodies).toHaveLength(1);
    const keysAfterSync = visibleKeys();
    expect(keysAfterSync).toHaveLength(1);
    const lifetimeId = (keysAfterSync[0] as string).split(":")[2] as string;
    const initBytes = syncInitBodies[0] as Uint8Array;
    expect(new TextDecoder().decode(initBytes)).toContain(lifetimeId);
    // SyncLoroLifetimeConfig field 1 (policy = COUNT_VISIBLE_DEATHS = 3 -> 0x08, 0x03).
    const rawInit = Array.from(initBytes);
    expect(rawInit.some((b, i) => b === 0x08 && rawInit[i + 1] === 0x03)).toBe(
      true,
    );

    await client.close();
    expect(visibleKeys()).toEqual([]);

    entries.set(keysAfterSync[0] as string, "1");
    await deleteCapacitorNativeEngineDatabase(plugin, {
      dbName: "cap-loro-vault",
      persistence: "opfs-sahpool",
      scopeKey: "cap-loro-scope",
    });
    expect(visibleKeys()).toEqual([]);
  } finally {
    Reflect.set(globalThis, "localStorage", origStorage);
    Reflect.set(globalThis, "document", origDoc);
    globalThis.addEventListener = origAdd;
    globalThis.removeEventListener = origRemove;
  }
});
