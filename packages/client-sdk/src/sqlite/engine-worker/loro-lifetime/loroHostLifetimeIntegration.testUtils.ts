import {
  decodeRpcMethod,
  pbBytes,
  pbStr,
  pbVarintField,
  rpcOk,
} from "../../../engine/engineProtoWire.testUtils";
import type {
  CoLocatedRustBroadcastChannel,
  CoLocatedRustCrossTabMessage,
} from "../coLocatedRustCrossTabMessages";
import type { CoLocatedRustDedicatedWorker } from "../coLocatedRustEngineCoordinator";
import {
  createCoLocatedRustEngineWorkerHost,
  createInMemoryEngineBlobStore,
} from "../coLocatedRustEngineWorker";
import type {
  CoLocatedRustWorkerMessage,
  CoLocatedRustWorkerRequest,
} from "../coLocatedRustWorkerProtocol";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedLockManager,
} from "../protocol";
import {
  buildScriptedTrappingEngineWasm,
  createFakeDb,
  postedCopy,
} from "../tests/coLocatedRustEngine.testUtils";
import type {
  LoroHostMarkerStorage,
  LoroHostVisibilityPage,
} from "./loroHostLifetime";

export {
  buildScriptedTrappingEngineWasm as buildScriptedTrappingWasm,
  decodeRpcMethod,
};

export function createMemoryStorage(): LoroHostMarkerStorage & {
  readonly entries: Map<string, string>;
} {
  const entries = new Map<string, string>();
  return {
    entries,
    getItem: (k) => entries.get(k) ?? null,
    key: (i) => Array.from(entries.keys())[i] ?? null,
    get length() {
      return entries.size;
    },
    removeItem: (k) => {
      entries.delete(k);
    },
    setItem: (k, v) => {
      entries.set(k, v);
    },
  };
}

export function createFakePage() {
  const pageListeners = new Map<"pagehide" | "pageshow", Set<() => void>>();
  const docListeners = new Set<() => void>();
  let visibilityState = "visible";
  const page: LoroHostVisibilityPage = {
    addEventListener(type, fn) {
      const s = pageListeners.get(type) ?? new Set<() => void>();
      s.add(fn);
      pageListeners.set(type, s);
    },
    document: {
      addEventListener(_type, fn) {
        docListeners.add(fn);
      },
      removeEventListener(_type, fn) {
        docListeners.delete(fn);
      },
      get visibilityState() {
        return visibilityState;
      },
    },
    removeEventListener(type, fn) {
      pageListeners.get(type)?.delete(fn);
    },
  };
  return {
    emitPageHide() {
      for (const fn of [...(pageListeners.get("pagehide") ?? [])]) fn();
    },
    page,
    setVisibility(next: "visible" | "hidden") {
      visibilityState = next;
      for (const fn of [...docListeners]) fn();
    },
  };
}

function readVarint(bytes: Uint8Array, pos: number): [number, number] {
  let v = 0;
  let shift = 0;
  let i = pos;
  while (i < bytes.length) {
    const b = bytes[i] ?? 0;
    i += 1;
    v |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
  }
  return [v, i];
}

export function decodeSyncInitLoroLifetime(rpcReqBytes: Uint8Array): {
  readonly policy?: number | undefined;
  readonly lifetimeId?: string | undefined;
  readonly confirmedVisibleLifetimes: string[];
} {
  let i = 0;
  let payload: Uint8Array = new Uint8Array(0);
  while (i < rpcReqBytes.length) {
    const [tag, p] = readVarint(rpcReqBytes, i);
    if ((tag & 7) !== 2) break;
    const [len, start] = readVarint(rpcReqBytes, p);
    if (tag >>> 3 === 2) payload = rpcReqBytes.subarray(start, start + len);
    i = start + len;
  }
  let policy: number | undefined;
  let lifetimeId: string | undefined;
  const confirmedVisibleLifetimes: string[] = [];
  let j = 0;
  while (j < payload.length) {
    const [tag, p] = readVarint(payload, j);
    if ((tag & 7) !== 2) break;
    const [len, start] = readVarint(payload, p);
    if (tag >>> 3 === 6) {
      const sub = payload.subarray(start, start + len);
      let s = 0;
      while (s < sub.length) {
        const [st, sp] = readVarint(sub, s);
        const sf = st >>> 3;
        const sw = st & 7;
        if (sw === 0) {
          const [val, next] = readVarint(sub, sp);
          if (sf === 1) policy = val;
          s = next;
        } else if (sw === 2) {
          const [sl, ss] = readVarint(sub, sp);
          const text = new TextDecoder().decode(sub.subarray(ss, ss + sl));
          if (sf === 2) lifetimeId = text;
          if (sf === 3) confirmedVisibleLifetimes.push(text);
          s = ss + sl;
        } else break;
      }
    }
    j = start + len;
  }
  return { confirmedVisibleLifetimes, lifetimeId, policy };
}

