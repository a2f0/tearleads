import { describe, expect, test } from "bun:test";
import type { EngineWasmSyncLoroLifetimeConfig } from "@tearleads/core/engine-wasm";
import {
  decodeRpcMethod,
  pbBytes,
  pbVarintField,
  rpcOk,
} from "../../../engine/engineProtoWire.testUtils";
import { createRemoteEngineTransport } from "../../../engine/remoteEngineTransport";
import type {
  CoLocatedRustBroadcastChannel,
  CoLocatedRustCrossTabMessage,
} from "../coLocatedRustCrossTabMessages";
import { createCoLocatedRustEngineCoordinator } from "../coLocatedRustEngineCoordinator";
import type { CoLocatedRustDedicatedWorker } from "../coLocatedRustWorkerClient";
import { validateLifecycleOrSyncPayload } from "../coLocatedRustWorkerValidators";
import type { CoLocatedLockManager } from "../protocol";
import {
  createPageLoroVisibility,
  type LoroHostMarkerStorage,
  loroMarkerScopeTag,
} from "./loroHostLifetime";

function createMemoryStorage(): LoroHostMarkerStorage & {
  readonly entries: Map<string, string>;
} {
  const entries = new Map<string, string>();
  return {
    entries,
    get length() {
      return entries.size;
    },
    getItem: (key) => entries.get(key) ?? null,
    key: (index) => Array.from(entries.keys())[index] ?? null,
    removeItem: (key) => {
      entries.delete(key);
    },
    setItem: (key, value) => {
      entries.set(key, value);
    },
  };
}

function createFakePage() {
  const visibilityState = "visible";
  const pageListeners = new Map<string, Set<() => void>>();
  const docListeners = new Map<string, Set<() => void>>();
  const emit = (map: Map<string, Set<() => void>>, type: string) => {
    for (const fn of [...(map.get(type) ?? [])]) fn();
  };
  return {
    emitPageHide: () => emit(pageListeners, "pagehide"),
    page: {
      addEventListener(type: "pagehide" | "pageshow", fn: () => void) {
        const set = pageListeners.get(type) ?? new Set<() => void>();
        set.add(fn);
        pageListeners.set(type, set);
      },
      document: {
        addEventListener(type: "visibilitychange", fn: () => void) {
          const set = docListeners.get(type) ?? new Set<() => void>();
          set.add(fn);
          docListeners.set(type, set);
        },
        removeEventListener(type: "visibilitychange", fn: () => void) {
          docListeners.get(type)?.delete(fn);
        },
        get visibilityState() {
          return visibilityState;
        },
      },
      removeEventListener(type: "pagehide" | "pageshow", fn: () => void) {
        pageListeners.get(type)?.delete(fn);
      },
    },
  };
}

function readVarint(bytes: Uint8Array, start: number): [number, number] {
  let value = 0;
  let shift = 0;
  let pos = start;
  while (pos < bytes.length) {
    const b = bytes[pos++] ?? 0;
    value |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return [value, pos];
}

/** Extracts `SyncInitRequest.loro_lifetime` (field 5) from an encoded `RpcRequest`. */
function decodeSyncInitLoroLifetime(rpcBytes: Uint8Array): {
  readonly policy: number | undefined;
  readonly lifetimeId: string | undefined;
  readonly endedHiddenLifetimes: ReadonlyArray<string>;
} {
  let pos = 0;
  let payload: Uint8Array | null = null;
  while (pos < rpcBytes.length) {
    const [tag, afterTag] = readVarint(rpcBytes, pos);
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 2) {
      const [len, start] = readVarint(rpcBytes, afterTag);
      if (field === 2) payload = rpcBytes.subarray(start, start + len);
      pos = start + len;
    } else {
      [, pos] = readVarint(rpcBytes, afterTag);
    }
  }
  let sub: Uint8Array | null = null;
  if (payload) {
    let p = 0;
    while (p < payload.length) {
      const [tag, afterTag] = readVarint(payload, p);
      const field = tag >>> 3;
      const wire = tag & 7;
      if (wire === 2) {
        const [len, start] = readVarint(payload, afterTag);
        if (field === 5) sub = payload.subarray(start, start + len);
        p = start + len;
      } else {
        [, p] = readVarint(payload, afterTag);
      }
    }
  }
  let policy: number | undefined;
  let lifetimeId: string | undefined;
  const endedHiddenLifetimes: string[] = [];
  if (sub) {
    const dec = new TextDecoder();
    let s = 0;
    while (s < sub.length) {
      const [tag, afterTag] = readVarint(sub, s);
      const field = tag >>> 3;
      const wire = tag & 7;
      if (wire === 0) {
        const [val, next] = readVarint(sub, afterTag);
        if (field === 1) policy = val;
        s = next;
      } else if (wire === 2) {
        const [len, start] = readVarint(sub, afterTag);
        const text = dec.decode(sub.subarray(start, start + len));
        if (field === 2) lifetimeId = text;
        if (field === 3) endedHiddenLifetimes.push(text);
        s = start + len;
      } else {
        break;
      }
    }
  }
  return { endedHiddenLifetimes, lifetimeId, policy };
}

