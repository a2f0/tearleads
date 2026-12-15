import type {
  CompletedDownloadItem,
  DomainDownloadHistorySnapshot,
  DomainScope,
} from "@tearleads/client-sdk";

const MAX_COMPLETED_DOWNLOADS = 2000;

interface ScopeDownloadHistoryState {
  readonly listeners: Set<() => void>;
  snapshot: DomainDownloadHistorySnapshot;
}

const EMPTY_SNAPSHOT: DomainDownloadHistorySnapshot = {
  completed: [],
};

const historyByScope = new WeakMap<DomainScope, ScopeDownloadHistoryState>();

function completedDownloadKey(item: CompletedDownloadItem): string {
  return item.objectKind === "attachment"
    ? `attachment:${item.localId}:${item.slotId}`
    : `${item.objectKind}:${item.localId}`;
}

function getOrCreateState(domainScope: DomainScope): ScopeDownloadHistoryState {
  const existing = historyByScope.get(domainScope);
  if (existing) {
    return existing;
  }
  const created: ScopeDownloadHistoryState = {
    listeners: new Set(),
    snapshot: EMPTY_SNAPSHOT,
  };
  historyByScope.set(domainScope, created);
  return created;
}

function notifyState(state: ScopeDownloadHistoryState): void {
  for (const listener of state.listeners) {
    listener();
  }
}

export function getAppDomainDownloadHistorySnapshot(
  domainScope: DomainScope,
): DomainDownloadHistorySnapshot {
  return historyByScope.get(domainScope)?.snapshot ?? EMPTY_SNAPSHOT;
}

export function subscribeToAppDomainDownloadHistory(
  domainScope: DomainScope,
  listener: () => void,
): () => void {
  const state = getOrCreateState(domainScope);
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
  };
}

export function recordAppDomainDownloadCompleted(
  domainScope: DomainScope,
  item: CompletedDownloadItem,
): void {
  const state = getOrCreateState(domainScope);
  const key = completedDownloadKey(item);
  const nextCompleted = [
    item,
    ...state.snapshot.completed.filter(
      (existing) => completedDownloadKey(existing) !== key,
    ),
  ].slice(0, MAX_COMPLETED_DOWNLOADS);
  state.snapshot = {
    completed: nextCompleted,
  };
  notifyState(state);
}

export function clearAppDomainDownloadHistory(domainScope: DomainScope): void {
  const state = historyByScope.get(domainScope);
  if (!state || state.snapshot.completed.length === 0) {
    return;
  }
  state.snapshot = EMPTY_SNAPSHOT;
  notifyState(state);
}