export function createImmediateLockManager(): CoLocatedLockManager {
  let held: Promise<void> = Promise.resolve();
  return {
    request(name, callback) {
      const next = held.then(() => callback({ name }));
      held = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
}

export function createStubChannel(): CoLocatedRustBroadcastChannel {
  return {
    addEventListener: () => undefined,
    close: () => undefined,
    postMessage: (_msg: CoLocatedRustCrossTabMessage) => undefined,
    removeEventListener: () => undefined,
  };
}

function createNoopSqliteBackend(): CoLocatedDatabaseBackend {
  const db = createFakeDb();
  return {
    close: async () => undefined,
    delete: async () => undefined,
    open: async () => db,
  };
}

export function createRealWorkerOverHost(
  wasmModule: WebAssembly.Module,
): CoLocatedRustDedicatedWorker {
  let terminated = false;
  const workerListeners = new Set<(event: MessageEvent<unknown>) => void>();
  const messageListeners = new Set<(event: MessageEvent<unknown>) => void>();
  const errorListeners = new Set<(event: Event) => void>();
  const host = createCoLocatedRustEngineWorkerHost({
    backend: createNoopSqliteBackend(),
    blobs: createInMemoryEngineBlobStore(),
    runtimePeerSeed: "loro-trap-seed",
    wasmModule,
  });
  const detach = host.attach({
    addEventListener: (_t, fn) => {
      workerListeners.add(fn);
    },
    postMessage: (
      msg: CoLocatedRustWorkerMessage,
      transfer?: Transferable[],
    ) => {
      if (terminated) return;
      const data = postedCopy(msg, transfer);
      queueMicrotask(() => {
        if (terminated) return;
        const ev = new MessageEvent("message", { data });
        for (const fn of [...messageListeners]) fn(ev);
      });
    },
    removeEventListener: (_t, fn) => {
      workerListeners.delete(fn);
    },
  });
  function addWorkerListener(
    ...args:
      | [type: "message", listener: (event: MessageEvent<unknown>) => void]
      | [type: "error", listener: (event: Event) => void]
  ): void {
    if (args[0] === "message") {
      messageListeners.add(args[1]);
    } else {
      errorListeners.add(args[1]);
    }
  }
  function removeWorkerListener(
    ...args:
      | [type: "message", listener: (event: MessageEvent<unknown>) => void]
      | [type: "error", listener: (event: Event) => void]
  ): void {
    if (args[0] === "message") {
      messageListeners.delete(args[1]);
    } else {
      errorListeners.delete(args[1]);
    }
  }
  return {
    addEventListener: addWorkerListener,
    postMessage(msg: CoLocatedRustWorkerRequest, transfer?: Transferable[]) {
      if (terminated) return;
      const data = postedCopy(msg, transfer);
      queueMicrotask(() => {
        if (terminated) return;
        const ev = new MessageEvent("message", { data });
        for (const fn of [...workerListeners]) fn(ev);
      });
    },
    removeEventListener: removeWorkerListener,
    terminate() {
      terminated = true;
      detach();
      host.dispose();
    },
  };
}

export const INSTALL_BLOB_KEY_OK = rpcOk(pbVarintField(1, 1));
export const VERSION_OK = rpcOk([
  ...pbStr(1, "0.1.0"),
  ...pbVarintField(2, 25),
  ...pbVarintField(3, 93),
  ...pbStr(4, "note"),
]);
export const ACTIVE_STATUS_FIELDS = [
  ...pbVarintField(1, 1),
  ...pbVarintField(4, 1),
  ...pbVarintField(21, 1),
];
export const ACTIVE_SYNC_STATUS_OK = rpcOk(pbBytes(1, ACTIVE_STATUS_FIELDS));
const TIMER_EFFECT = pbBytes(5, [
  ...pbVarintField(1, 7),
  ...pbVarintField(2, 1),
]);
export const SYNC_STEP_WITH_TIMER_OK = rpcOk(
  pbBytes(1, [...ACTIVE_STATUS_FIELDS, ...pbBytes(19, TIMER_EFFECT)]),
);
