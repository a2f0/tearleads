/**
 * A snapshot that outlives the components that show it, but not a reload. It
 * tells its listeners when another snapshot takes its place.
 */
export interface MemoryStore<TSnapshot> {
  readonly snapshot: TSnapshot;
  set(next: TSnapshot): void;
  subscribe(listener: () => void): () => void;
}

export function createMemoryStore<TSnapshot>(
  initial: TSnapshot,
): MemoryStore<TSnapshot> {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    get snapshot() {
      return snapshot;
    },
    set(next) {
      if (next === snapshot) return;
      snapshot = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
