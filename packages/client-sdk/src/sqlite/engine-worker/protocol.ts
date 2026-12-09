import type {
  CipherName,
  DatabasePersistenceMode,
} from "@tearleads/sqlite-worker/types";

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

export function isCrossTabMessage(
  value: unknown,
): value is CoLocatedCrossTabMessage {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const type = Reflect.get(value, "type");
  return (
    type === "leader-ping" ||
    type === "leader-ready" ||
    type === "leader-closing" ||
    type === "command" ||
    type === "reply" ||
    type === "snapshot"
  );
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
