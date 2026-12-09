import type {
  CipherName,
  DatabasePersistenceMode,
} from "@tearleads/sqlite-worker/types";
import type { EngineWorkerLeaderState } from "./engineWorkerLeaderMachine";

/** One checkpoint record crossing the coarse engine-worker boundary. */
export interface CoLocatedCheckpointEntry {
  readonly key: string;
  readonly valueText: string;
  readonly version: number;
  readonly updatedAtMs: number;
}

/** Coarse ViewModel snapshot returned from the co-located engine worker. */
export interface CoLocatedCheckpointsSnapshot {
  readonly revision: number;
  readonly entries: ReadonlyArray<CoLocatedCheckpointEntry>;
  readonly totalCount: number;
}

/**
 * Result of executing one coarse domain command inside the co-located engine
 * worker. Notice that zero SQL statements cross the worker boundary; the
 * batch/statement counters exist strictly for telemetry and benchmarking.
 */
export interface CoLocatedCommandResult {
  readonly revision: number;
  readonly dirtySlices: ReadonlyArray<string>;
  readonly snapshot: CoLocatedCheckpointsSnapshot;
  readonly sqlBatchCount: number;
  readonly sqlStatementCount: number;
}

/** Configuration required to open an encrypted database in the engine worker. */
export interface CoLocatedEngineOpenOptions {
  readonly dbName: string;
  readonly cipher: CipherName;
  readonly key: string;
  readonly persistence?: DatabasePersistenceMode;
  readonly scopeKey: string;
  /** Optional device-local CRDT peer seed forwarded to `tearleads-engine-wasm`. */
  readonly runtimePeerSeed?: string;
}

/** Coarse domain commands forwarded from tabs to the leader engine worker. */
export type CoLocatedDomainCommand =
  | { readonly method: "ensureSchema" }
  | {
      readonly method: "upsertCheckpoints";
      readonly entries: ReadonlyArray<CoLocatedCheckpointEntry>;
    }
  | {
      readonly method: "querySnapshot";
      readonly keyPrefix?: string;
    }
  | {
      readonly method: "deleteCheckpoint";
      readonly key: string;
    };

/** Full worker request envelope (lifecycle + coarse domain commands). */
export type CoLocatedWorkerRequest =
  | {
      readonly id: number;
      readonly method: "open";
      readonly options: CoLocatedEngineOpenOptions;
    }
  | {
      readonly id: number;
      readonly method: "ensureSchema";
    }
  | {
      readonly id: number;
      readonly method: "upsertCheckpoints";
      readonly entries: ReadonlyArray<CoLocatedCheckpointEntry>;
    }
  | {
      readonly id: number;
      readonly method: "querySnapshot";
      readonly keyPrefix?: string;
    }
  | {
      readonly id: number;
      readonly method: "deleteCheckpoint";
      readonly key: string;
    }
  | {
      readonly id: number;
      readonly method: "close";
    }
  | {
      readonly id: number;
      readonly method: "delete";
    };

export type CoLocatedWorkerResultPayload =
  | { readonly kind: "opened"; readonly revision: number }
  | { readonly kind: "command"; readonly result: CoLocatedCommandResult }
  | { readonly kind: "closed" }
  | { readonly kind: "deleted" };

export type CoLocatedWorkerResponse =
  | {
      readonly id: number;
      readonly ok: true;
      readonly payload: CoLocatedWorkerResultPayload;
    }
  | {
      readonly id: number;
      readonly ok: false;
      readonly error: string;
    };

/** Coarse messages exchanged over `BroadcastChannel` between tabs. */
export type CoLocatedCrossTabMessage =
  | {
      readonly type: "leader-ping";
      readonly senderId: string;
    }
  | {
      readonly type: "leader-ready";
      readonly leaderId: string;
      readonly epoch: number;
      readonly latestRevision: number;
    }
  | {
      readonly type: "leader-closing";
      readonly leaderId: string;
      readonly epoch: number;
    }
  | {
      readonly type: "database-deleted";
      readonly leaderId: string;
      readonly epoch: number;
    }
  | {
      readonly type: "command";
      readonly requestId: string;
      readonly senderId: string;
      readonly command: CoLocatedDomainCommand;
    }
  | {
      readonly type: "reply";
      readonly requestId: string;
      readonly targetId: string;
      readonly ok: true;
      readonly result: CoLocatedCommandResult;
    }
  | {
      readonly type: "reply";
      readonly requestId: string;
      readonly targetId: string;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: "snapshot";
      readonly leaderId: string;
      readonly epoch: number;
      readonly result: CoLocatedCommandResult;
    };

