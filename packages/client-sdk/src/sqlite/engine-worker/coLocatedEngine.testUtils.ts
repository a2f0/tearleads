import { defaultCoreTransport } from "@tearleads/core/wasm";
import {
  closeDatabase,
  deleteDatabase,
  initDatabase,
} from "@tearleads/sqlite-worker/load-sqlite3";
import type {
  CoLocatedBroadcastChannel,
  CoLocatedDedicatedWorker,
  CoLocatedLockManager,
} from "./coLocatedEngineCoordinator";
import {
  type CoLocatedDatabaseBackend,
  type CoLocatedEngineWorkerHost,
  createCoLocatedEngineWorkerHost,
} from "./coLocatedEngineWorker";
import type {
  CoLocatedSqliteDatabase,
  CoLocatedSqliteStatement,
} from "./coLocatedStorageBridge";
import type {
  CoLocatedCrossTabMessage,
  CoLocatedWorkerRequest,
  CoLocatedWorkerResponse,
} from "./protocol";

type SqliteWasmDb = Awaited<ReturnType<typeof initDatabase>>;

const rawDbByHandle = new WeakMap<CoLocatedSqliteDatabase, SqliteWasmDb>();

function wrapSqliteWasmDb(db: SqliteWasmDb): CoLocatedSqliteDatabase {
  const handle: CoLocatedSqliteDatabase = {
    changes(total) {
      return db.changes(total);
    },
    close() {
      db.close();
    },
    exec(sql, options) {
      if (!options) {
        return db.exec(sql);
      }
      if (options.rowMode === "array" && options.resultRows !== undefined) {
        const rows: (string | number | bigint | Uint8Array | null)[][] = [];
        db.exec(sql, {
          ...(options.bind !== undefined ? { bind: [...options.bind] } : {}),
          ...(options.columnNames !== undefined
            ? { columnNames: options.columnNames }
            : {}),
          resultRows: rows,
          rowMode: "array",
        });
        options.resultRows.push(...rows);
        return rows;
      }
      return db.exec(sql, {
        ...(options.bind !== undefined ? { bind: [...options.bind] } : {}),
      });
    },
    prepare(sql): CoLocatedSqliteStatement {
      const stmt = db.prepare(sql);
      return {
        bind(values) {
          return stmt.bind([...values]);
        },
        finalize() {
          return stmt.finalize();
        },
        reset(clearBindings) {
          return stmt.reset(clearBindings);
        },
        step() {
          return stmt.step();
        },
      };
    },
  };
  rawDbByHandle.set(handle, db);
  return handle;
}

/**
 * Real ChaCha20 `sqlite3.wasm` backend wired to `@tearleads/sqlite-worker/load-sqlite3`
 * (including `opfs-sahpool` + cipher VFS when `persistence === "opfs-sahpool"`).
 */
export const realSqliteWasmBackend: CoLocatedDatabaseBackend = {
  async open(options) {
    const db = await initDatabase({
      cipher: options.cipher,
      dbName: options.dbName,
      key: options.key,
      ...(options.persistence !== undefined
        ? { persistence: options.persistence }
        : {}),
    });
    return wrapSqliteWasmDb(db);
  },
  close(db) {
    return closeDatabase(db ? (rawDbByHandle.get(db) ?? null) : null);
  },
  delete(db) {
    return deleteDatabase(db ? (rawDbByHandle.get(db) ?? null) : null);
  },
};

/**
 * In-process Dedicated Worker shim that delivers messages asynchronously (like
 * a real browser `Worker` boundary) while counting every worker boundary
 * `postMessage` hop.
 */
