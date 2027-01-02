import type {
  CoLocatedRustBroadcastChannel,
  CoLocatedRustCrossTabMessage,
} from "../coLocatedRustCrossTabMessages";
import type { CoLocatedRustEngineCoordinator } from "../coLocatedRustEngineCoordinator";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedLockManager,
} from "../protocol";
import { createSqliteWasmCoLocatedBackend } from "../sqlite/coLocatedSqliteWasmBackend";

/**
 * Real ChaCha20 `sqlite3.wasm` backend wired to `@tearleads/sqlite-worker/load-sqlite3`
 * (including `opfs-sahpool` + cipher VFS when `persistence === "opfs-sahpool"`).
 */
export const realSqliteWasmBackend: CoLocatedDatabaseBackend =
  createSqliteWasmCoLocatedBackend();

/** Deterministic Web Locks mock supporting queued failover and crash release. */
export class TestLockManager implements CoLocatedLockManager {
  readonly held = new Set<string>();
  private readonly waiters = new Map<string, Array<() => void>>();

  async request(
    name: string,
    optionsOrCallback:
      | { readonly ifAvailable?: boolean }
      | ((lock: unknown) => Promise<void> | void),
    maybeCallback?: (lock: unknown) => Promise<void> | void,
  ): Promise<void> {
    const options =
      typeof optionsOrCallback === "function" ? undefined : optionsOrCallback;
    const callback =
      typeof optionsOrCallback === "function"
        ? optionsOrCallback
        : maybeCallback;
    if (!callback) {
      throw new Error("TestLockManager.request requires a callback.");
    }
    if (this.held.has(name)) {
      if (options?.ifAvailable) {
        await callback(null);
        return;
      }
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

/** What `read` gives, as soon as it gives something. */
export async function waitFor<T>(
  read: () => T | undefined,
  timeoutMs = 5_000,
): Promise<T> {
  const startedAt = performance.now();
  while (performance.now() - startedAt < timeoutMs) {
    const value = read();
    if (value !== undefined) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for condition.");
}

export async function waitUntil(
  predicate: () => boolean,
  timeoutMs?: number,
): Promise<void> {
  await waitFor(() => predicate() || undefined, timeoutMs);
}

/** Starts two tabs of one database so that the first leads and the second follows. */
export async function startLeaderAndFollower(
  leader: CoLocatedRustEngineCoordinator,
  leaderId: string,
  follower: CoLocatedRustEngineCoordinator,
): Promise<void> {
  leader.start();
  await waitUntil(() => leader.getState().status === "leader");
  follower.start();
  await waitUntil(() => {
    const state = follower.getState();
    return state.status === "follower" && state.leaderId === leaderId;
  });
}

/** In-memory BroadcastChannel hub for deterministic multi-tab coordinator tests. */
export class LocalBroadcastHub {
  private readonly channels = new Map<string, Set<LocalChannelEndpoint>>();

  create(name: string): LocalChannelEndpoint {
    const endpoint = new LocalChannelEndpoint(name, this);
    const group = this.channels.get(name) ?? new Set();
    group.add(endpoint);
    this.channels.set(name, group);
    return endpoint;
  }

  broadcast(
    name: string,
    sender: LocalChannelEndpoint,
    message: CoLocatedRustCrossTabMessage,
  ): void {
    for (const target of this.channels.get(name) ?? []) {
      if (target !== sender) {
        target.deliver(message);
      }
    }
  }

  remove(name: string, endpoint: LocalChannelEndpoint): void {
    this.channels.get(name)?.delete(endpoint);
  }
}

class LocalChannelEndpoint implements CoLocatedRustBroadcastChannel {
  private readonly target = new EventTarget();
  private readonly listeners = new Map<
    (event: MessageEvent<unknown>) => void,
    EventListener
  >();
  private closed = false;

  constructor(
    private readonly name: string,
    private readonly hub: LocalBroadcastHub,
  ) {}

  postMessage(message: CoLocatedRustCrossTabMessage): void {
    if (!this.closed) {
      this.hub.broadcast(this.name, this, message);
    }
  }

  deliver(message: CoLocatedRustCrossTabMessage): void {
    if (!this.closed) {
      queueMicrotask(() => {
        if (!this.closed) {
          this.target.dispatchEvent(
            new MessageEvent("message", { data: message }),
          );
        }
      });
    }
  }

  addEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    const wrapped: EventListener = (event) => {
      if (event instanceof MessageEvent) {
        listener(event);
      }
    };
    this.listeners.set(listener, wrapped);
    this.target.addEventListener(type, wrapped);
  }

  removeEventListener(
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ): void {
    const wrapped = this.listeners.get(listener);
    if (wrapped) {
      this.listeners.delete(listener);
      this.target.removeEventListener(type, wrapped);
    }
  }

  close(): void {
    this.closed = true;
    this.hub.remove(this.name, this);
  }
}
