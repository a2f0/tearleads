import { describe, expect, test } from "bun:test";
import {
  pbBytes,
  pbStr,
  rpcOk,
} from "../../../engine/engineProtoWire.testUtils";
import { createRemoteEngineTransport } from "../../../engine/remoteEngineTransport";
import { createCoLocatedRustEngineCoordinator } from "../coLocatedRustEngineCoordinator";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "../coLocatedRustEngineWorker";
import { isEngineLostError } from "../engineLostError";
import { validateLifecycleOrSyncPayload } from "../protocol/coLocatedRustWorkerValidators";
import {
  createPageLoroVisibility,
  loroMarkerScopeTag,
} from "./loroHostLifetime";
import {
  ACTIVE_STATUS_FIELDS,
  ACTIVE_SYNC_STATUS_OK,
  buildScriptedTrappingWasm,
  createFakePage,
  createImmediateLockManager,
  createMemoryStorage,
  createRealWorkerOverHost,
  createStubChannel,
  decodeRpcMethod,
  decodeSyncInitLoroLifetime,
  INSTALL_BLOB_KEY_OK,
  SYNC_STEP_WITH_TIMER_OK,
  VERSION_OK,
} from "./loroHostLifetimeIntegration.testUtils";

describe("validateLifecycleOrSyncPayload syncStart.config.loroLifetime", () => {
  test("accepts valid positive-visibility payloads and rejects countVisibleDeaths without lifetimeId", () => {
    const base = {
      config: {
        apiOrigin: "https://api.example",
        deviceId: "dev-1",
        userId: "u-1",
      },
      method: "syncStart",
    };
    expect(
      validateLifecycleOrSyncPayload(
        {
          ...base,
          config: {
            ...base.config,
            loroLifetime: {
              confirmedVisibleLifetimes: ["life-0"],
              lifetimeId: "life-1",
              policy: "countVisibleDeaths",
            },
          },
        },
        "syncStart",
      ),
    ).toBe(true);
    expect(
      validateLifecycleOrSyncPayload(
        {
          ...base,
          config: {
            ...base.config,
            loroLifetime: { policy: "countVisibleDeaths" },
          },
        },
        "syncStart",
      ),
    ).toBe(false);
    expect(
      validateLifecycleOrSyncPayload(
        {
          ...base,
          config: {
            ...base.config,
            loroLifetime: {
              confirmedVisibleLifetimes: [""],
              lifetimeId: "life-1",
              policy: "countVisibleDeaths",
            },
          },
        },
        "syncStart",
      ),
    ).toBe(false);
  });
});

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 2000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Condition did not become true within ${timeoutMs}ms.`);
    }
    await Bun.sleep(5);
  }
}

describe("real EngineWasmTrappedError through createCoLocatedRustEngineWorkerHost", () => {
  test("preserves positive visibility marker after both command traps and sync callback traps, and clears on clean close/delete", async () => {
    const storage = createMemoryStorage();
    const fakePage = createFakePage();
    const locks = createImmediateLockManager();
    const scope = loroMarkerScopeTag("vault-real-trap");
    const visiblePrefix = `tearleads-loro-visible:${scope}:`;
    const listVisibleIds = () =>
      Array.from(storage.entries.keys())
        .filter((k) => k.startsWith(visiblePrefix))
        .map((k) => k.slice(visiblePrefix.length));

    const makeCoordinator = (wasmModule: WebAssembly.Module) =>
      createCoLocatedRustEngineCoordinator({
        createBroadcastChannel: createStubChannel,
        createWorker: () => createRealWorkerOverHost(wasmModule),
        locks,
        loroLifetime: {
          storage,
          visibility: createPageLoroVisibility(fakePage.page),
        },
        openOptions: {
          cipher: "chacha20",
          dbName: "vault-real-trap",
          key: "a".repeat(64),
          persistence: "opfs-sahpool",
          runtimePeerSeed: "seed-real-trap",
          scopeKey: "scope-real-trap",
        },
        retryBaseDelayMs: 60_000,
      });

    // 1. Command trap: InstallBlobKey, GetVersion, MigrateSchema, SyncInit, SyncStep -> trap on syncNow!
    const cmdTrapWasm = buildScriptedTrappingWasm([
      INSTALL_BLOB_KEY_OK,
      VERSION_OK,
      rpcOk([]),
      ACTIVE_SYNC_STATUS_OK,
      ACTIVE_SYNC_STATUS_OK,
    ]);
    const c1 = makeCoordinator(cmdTrapWasm);
    await c1.execute({
      config: {
        apiOrigin: "https://api.example",
        deviceId: "dev-1",
        userId: "u-1",
      },
      method: "syncStart",
    });
    const afterStart1 = listVisibleIds();
    expect(afterStart1).toHaveLength(1);
    const life1 = afterStart1[0] as string;

    // Queue the trapping command AND a trailing command behind it:
    // - the trapping command itself must reject with the real WASM trap message
    //   (NOT EngineLostError, so engine-loss retry loops never spin forever);
    // - the trailing queued command must reject with EngineLostError;
    // - coordinator failure and markCrashed() must already be applied by the
    //   time the trapping promise settles (zero race with immediate pagehide!).
    const trapPromise = c1.execute({ method: "syncNow" });
    const trailingPromise = c1.execute({ method: "syncStatus" });

    let trapError: unknown;
    try {
      await trapPromise;
    } catch (error) {
      trapError = error;
    }
    expect(trapError).toBeInstanceOf(Error);
    expect(isEngineLostError(trapError)).toBe(false);
    expect((trapError as Error).message).toMatch(/WASM trapped|unreachable/i);
    expect(c1.getState().status).toBe("failed");

    let trailingError: unknown;
    try {
      await trailingPromise;
    } catch (error) {
      trailingError = error;
    }
    expect(isEngineLostError(trailingError)).toBe(true);

    fakePage.emitPageHide();
    await c1.close();
    // Positive visibility marker MUST survive reload pagehide + close after a real command trap!
    expect(listVisibleIds()).toContain(life1);

    // 2. Sync callback trap: SyncStep schedules a 1ms timer; SyncOnTimer traps inside runSerializedSyncCallback!
    const syncTrapWasm = buildScriptedTrappingWasm([
      INSTALL_BLOB_KEY_OK,
      VERSION_OK,
      rpcOk([]),
      ACTIVE_SYNC_STATUS_OK,
      SYNC_STEP_WITH_TIMER_OK,
    ]);
    const c2 = makeCoordinator(syncTrapWasm);
    await c2.execute({
      config: {
        apiOrigin: "https://api.example",
        deviceId: "dev-1",
        userId: "u-1",
      },
      method: "syncStart",
    });
    const life2 = listVisibleIds().find((id) => id !== life1) as string;
    expect(typeof life2).toBe("string");

    await waitUntil(() => c2.getState().status === "failed");
    fakePage.emitPageHide();
    await c2.close();
    // Positive visibility marker MUST survive reload pagehide + close after a real sync callback trap!
    expect(listVisibleIds()).toContain(life2);

    // 3. Clean close removes own marker, and deleteDatabase clears all remaining scope markers.
    const cleanWasm = buildScriptedTrappingWasm([
      INSTALL_BLOB_KEY_OK,
      VERSION_OK,
      rpcOk([]),
      ACTIVE_SYNC_STATUS_OK,
      ACTIVE_SYNC_STATUS_OK,
      rpcOk([]),
    ]);
    const c3 = makeCoordinator(cleanWasm);
    await c3.execute({
      config: {
        apiOrigin: "https://api.example",
        deviceId: "dev-1",
        userId: "u-1",
      },
      method: "syncStart",
    });
    const life3 = listVisibleIds().find(
      (id) => id !== life1 && id !== life2,
    ) as string;
    expect(typeof life3).toBe("string");
    await c3.close();
    expect(listVisibleIds()).not.toContain(life3);

    const c4 = makeCoordinator(
      buildScriptedTrappingWasm([INSTALL_BLOB_KEY_OK, VERSION_OK, rpcOk([])]),
    );
    await c4.deleteDatabase();
    expect(listVisibleIds()).toEqual([]);

    // 4. Sync-reuse trap: a second syncStart with the same config runs
    // tryReuseActiveAsyncSync -> syncStatus traps; EngineWasmTrappedError must
    // propagate so the leader fails and preserves the positive visibility marker.
    const reuseTrapWasm = buildScriptedTrappingWasm([
      INSTALL_BLOB_KEY_OK,
      VERSION_OK,
      rpcOk([]),
      ACTIVE_SYNC_STATUS_OK,
      ACTIVE_SYNC_STATUS_OK,
    ]);
    const cReuse = makeCoordinator(reuseTrapWasm);
    const reuseCfg = {
      apiOrigin: "https://api.example",
      deviceId: "dev-1",
      userId: "u-1",
    };
    await cReuse.execute({ config: reuseCfg, method: "syncStart" });
    const lifeReuse = listVisibleIds()[0] as string;
    expect(typeof lifeReuse).toBe("string");
    let reuseErr: unknown;
    try {
      await cReuse.execute({ config: reuseCfg, method: "syncStart" });
    } catch (error) {
      reuseErr = error;
    }
    expect(reuseErr).toBeInstanceOf(Error);
    expect(isEngineLostError(reuseErr)).toBe(false);
    expect((reuseErr as Error).message).toMatch(/WASM trapped|unreachable/i);
    expect(cReuse.getState().status).toBe("failed");
    fakePage.emitPageHide();
    await cReuse.close();
    expect(listVisibleIds()).toContain(lifeReuse);

    // 5. Throwaway withoutDatabase trap (e.g. CheckIdentity) must NOT set
    // `trapped: true` (so it never kills a healthy open DB worker).
    const emptyWasmHost = createCoLocatedRustEngineWorkerHost({
      backend: {
        close: async () => undefined,
        delete: async () => undefined,
        open: async () => ({
          close: () => undefined,
          exec: () => [],
          filename: ":memory:",
          isOpen: () => true,
        }),
      },
      blobs: createInMemoryEngineBlobStore(),
      runtimePeerSeed: "seed-without-db",
      wasmModule: buildScriptedTrappingWasm([]),
    });
    const checkIdFrame = new Uint8Array([
      ...pbStr(1, "tearleads.engine.v1.EngineIdentityService/CheckIdentity"),
      ...pbBytes(2, []),
    ]);
    const throwawayRes = await emptyWasmHost.dispatch({
      bytes: checkIdFrame,
      id: 2,
      method: "rawProto",
    });
    expect(throwawayRes.ok).toBe(false);
    if (!throwawayRes.ok) {
      expect(throwawayRes.trapped).toBeUndefined();
      expect(throwawayRes.error).toMatch(/WASM trapped|unreachable/i);
    }
    emptyWasmHost.dispose();

    // 6. A WASM trap queued ahead of deleteDatabase() must NOT abort the
    // pending delete or leave Loro visibility markers behind.
    const cDel = makeCoordinator(
      buildScriptedTrappingWasm([
        INSTALL_BLOB_KEY_OK,
        VERSION_OK,
        rpcOk([]),
        ACTIVE_SYNC_STATUS_OK,
        ACTIVE_SYNC_STATUS_OK,
      ]),
    );
    await cDel.execute({
      config: {
        apiOrigin: "https://api.example",
        deviceId: "dev-1",
        userId: "u-1",
      },
      method: "syncStart",
    });
    expect(listVisibleIds().length).toBeGreaterThan(0);
    const trapBeforeDelete = cDel.execute({ method: "syncNow" });
    const deleteAfterTrap = cDel.deleteDatabase();
    await expect(trapBeforeDelete).rejects.toThrow(/WASM trapped|unreachable/i);
    await deleteAfterTrap;
    expect(listVisibleIds()).toEqual([]);
  });
});

describe("remote native transport Loro visibility markers and poisoned-lock crash handling", () => {
  test("encodes confirmedVisibleLifetimes, retains unclaimed crash markers, preserves marker on poisoned lock, and clears on delete", async () => {
    const storage = createMemoryStorage();
    const scope = loroMarkerScopeTag("vault-native");
    const keyOf = (id: string) => `tearleads-loro-visible:${scope}:${id}`;
    storage.setItem(keyOf("prior-claimed"), "1");
    storage.setItem(keyOf("prior-retained"), "1");
    const fakePage = createFakePage();
    const decodedInits: Array<ReturnType<typeof decodeSyncInitLoroLifetime>> =
      [];
    let failPoisoned = false;

    const initRespWithRetained = rpcOk([
      ...pbBytes(1, ACTIVE_STATUS_FIELDS),
      ...pbStr(2, "prior-retained"),
    ]);
    const transport = createRemoteEngineTransport(
      {
        async callRawProto(requestBytes) {
          if (failPoisoned) {
            throw new Error("Native engine instance lock poisoned.");
          }
          const method = decodeRpcMethod(requestBytes);
          if (method.endsWith("/SyncInit")) {
            decodedInits.push(decodeSyncInitLoroLifetime(requestBytes));
            return initRespWithRetained;
          }
          if (method.endsWith("/SyncStep")) {
            return ACTIVE_SYNC_STATUS_OK;
          }
          return rpcOk([]);
        },
      },
      {
        deleteDatabase: async () => undefined,
        loroLifetime: {
          dbName: "vault-native",
          persistence: "persistent",
          storage,
          visibility: createPageLoroVisibility(fakePage.page),
        },
      },
    );

    await transport.execute({
      config: {
        apiOrigin: "https://api.example",
        deviceId: "dev-n",
        userId: "u-n",
      },
      method: "syncStart",
    });
    expect(decodedInits).toHaveLength(1);
    expect(decodedInits[0]?.policy).toBe(3);
    expect(decodedInits[0]?.confirmedVisibleLifetimes).toEqual([
      "prior-claimed",
      "prior-retained",
    ]);
    const nativeLifeId = decodedInits[0]?.lifetimeId as string;
    expect(storage.getItem(keyOf(nativeLifeId))).toBe("1");
    expect(storage.getItem(keyOf("prior-claimed"))).toBeNull();
    expect(storage.getItem(keyOf("prior-retained"))).toBe("1");

    // Poisoned-lock error triggers markCrashed() so reload pagehide + close keep own marker!
    failPoisoned = true;
    await expect(transport.execute({ method: "version" })).rejects.toThrow(
      "lock poisoned",
    );
    fakePage.emitPageHide();
    await transport.close?.();
    expect(storage.getItem(keyOf(nativeLifeId))).toBe("1");

    // deleteDatabase clears all remaining scope markers.
    await transport.deleteDatabase?.();
    expect(storage.entries.size).toBe(0);
  });
});