function createImmediateLockManager(): CoLocatedLockManager {
  let held: Promise<void> = Promise.resolve();
  return {
    request(_name, callback) {
      const next = held.then(() => callback({ name: _name }));
      held = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}

function createStubChannel(): CoLocatedRustBroadcastChannel {
  return {
    addEventListener: () => undefined,
    close: () => undefined,
    postMessage: (_msg: CoLocatedRustCrossTabMessage) => undefined,
    removeEventListener: () => undefined,
  };
}

const IDLE_SYNC_STATUS = {
  authenticated: true,
  effects: [],
  lifecycle: "active" as const,
  nextWakeupMs: null,
  online: true,
  pendingAttachmentSyncCount: 0,
  pendingDocumentSyncCount: 0,
  pendingMetadataSyncCount: 0,
  realtimeState: "disconnected" as const,
  runningSteps: 0,
};

function createFakeSyncWorker(
  capturedSyncStarts: Array<EngineWasmSyncLoroLifetimeConfig | undefined>,
): {
  readonly crash: () => void;
  readonly worker: CoLocatedRustDedicatedWorker;
} {
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const emit = (type: string, ev: unknown) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
  };
  let startedSent = false;
  const worker: CoLocatedRustDedicatedWorker = {
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set<(ev: unknown) => void>();
      set.add(fn as (ev: unknown) => void);
      listeners.set(type, set);
      if (type === "message" && !startedSent) {
        startedSent = true;
        queueMicrotask(() =>
          emit("message", { data: { event: "workerStarted" } }),
        );
      }
    },
    postMessage(data) {
      const req = data as {
        readonly id: number;
        readonly method: string;
        readonly config?: {
          readonly loroLifetime?: EngineWasmSyncLoroLifetimeConfig;
        };
      };
      if (req.method === "open") {
        queueMicrotask(() =>
          emit("message", {
            data: {
              id: req.id,
              ok: true,
              payload: { kind: "opened", version: { schemaVersion: 39 } },
            },
          }),
        );
      } else if (req.method === "syncStart") {
        capturedSyncStarts.push(req.config?.loroLifetime);
        queueMicrotask(() =>
          emit("message", {
            data: {
              id: req.id,
              ok: true,
              payload: { kind: "syncStatus", status: IDLE_SYNC_STATUS },
            },
          }),
        );
      } else if (req.method === "rawProto") {
        queueMicrotask(() =>
          emit("message", {
            data: {
              id: req.id,
              ok: true,
              payload: { bytes: rpcOk([]), kind: "rawProto" },
            },
          }),
        );
      } else if (req.method === "close") {
        queueMicrotask(() =>
          emit("message", {
            data: { id: req.id, ok: true, payload: { kind: "closed" } },
          }),
        );
      }
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn as (ev: unknown) => void);
    },
    terminate: () => undefined,
  };
  return {
    crash: () => emit("error", { message: "simulated wasm trap" }),
    worker,
  };
}