/** Minimal Web Locks API interface required for leader election. */
export interface CoLocatedLockManager {
  request(
    name: string,
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<void>;
}

/** Minimal BroadcastChannel interface for cross-tab coarse command/snapshot fanout. */
export interface CoLocatedBroadcastChannel {
  addEventListener(type: "message", listener: (event: Event) => void): void;
  removeEventListener?(type: "message", listener: (event: Event) => void): void;
  postMessage(message: CoLocatedCrossTabMessage): void;
  close(): void;
}

/** Minimal Dedicated Worker interface owned by the single leader tab. */
export interface CoLocatedDedicatedWorker {
  addEventListener(
    type: "message" | "error",
    listener: (event: Event) => void,
  ): void;
  removeEventListener?(
    type: "message" | "error",
    listener: (event: Event) => void,
  ): void;
  postMessage(message: CoLocatedWorkerRequest): void;
  terminate(): void;
}

export interface CreateCoLocatedEngineCoordinatorOptions {
  readonly openOptions: CoLocatedEngineOpenOptions;
  readonly createWorker: () => CoLocatedDedicatedWorker;
  readonly channelName?: string;
  readonly lockName?: string;
  readonly tabId?: string;
  readonly commandTimeoutMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly locks?: CoLocatedLockManager;
  readonly createBroadcastChannel?: (name: string) => CoLocatedBroadcastChannel;
  readonly onSnapshot?: (result: CoLocatedCommandResult) => void;
  readonly onStateChange?: (state: EngineWorkerLeaderState) => void;
}

export interface CoLocatedEngineCoordinator {
  readonly tabId: string;
  start(): void;
  retry(): void;
  getState(): EngineWorkerLeaderState;
  getLatestSnapshot(): CoLocatedCommandResult | null;
  ensureSchema(): Promise<CoLocatedCommandResult>;
  upsertCheckpoints(
    entries: ReadonlyArray<CoLocatedCheckpointEntry>,
  ): Promise<CoLocatedCommandResult>;
  querySnapshot(keyPrefix?: string): Promise<CoLocatedCommandResult>;
  deleteCheckpoint(key: string): Promise<CoLocatedCommandResult>;
  execute(command: CoLocatedDomainCommand): Promise<CoLocatedCommandResult>;
  deleteDatabase(): Promise<void>;
  close(): Promise<void>;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

export function isCommandResult(
  value: unknown,
): value is CoLocatedCommandResult {
  if (!isObject(value)) {
    return false;
  }
  const snapshot = Reflect.get(value, "snapshot");
  return (
    typeof Reflect.get(value, "revision") === "number" &&
    Array.isArray(Reflect.get(value, "dirtySlices")) &&
    typeof Reflect.get(value, "sqlBatchCount") === "number" &&
    typeof Reflect.get(value, "sqlStatementCount") === "number" &&
    isObject(snapshot) &&
    typeof Reflect.get(snapshot, "revision") === "number" &&
    Array.isArray(Reflect.get(snapshot, "entries")) &&
    typeof Reflect.get(snapshot, "totalCount") === "number"
  );
}

function isCheckpointEntry(value: unknown): value is CoLocatedCheckpointEntry {
  if (!isObject(value)) {
    return false;
  }
  const version = Reflect.get(value, "version");
  const updatedAtMs = Reflect.get(value, "updatedAtMs");
  return (
    typeof Reflect.get(value, "key") === "string" &&
    typeof Reflect.get(value, "valueText") === "string" &&
    typeof version === "number" &&
    Number.isSafeInteger(version) &&
    typeof updatedAtMs === "number" &&
    Number.isSafeInteger(updatedAtMs)
  );
}

function isDomainCommand(value: unknown): value is CoLocatedDomainCommand {
  if (!isObject(value)) {
    return false;
  }
  switch (Reflect.get(value, "method")) {
    case "ensureSchema":
      return true;
    case "upsertCheckpoints": {
      const entries = Reflect.get(value, "entries");
      return Array.isArray(entries) && entries.every(isCheckpointEntry);
    }
    case "querySnapshot": {
      const keyPrefix = Reflect.get(value, "keyPrefix");
      return keyPrefix === undefined || typeof keyPrefix === "string";
    }
    case "deleteCheckpoint":
      return typeof Reflect.get(value, "key") === "string";
    default:
      return false;
  }
}

function isOpenOptions(value: unknown): value is CoLocatedEngineOpenOptions {
  if (!isObject(value)) {
    return false;
  }
  const cipher = Reflect.get(value, "cipher");
  const persistence = Reflect.get(value, "persistence");
  const validCipher =
    cipher === "sqlcipher" ||
    cipher === "chacha20" ||
    cipher === "aes128cbc" ||
    cipher === "aes256cbc" ||
    cipher === "ascon128";
  const validPersistence =
    persistence === undefined ||
    persistence === "memory" ||
    persistence === "opfs-sahpool";
  return (
    typeof Reflect.get(value, "dbName") === "string" &&
    validCipher &&
    typeof Reflect.get(value, "key") === "string" &&
    validPersistence &&
    typeof Reflect.get(value, "scopeKey") === "string"
  );
}

export function isCoLocatedWorkerRequest(
  value: unknown,
): value is CoLocatedWorkerRequest {
  if (!isObject(value) || typeof Reflect.get(value, "id") !== "number") {
    return false;
  }
  const method = Reflect.get(value, "method");
  if (method === "open") {
    return isOpenOptions(Reflect.get(value, "options"));
  }
  if (method === "close" || method === "delete") {
    return true;
  }
  return isDomainCommand(value);
}

export function isCrossTabMessage(
  value: unknown,
): value is CoLocatedCrossTabMessage {
  if (!isObject(value)) {
    return false;
  }
  switch (Reflect.get(value, "type")) {
    case "leader-ping":
      return typeof Reflect.get(value, "senderId") === "string";
    case "leader-ready":
      return (
        typeof Reflect.get(value, "leaderId") === "string" &&
        typeof Reflect.get(value, "epoch") === "number" &&
        typeof Reflect.get(value, "latestRevision") === "number"
      );
    case "leader-closing":
    case "database-deleted":
      return (
        typeof Reflect.get(value, "leaderId") === "string" &&
        typeof Reflect.get(value, "epoch") === "number"
      );
    case "command":
      return (
        typeof Reflect.get(value, "requestId") === "string" &&
        typeof Reflect.get(value, "senderId") === "string" &&
        isDomainCommand(Reflect.get(value, "command"))
      );
    case "reply": {
      const ok = Reflect.get(value, "ok");
      if (
        typeof Reflect.get(value, "requestId") !== "string" ||
        typeof Reflect.get(value, "targetId") !== "string" ||
        typeof ok !== "boolean"
      ) {
        return false;
      }
      return ok
        ? isCommandResult(Reflect.get(value, "result"))
        : typeof Reflect.get(value, "error") === "string";
    }
    case "snapshot":
      return (
        typeof Reflect.get(value, "leaderId") === "string" &&
        typeof Reflect.get(value, "epoch") === "number" &&
        isCommandResult(Reflect.get(value, "result"))
      );
    default:
      return false;
  }
}

export function resolveDefaultLocks(): CoLocatedLockManager {
  const nav = Reflect.get(globalThis, "navigator");
  const locks =
    typeof nav === "object" && nav !== null ? Reflect.get(nav, "locks") : null;
  if (typeof locks === "object" && locks !== null) {
    const requestFn = Reflect.get(locks, "request");
    if (typeof requestFn === "function") {
      return {
        request(name, callback) {
          return Promise.resolve(
            Reflect.apply(requestFn, locks, [name, callback]),
          ).then(() => undefined);
        },
      };
    }
  }
  throw new Error(
    "Web Locks API (navigator.locks) is required for multi-tab engine worker coordination.",
  );
}

export function resolveDefaultChannel(name: string): CoLocatedBroadcastChannel {
  const channel = new BroadcastChannel(name);
  return {
    addEventListener(type, listener) {
      channel.addEventListener(type, listener);
    },
    close() {
      channel.close();
    },
    postMessage(message) {
      channel.postMessage(message);
    },
    removeEventListener(type, listener) {
      channel.removeEventListener(type, listener);
    },
  };
}
