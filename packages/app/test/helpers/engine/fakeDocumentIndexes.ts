import type {
  DocumentIndexes,
  DocumentIndexesSnapshot,
  DocumentIndexName,
  DocumentIndexState,
} from "@tearleads/client-sdk";

/** A `DocumentIndexes` whose snapshots a test publishes directly. */
export interface FakeDocumentIndexes extends DocumentIndexes {
  /** How many times hosts asked for a refresh. */
  readonly refreshRequests: () => number;
  /** How many retains are currently held. */
  readonly retainCount: () => number;
  /**
   * Publishes `state` for one index; `advance` also moves its revision, as a
   * completed pass that changed query results would.
   */
  readonly publish: (
    name: DocumentIndexName,
    state: DocumentIndexState,
    options?: { readonly advance?: boolean },
  ) => void;
}

const READY_EMPTY: DocumentIndexState = {
  indexedCount: 0,
  status: "ready",
  totalCount: 0,
};

/** Both indexes start ready and empty at revision 0 unless `initial` says otherwise. */
export function createFakeDocumentIndexes(
  initial: Partial<Record<DocumentIndexName, DocumentIndexState>> = {},
): FakeDocumentIndexes {
  let snapshot: DocumentIndexesSnapshot = {
    calendar: { revision: 0, state: initial.calendar ?? READY_EMPTY },
    search: { revision: 0, state: initial.search ?? READY_EMPTY },
  };
  const listeners = new Set<() => void>();
  let retains = 0;
  let refreshes = 0;
  return {
    getSnapshot: () => snapshot,
    publish: (name, state, options = {}) => {
      const current = snapshot[name];
      snapshot = {
        ...snapshot,
        [name]: {
          revision: current.revision + (options.advance ? 1 : 0),
          state,
        },
      };
      for (const listener of [...listeners]) listener();
    },
    refreshRequests: () => refreshes,
    requestRefresh: () => {
      refreshes += 1;
    },
    retain: () => {
      retains += 1;
      let released = false;
      return () => {
        if (!released) {
          released = true;
          retains -= 1;
        }
      };
    },
    retainCount: () => retains,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
