import type {
  DocumentSearchResultRow,
  DocumentSearchSort,
  DomainScope,
} from "@tearleads/client-sdk";
import {
  INITIAL_SEARCH_QUERY_STATE,
  type SearchQueryState,
} from "../../shared/search/searchQueryMachine";
import type { SearchRoute } from "../routes";
import {
  createInitialSearchScopeState,
  type SearchScopeState,
} from "./searchStateMachine";

const MAX_SEARCH_HISTORY_ENTRIES_PER_SCOPE = 20;

export interface SearchHistoryResultsSnapshot {
  readonly offset: number;
  readonly rows: ReadonlyArray<DocumentSearchResultRow>;
  readonly totalCount: number;
  readonly unhydratedDocumentCount: number;
}

export interface SearchHistorySnapshot {
  readonly allowEmptyQuery?: boolean | undefined;
  readonly documentKindFilter: string;
  readonly query: string;
  readonly results: SearchHistoryResultsSnapshot | null;
  readonly scopeState: SearchScopeState;
  readonly scrollTop: number;
  readonly sort: DocumentSearchSort;
}

// Stored strictly in memory and keyed by DomainScope (WeakMap) so locking the
// pane (usePaneLockMenuAction clears session, identity keys, and SQLite worker,
// rotating Tearleads.domainScope), switching identities, or closing the runtime
// drops all cached queries and plaintext result titles/snippets for GC, while
// keying each slot by the launcher's opaque historyEntryKey binds restoration
// to exact browser Back/Forward entries without exposing plaintext search
// queries in URLs or persistent history.state.
const snapshotsByDomainScope = new WeakMap<
  DomainScope,
  Map<string, SearchHistorySnapshot>
>();

export function readSearchHistorySnapshot(
  domainScope: DomainScope,
  historyEntryKey: string | null,
): SearchHistorySnapshot | null {
  if (!historyEntryKey) {
    return null;
  }
  return snapshotsByDomainScope.get(domainScope)?.get(historyEntryKey) ?? null;
}

export function writeSearchHistorySnapshot(
  domainScope: DomainScope,
  historyEntryKey: string | null,
  snapshot: SearchHistorySnapshot,
): void {
  if (!historyEntryKey) {
    return;
  }
  let entries = snapshotsByDomainScope.get(domainScope);
  if (!entries) {
    entries = new Map();
    snapshotsByDomainScope.set(domainScope, entries);
  }
  // Refresh insertion order for bounded LRU eviction.
  entries.delete(historyEntryKey);
  entries.set(historyEntryKey, snapshot);
  while (entries.size > MAX_SEARCH_HISTORY_ENTRIES_PER_SCOPE) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    entries.delete(oldestKey);
  }
}

export function extractSearchHistoryResults(
  queryState: SearchQueryState,
): SearchHistoryResultsSnapshot | null {
  if (queryState.status === "ready") {
    return {
      offset: queryState.offset,
      rows: queryState.rows,
      totalCount: queryState.totalCount,
      unhydratedDocumentCount: queryState.unhydratedDocumentCount,
    };
  }
  if (
    (queryState.status === "searching" || queryState.status === "error") &&
    queryState.previousTotalCount !== null
  ) {
    return {
      offset: queryState.previousOffset,
      rows: queryState.previousRows,
      totalCount: queryState.previousTotalCount,
      unhydratedDocumentCount: queryState.unhydratedDocumentCount,
    };
  }
  return null;
}

export function createRestoredSearchQueryState(
  snapshot: SearchHistorySnapshot | null,
): SearchQueryState {
  if (
    !snapshot ||
    (!snapshot.allowEmptyQuery && snapshot.query.trim().length === 0) ||
    !snapshot.results
  ) {
    return INITIAL_SEARCH_QUERY_STATE;
  }
  // Leave queryToken undefined so useDocumentSearchQuery immediately runs a
  // fresh local FTS5 query in the background (picking up edits or deletions
  // made while away) while keeping the restored rows visible on frame 0.
  return {
    offset: snapshot.results.offset,
    requestId: 0,
    rows: snapshot.results.rows,
    status: "ready",
    totalCount: snapshot.results.totalCount,
    unhydratedDocumentCount: snapshot.results.unhydratedDocumentCount,
  };
}

export function reconcileRestoredSearchScopeState(input: {
  readonly activeExplorerContainerId: string | null;
  readonly route: SearchRoute;
  readonly snapshot: SearchHistorySnapshot | null;
}): SearchScopeState {
  if (!input.snapshot) {
    return createInitialSearchScopeState({
      activeExplorerContainerId: input.activeExplorerContainerId,
      route: input.route,
    });
  }
  if (input.route.kind === "folder") {
    return {
      containerId: input.route.containerId,
      includeSubfolders: input.snapshot.scopeState.includeSubfolders,
      includeTrash: input.snapshot.scopeState.includeTrash,
      status: "folder",
    };
  }
  if (input.snapshot.scopeState.status === "global") {
    return input.snapshot.scopeState;
  }
  return {
    includeSubfolders: input.snapshot.scopeState.includeSubfolders,
    includeTrash: input.snapshot.scopeState.includeTrash,
    lastFolderId: input.snapshot.scopeState.containerId,
    status: "global",
  };
}
