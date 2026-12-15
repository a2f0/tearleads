import type {
  ContainerDocumentQueries,
  DomainScope,
  EngineClient,
} from "@tearleads/client-sdk";
import {
  type ExplorerUploadItem,
  type ExplorerUploadItemEvent,
  isOutstandingUploadItem,
  transitionExplorerUploadItem,
} from "./explorerUploadItemMachine";

type UploadConfirmationQueries = Pick<
  ContainerDocumentQueries,
  "loadDocumentSyncState"
>;

// Oldest settled items are trimmed past this so a long session cannot grow the
// list without bound; outstanding (queued/importing) items are never trimmed.
const MAX_RETAINED_UPLOAD_ITEMS = 2000;

/**
 * Every file uploaded in one domain scope, oldest first. Upload managers add
 * and advance items; the history itself confirms an imported file once the
 * engine reports nothing left to sync, so a finished upload turns Complete even
 * while no Uploads view is open.
 */
export interface ExplorerUploadHistory {
  add: (items: ReadonlyArray<ExplorerUploadItem>) => void;
  /**
   * Drop confirmed completed (`uploaded`) items; when `itemIds` is given, only
   * matching `uploaded` items are removed so joined rows keep their identity.
   */
  clearCompleted: (itemIds?: ReadonlySet<string>) => void;
  dispatch: (itemIds: Iterable<string>, event: ExplorerUploadItemEvent) => void;
  getSnapshot: () => ReadonlyArray<ExplorerUploadItem>;
  /** Unique across every manager that shares this scope. */
  nextItemId: () => string;
  /** The queries confirmations read; the newest manager's win. */
  setDocumentQueries: (queries: UploadConfirmationQueries) => void;
  /** The engine client watched while imported uploads await confirmation. */
  setEngineClient: (client: EngineClient | null) => void;
  subscribe: (listener: () => void) => () => void;
}

function trimRetainedUploadItems(
  items: ReadonlyArray<ExplorerUploadItem>,
): ReadonlyArray<ExplorerUploadItem> {
  const excess = items.length - MAX_RETAINED_UPLOAD_ITEMS;
  if (excess <= 0) {
    return items;
  }
  const trimmed: ExplorerUploadItem[] = [];
  let toDrop = excess;
  for (const item of items) {
    if (toDrop > 0 && !isOutstandingUploadItem(item)) {
      toDrop -= 1;
      continue;
    }
    trimmed.push(item);
  }
  return trimmed;
}

function applyUploadEvent(
  items: ReadonlyArray<ExplorerUploadItem>,
  ids: ReadonlySet<string>,
  event: ExplorerUploadItemEvent,
): ReadonlyArray<ExplorerUploadItem> | null {
  let changed = false;
  const next = items.map((item) => {
    if (!ids.has(item.id)) return item;
    const updated = transitionExplorerUploadItem(item, event);
    if (updated !== item) changed = true;
    return updated;
  });
  return changed ? next : null;
}

async function confirmUpload(
  source: UploadConfirmationQueries,
  itemId: string,
  localId: string,
  dispatch: (itemIds: Iterable<string>, event: ExplorerUploadItemEvent) => void,
  checkingItemIds: Set<string>,
) {
  try {
    const syncState = await source.loadDocumentSyncState(localId);
    if (syncState === null) {
      dispatch([itemId], { type: "document-missing" });
    } else if (syncState.status === "synced") {
      dispatch([itemId], { type: "upload-confirmed" });
    }
  } catch {
    // The next engine sync notification checks again.
  } finally {
    checkingItemIds.delete(itemId);
  }
}

function subscribeUploadHistoryEngine(
  client: EngineClient,
  onCheck: (pendingLocalIds?: ReadonlySet<string>) => void,
): () => void {
  const unsubSlice = client.subscribe("sync-queues", () => {
    onCheck();
  });
  const unsubStatus = client.onSyncStatus((status) => {
    const pending = new Set<string>();
    for (const entry of status.pendingDocumentSyncs) {
      pending.add(entry.localId);
    }
    for (const entry of status.pendingAttachmentSyncs) {
      pending.add(entry.localId);
    }
    onCheck(pending);
  });
  return () => {
    unsubSlice();
    unsubStatus();
  };
}