export class InProcessCoLocatedWorker
  extends EventTarget
  implements CoLocatedDedicatedWorker
{
  readonly sentRequests: CoLocatedWorkerRequest[] = [];
  readonly receivedResponses: CoLocatedWorkerResponse[] = [];
  terminated = false;
  private readonly host: CoLocatedEngineWorkerHost;
  private readonly detach: () => void;
  private readonly workerSide = new EventTarget();
  private readonly wrappedListeners = new Map<
    (event: MessageEvent<unknown>) => void,
    EventListener
  >();

  constructor(backend: CoLocatedDatabaseBackend = realSqliteWasmBackend) {
    super();
    this.host = createCoLocatedEngineWorkerHost({
      backend,
      transport: defaultCoreTransport,
    });
    this.detach = this.host.attach({
      addEventListener: (type, listener) => {
        const wrapped: EventListener = (event) => {
          if (event instanceof MessageEvent) {
            listener(event);
          }
        };
        this.wrappedListeners.set(listener, wrapped);
        this.workerSide.addEventListener(type, wrapped);
      },
      postMessage: (response) => {
        if (this.terminated) {
          return;
        }
        this.receivedResponses.push(response);
        queueMicrotask(() => {
          if (!this.terminated) {
            this.dispatchEvent(new MessageEvent("message", { data: response }));
          }
        });
      },
      removeEventListener: (type, listener) => {
        const wrapped = this.wrappedListeners.get(listener);
        if (wrapped) {
          this.wrappedListeners.delete(listener);
          this.workerSide.removeEventListener(type, wrapped);
        }
      },
    });
  }

  postMessage(request: CoLocatedWorkerRequest): void {
    if (this.terminated) {
      return;
    }
    this.sentRequests.push(request);
    queueMicrotask(() => {
      if (!this.terminated) {
        this.workerSide.dispatchEvent(
          new MessageEvent("message", { data: request }),
        );
      }
    });
  }

  terminate(): void {
    this.terminated = true;
    this.detach();
    this.host.dispose();
  }
}

/** Deterministic Web Locks mock supporting queued failover and crash release. */
export class TestLockManager implements CoLocatedLockManager {
  readonly held = new Set<string>();
  private readonly waiters = new Map<string, Array<() => void>>();

  async request(
    name: string,
    callback: (lock: unknown) => Promise<void> | void,
  ): Promise<void> {
    if (this.held.has(name)) {
      await new Promise<void>((resolve) => {
        const list = this.waiters.get(name) ?? [];
        list.push(resolve);
        this.waiters.set(name, list);
      });
    }
    this.held.add(name);
    try {
      await callback({ name });
    } finally {
      this.release(name);
    }
  }

  forceRelease(name: string): void {
    this.release(name);
  }

  private release(name: string): void {
    if (!this.held.delete(name)) {
      return;
    }
    const list = this.waiters.get(name);
    const next = list?.shift();
    if (list && list.length === 0) {
      this.waiters.delete(name);
    }
    next?.();
  }
}

/** Deterministic in-memory BroadcastChannel hub for multi-tab tests. */
export class TestBroadcastHub {
  private readonly channelsByName = new Map<string, Set<TestChannelEndpoint>>();

  create(name: string): TestChannelEndpoint {
    const endpoint = new TestChannelEndpoint(name, this);
    const group = this.channelsByName.get(name) ?? new Set();
    group.add(endpoint);
    this.channelsByName.set(name, group);
    return endpoint;
  }

  broadcast(
    name: string,
    sender: TestChannelEndpoint,
    message: CoLocatedCrossTabMessage,
  ): void {
    for (const target of this.channelsByName.get(name) ?? []) {
      if (target !== sender) {
        target.deliver(message);
      }
    }
  }

  remove(name: string, endpoint: TestChannelEndpoint): void {
    this.channelsByName.get(name)?.delete(endpoint);
  }
}

export class TestChannelEndpoint
  extends EventTarget
  implements CoLocatedBroadcastChannel
{
  closed = false;

  constructor(
    private readonly name: string,
    private readonly hub: TestBroadcastHub,
  ) {
    super();
  }

  postMessage(message: CoLocatedCrossTabMessage): void {
    if (this.closed) {
      return;
    }
    this.hub.broadcast(this.name, this, message);
  }

  deliver(message: CoLocatedCrossTabMessage): void {
    if (this.closed) {
      return;
    }
    queueMicrotask(() => {
      if (!this.closed) {
        this.dispatchEvent(new MessageEvent("message", { data: message }));
      }
    });
  }

  close(): void {
    this.closed = true;
    this.hub.remove(this.name, this);
  }
}

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const startedAt = performance.now();
  while (performance.now() - startedAt < timeoutMs) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition.");
}