describe("validateLifecycleOrSyncPayload syncStart.config.loroLifetime", () => {
  const baseConfig = {
    apiOrigin: "https://api.example",
    deviceId: "dev-1",
    userId: "user-1",
  };

  test("accepts valid loroLifetime payloads and rejects countVisibleDeaths without lifetimeId", () => {
    expect(
      validateLifecycleOrSyncPayload(
        {
          config: {
            ...baseConfig,
            loroLifetime: {
              endedFailedLifetimes: ["life-f"],
              endedHiddenLifetimes: ["life-h"],
              lifetimeId: "life-now",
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
          config: {
            ...baseConfig,
            loroLifetime: { policy: "countVisibleDeaths" },
          },
        },
        "syncStart",
      ),
    ).toBe(false);
    expect(
      validateLifecycleOrSyncPayload(
        {
          config: {
            ...baseConfig,
            loroLifetime: {
              endedHiddenLifetimes: [""],
              policy: "isolateOnly",
            },
          },
        },
        "syncStart",
      ),
    ).toBe(false);
  });
});

describe("host Loro clean-exit wiring across browser coordinator and remote transport", () => {
  test("browser coordinator enriches syncStart, marks clean exit on close, and preserves visible crash", async () => {
    const storage = createMemoryStorage();
    const fakePage = createFakePage();
    const locks = createImmediateLockManager();
    const captured: Array<EngineWasmSyncLoroLifetimeConfig | undefined> = [];
    const workerHolder: {
      current: ReturnType<typeof createFakeSyncWorker> | null;
    } = { current: null };
    const makeCoordinator = () =>
      createCoLocatedRustEngineCoordinator({
        createBroadcastChannel: createStubChannel,
        createWorker: () => {
          workerHolder.current = createFakeSyncWorker(captured);
          return workerHolder.current.worker;
        },
        locks,
        loroLifetime: {
          storage,
          visibility: createPageLoroVisibility(fakePage.page),
        },
        openOptions: {
          cipher: "chacha20",
          dbName: "vault-browser",
          key: "a".repeat(64),
          persistence: "opfs-sahpool",
          runtimePeerSeed: "seed-1",
          scopeKey: "scope-browser",
        },
        retryBaseDelayMs: 5,
      });

    const c1 = makeCoordinator();
    await c1.execute({
      config: {
        apiOrigin: "https://api.example",
        deviceId: "dev-1",
        userId: "u-1",
      },
      method: "syncStart",
    });
    const life1 = captured[0]?.lifetimeId;
    expect(captured[0]?.policy).toBe("countVisibleDeaths");
    expect(typeof life1).toBe("string");
    await c1.close();
    const scope = loroMarkerScopeTag("vault-browser");
    expect(storage.getItem(`tearleads-loro-hidden:${scope}:${life1}`)).toBe(
      "1",
    );

    const c2 = makeCoordinator();
    await c2.execute({
      config: {
        apiOrigin: "https://api.example",
        deviceId: "dev-1",
        userId: "u-1",
      },
      method: "syncStart",
    });
    const life2 = captured[1]?.lifetimeId;
    expect(captured[1]?.endedHiddenLifetimes).toEqual([life1 as string]);
    expect(
      storage.getItem(`tearleads-loro-hidden:${scope}:${life1}`),
    ).toBeNull();

    workerHolder.current?.crash();
    fakePage.emitPageHide();
    expect(
      storage.getItem(`tearleads-loro-hidden:${scope}:${life2}`),
    ).toBeNull();
    await c2.close();
  });

  test("remote native transport encodes SyncLoroLifetimeConfig into SyncInit and honors crash detach", async () => {
    const storage = createMemoryStorage();
    const scope = loroMarkerScopeTag("vault-native");
    storage.setItem(`tearleads-loro-hidden:${scope}:prior-clean`, "1");
    const fakePage = createFakePage();
    const detachHolder: { fn: (() => void) | null } = { fn: null };
    const decodedInits: Array<ReturnType<typeof decodeSyncInitLoroLifetime>> =
      [];

    const activeStatusBytes = pbBytes(1, [
      ...pbVarintField(1, 1),
      ...pbVarintField(4, 1),
      ...pbVarintField(21, 1),
    ]);
    const transport = createRemoteEngineTransport(
      {
        async callRawProto(requestBytes) {
          const method = decodeRpcMethod(requestBytes);
          if (method.endsWith("/SyncInit")) {
            decodedInits.push(decodeSyncInitLoroLifetime(requestBytes));
            return rpcOk(activeStatusBytes);
          }
          if (method.endsWith("/SyncStep")) {
            return rpcOk(activeStatusBytes);
          }
          return rpcOk([]);
        },
      },
      {
        loroLifetime: {
          dbName: "vault-native",
          persistence: "persistent",
          registerCrashDetach: (fn) => {
            detachHolder.fn = fn;
          },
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
    // Proto enum LORO_WINDOW_POLICY_COUNT_VISIBLE_DEATHS === 3
    expect(decodedInits[0]?.policy).toBe(3);
    expect(decodedInits[0]?.endedHiddenLifetimes).toEqual(["prior-clean"]);
    const nativeLifeId = decodedInits[0]?.lifetimeId;
    expect(typeof nativeLifeId).toBe("string");
    expect(
      storage.getItem(`tearleads-loro-hidden:${scope}:prior-clean`),
    ).toBeNull();

    // Crash detach prevents reload pagehide or close() from hiding the visible crash.
    detachHolder.fn?.();
    fakePage.emitPageHide();
    await transport.close?.();
    expect(
      storage.getItem(`tearleads-loro-hidden:${scope}:${nativeLifeId}`),
    ).toBeNull();
  });
});
