import { createSqliteWasmCoLocatedBackend } from "./coLocatedSqliteWasmBackend";
import type {
  CoLocatedDatabaseBackend,
  CoLocatedLockManager,
} from "./protocol";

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
