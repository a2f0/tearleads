import type {
  DomainDownloadHistorySnapshot,
  EngineClient,
} from "@tearleads/client-sdk";
import {
  type DownloadHistoryStoreEffect,
  type DownloadHistoryStoreEvent,
  type DownloadHistoryStoreState,
  EMPTY_DOWNLOAD_HISTORY_SNAPSHOT,
  INITIAL_DOWNLOAD_HISTORY_STATE,
  transitionDownloadHistoryStore,
} from "./domainDownloadHistoryMachine";

export { EMPTY_DOWNLOAD_HISTORY_SNAPSHOT };

export interface EngineDownloadHistoryStore {
  clear: () => void;
  getSnapshot: () => DomainDownloadHistorySnapshot;
  refresh: () => void;
  subscribe: (listener: () => void) => () => void;
}

const storesByClient = new WeakMap<EngineClient, EngineDownloadHistoryStore>();

function runDownloadHistoryEffect(
  engineClient: EngineClient,
  effect: DownloadHistoryStoreEffect,
  dispatch: (event: DownloadHistoryStoreEvent) => void,
): void {
  const { requestId } = effect;
  if (effect.type === "load") {
    void engineClient.dispatch({ method: "listDownloadHistory" }).then(
      (res) => {
        if (res.kind === "downloadHistory") {
          dispatch({ items: res.items, requestId, type: "load-succeeded" });
          return;
        }
        dispatch({ requestId, type: "load-failed" });
      },
      () => {
        dispatch({ requestId, type: "load-failed" });
      },
    );
    return;
  }

  void engineClient.dispatch({ method: "clearDownloadHistory" }).then(
    (res) => {
      if (res.kind === "downloadHistoryCleared") {
        dispatch({ requestId, type: "clear-succeeded" });
        return;
      }
      dispatch({ requestId, type: "clear-failed" });
    },
    () => {
      dispatch({ requestId, type: "clear-failed" });
    },
  );
}

function readSyncQueuesRevision(engineClient: EngineClient): number | null {
  const view = engineClient.getSnapshot("sync-queues");
  return view.status === "ready" ? view.revision : null;
}

function createEngineDownloadHistoryStore(
  engineClient: EngineClient,
): EngineDownloadHistoryStore {
  let state: DownloadHistoryStoreState = INITIAL_DOWNLOAD_HISTORY_STATE;
  const listeners = new Set<() => void>();
  let unsubscribeSlice: (() => void) | null = null;
  let unsubscribeRestart: (() => void) | null = null;
  let lastSyncQueuesRevision: number | null = null;

  function dispatch(event: DownloadHistoryStoreEvent): void {
    const previousSnapshot = state.snapshot;
    const next = transitionDownloadHistoryStore(state, event);
    state = next.state;
    if (next.effect !== null) {
      runDownloadHistoryEffect(engineClient, next.effect, dispatch);
    }
    if (state.snapshot !== previousSnapshot) {
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // Subscriber errors must not prevent sibling updates or wedge effects.
        }
      }
    }
  }

  function handleSyncQueuesChange(): void {
    const revision = readSyncQueuesRevision(engineClient);
    if (revision === null || revision === lastSyncQueuesRevision) return;
    lastSyncQueuesRevision = revision;
    dispatch({ type: "refresh" });
  }

  function handleEngineRestart(): void {
    lastSyncQueuesRevision = null;
    dispatch({ type: "refresh" });
  }

  function startWatching(): void {
    if (unsubscribeSlice !== null) return;
    lastSyncQueuesRevision = readSyncQueuesRevision(engineClient);
    dispatch({ type: "refresh" });
    unsubscribeSlice = engineClient.subscribe(
      "sync-queues",
      handleSyncQueuesChange,
    );
    unsubscribeRestart =
      engineClient.onEngineRestart?.(handleEngineRestart) ?? null;
  }

  function stopWatching(): void {
    unsubscribeSlice?.();
    unsubscribeSlice = null;
    unsubscribeRestart?.();
    unsubscribeRestart = null;
    lastSyncQueuesRevision = null;
    dispatch({ type: "unwatched" });
  }

  return {
    clear() {
      dispatch({ type: "clear" });
    },
    getSnapshot: () => state.snapshot,
    refresh() {
      dispatch({ type: "refresh" });
    },
    subscribe(listener) {
      listeners.add(listener);
      startWatching();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          stopWatching();
        }
      };
    },
  };
}

export function getOrCreateEngineDownloadHistoryStore(
  engineClient: EngineClient,
): EngineDownloadHistoryStore {
  const existing = storesByClient.get(engineClient);
  if (existing) return existing;
  const created = createEngineDownloadHistoryStore(engineClient);
  storesByClient.set(engineClient, created);
  return created;
}

export function refreshEngineDownloadHistory(engineClient: EngineClient): void {
  getOrCreateEngineDownloadHistoryStore(engineClient).refresh();
}

export function clearEngineDownloadHistory(engineClient: EngineClient): void {
  getOrCreateEngineDownloadHistoryStore(engineClient).clear();
}