function checkImportedUploadItems(input: {
  readonly checkingItemIds: Set<string>;
  readonly dispatch: (
    itemIds: Iterable<string>,
    event: ExplorerUploadItemEvent,
  ) => void;
  readonly items: ReadonlyArray<ExplorerUploadItem>;
  readonly pendingLocalIds?: ReadonlySet<string> | undefined;
  readonly queries: UploadConfirmationQueries;
}): void {
  const { checkingItemIds, dispatch, items, pendingLocalIds, queries } = input;
  for (const item of items) {
    if (item.status !== "imported" || item.localId === null) continue;
    if (pendingLocalIds?.has(item.localId)) continue;
    if (checkingItemIds.has(item.id)) continue;
    checkingItemIds.add(item.id);
    void confirmUpload(
      queries,
      item.id,
      item.localId,
      dispatch,
      checkingItemIds,
    );
  }
}

function createExplorerUploadHistory(): ExplorerUploadHistory {
  let items: ReadonlyArray<ExplorerUploadItem> = [];
  const listeners = new Set<() => void>();
  let nextId = 0;
  let queries: UploadConfirmationQueries | null = null;
  let engineClient: EngineClient | null = null;
  let watchedClient: EngineClient | null = null;
  let stopWatching: (() => void) | null = null;
  const checkingItemIds = new Set<string>();

  function publish(next: ReadonlyArray<ExplorerUploadItem>) {
    if (Object.is(items, next)) return;
    items = next;
    for (const listener of [...listeners]) {
      listener();
    }
    watchWhileImported();
  }

  function dispatch(itemIds: Iterable<string>, event: ExplorerUploadItemEvent) {
    const next = applyUploadEvent(items, new Set(itemIds), event);
    if (next !== null) publish(next);
  }

  function checkImportedUploads(pendingLocalIds?: ReadonlySet<string>) {
    if (queries === null || engineClient === null) return;
    checkImportedUploadItems({
      checkingItemIds,
      dispatch,
      items,
      pendingLocalIds,
      queries,
    });
  }

  function stopEngineWatch() {
    stopWatching?.();
    stopWatching = null;
    watchedClient = null;
    checkingItemIds.clear();
  }

  // Follow engine sync updates only while an imported item awaits confirmation.
  function watchWhileImported() {
    if (!items.some((item) => item.status === "imported")) {
      if (stopWatching !== null) stopEngineWatch();
      return;
    }
    if (engineClient !== watchedClient) {
      stopEngineWatch();
      if (engineClient !== null) {
        watchedClient = engineClient;
        stopWatching = subscribeUploadHistoryEngine(
          engineClient,
          checkImportedUploads,
        );
      }
    }
  }

  return {
    add(added) {
      if (added.length > 0)
        publish(trimRetainedUploadItems([...items, ...added]));
    },
    clearCompleted(itemIds) {
      const remaining = items.filter(
        (item) =>
          item.status !== "uploaded" ||
          (itemIds !== undefined && !itemIds.has(item.id)),
      );
      if (remaining.length !== items.length) {
        publish(remaining);
      }
    },
    dispatch,
    getSnapshot: () => items,
    nextItemId() {
      nextId += 1;
      return `upload-${nextId}`;
    },
    setDocumentQueries(next) {
      if (next === queries) return;
      queries = next;
      watchWhileImported();
    },
    setEngineClient(next) {
      if (next === engineClient) return;
      engineClient = next;
      watchWhileImported();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const historiesByScope = new WeakMap<DomainScope, ExplorerUploadHistory>();

export function getOrCreateExplorerUploadHistory(
  domainScope: DomainScope,
): ExplorerUploadHistory {
  const existing = historiesByScope.get(domainScope);
  if (existing) return existing;
  const created = createExplorerUploadHistory();
  historiesByScope.set(domainScope, created);
  return created;
}
