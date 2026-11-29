import { describe, expect, test } from "bun:test";
import type {
  DocumentSearchResultRow,
  DomainScope,
} from "@tearleads/client-sdk";
import {
  createRestoredSearchQueryState,
  extractSearchHistoryResults,
  readSearchHistorySnapshot,
  reconcileRestoredSearchScopeState,
  type SearchHistorySnapshot,
  writeSearchHistorySnapshot,
} from "./searchHistoryState";
import {
  INITIAL_SEARCH_QUERY_STATE,
  type SearchQueryState,
} from "./searchStateMachine";

const SAMPLE_ROW: DocumentSearchResultRow = {
  containerId: "folder-work",
  documentId: null,
  documentKind: "note",
  linkedContainerCount: 1,
  localId: "doc-budget",
  matchSource: "word",
  snippet: null,
  syncState: {
    lastError: null,
    pendingAttachmentBytes: 0,
    pendingAttachmentCount: 0,
    pendingUpdateCount: 0,
    status: "synced",
  },
  title: "Q4 Budget",
  titleSegments: [{ highlighted: true, text: "Q4 Budget" }],
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function makeScope(): DomainScope {
  return {} as DomainScope;
}

function makeSnapshot(
  overrides: Partial<SearchHistorySnapshot> = {},
): SearchHistorySnapshot {
  return {
    documentKindFilter: "note",
    query: "budget",
    results: {
      offset: 0,
      rows: [SAMPLE_ROW],
      totalCount: 1,
      unhydratedDocumentCount: 0,
    },
    scopeState: {
      containerId: "folder-work",
      includeSubfolders: false,
      includeTrash: false,
      status: "folder",
    },
    scrollTop: 120,
    sort: { direction: "desc", key: "modified" },
    ...overrides,
  };
}

describe("searchHistoryState", () => {
  test("stores snapshots per (domainScope, historyEntryKey), ignores null keys, and isolates domain scopes", () => {
    const scopeA = makeScope();
    const scopeB = makeScope();
    const snapshot = makeSnapshot();

    writeSearchHistorySnapshot(scopeA, null, snapshot);
    expect(readSearchHistorySnapshot(scopeA, null)).toBeNull();

    writeSearchHistorySnapshot(scopeA, "entry-1", snapshot);
    expect(readSearchHistorySnapshot(scopeA, "entry-1")).toEqual(snapshot);
    expect(readSearchHistorySnapshot(scopeA, "entry-2")).toBeNull();
    expect(readSearchHistorySnapshot(scopeB, "entry-1")).toBeNull();
  });

  test("evicts oldest history entries past the bounded per-scope LRU limit", () => {
    const scope = makeScope();
    for (let index = 0; index < 25; index += 1) {
      writeSearchHistorySnapshot(
        scope,
        `entry-${index}`,
        makeSnapshot({ query: `query-${index}` }),
      );
    }

    expect(readSearchHistorySnapshot(scope, "entry-0")).toBeNull();
    expect(readSearchHistorySnapshot(scope, "entry-4")).toBeNull();
    expect(readSearchHistorySnapshot(scope, "entry-5")?.query).toBe("query-5");
    expect(readSearchHistorySnapshot(scope, "entry-24")?.query).toBe(
      "query-24",
    );
  });

  test("extracts settled rows from ready, searching, and error query states", () => {
    expect(extractSearchHistoryResults(INITIAL_SEARCH_QUERY_STATE)).toBeNull();

    const ready: SearchQueryState = {
      offset: 10,
      queryToken: Symbol("q"),
      requestId: 3,
      rows: [SAMPLE_ROW],
      status: "ready",
      totalCount: 25,
      unhydratedDocumentCount: 2,
    };
    expect(extractSearchHistoryResults(ready)).toEqual({
      offset: 10,
      rows: [SAMPLE_ROW],
      totalCount: 25,
      unhydratedDocumentCount: 2,
    });

    const searching: SearchQueryState = {
      previousOffset: 10,
      previousRows: [SAMPLE_ROW],
      previousTotalCount: 25,
      requestId: 4,
      status: "searching",
      unhydratedDocumentCount: 2,
    };
    expect(extractSearchHistoryResults(searching)).toEqual({
      offset: 10,
      rows: [SAMPLE_ROW],
      totalCount: 25,
      unhydratedDocumentCount: 2,
    });

    const searchingFromIdle: SearchQueryState = {
      previousOffset: 0,
      previousRows: [],
      previousTotalCount: null,
      requestId: 1,
      status: "searching",
      unhydratedDocumentCount: 0,
    };
    expect(extractSearchHistoryResults(searchingFromIdle)).toBeNull();
  });

  test("creates restored ready query state without queryToken so mount refreshes from SQLite", () => {
    expect(createRestoredSearchQueryState(null)).toEqual(
      INITIAL_SEARCH_QUERY_STATE,
    );
    expect(
      createRestoredSearchQueryState(makeSnapshot({ query: "   " })),
    ).toEqual(INITIAL_SEARCH_QUERY_STATE);

    const restored = createRestoredSearchQueryState(makeSnapshot());
    expect(restored).toEqual({
      offset: 0,
      requestId: 0,
      rows: [SAMPLE_ROW],
      status: "ready",
      totalCount: 1,
      unhydratedDocumentCount: 0,
    });
    expect("queryToken" in restored && restored.queryToken).toBeFalsy();
  });

  test("reconciles restored scope state against route segments while preserving checkbox flags", () => {
    expect(
      reconcileRestoredSearchScopeState({
        activeExplorerContainerId: "folder-home",
        route: { kind: "global" },
        snapshot: null,
      }),
    ).toEqual({
      includeSubfolders: true,
      includeTrash: false,
      lastFolderId: "folder-home",
      status: "global",
    });

    const folderSnapshot = makeSnapshot({
      scopeState: {
        containerId: "folder-work",
        includeSubfolders: false,
        includeTrash: true,
        status: "folder",
      },
    });
    expect(
      reconcileRestoredSearchScopeState({
        activeExplorerContainerId: null,
        route: { containerId: "folder-work", kind: "folder" },
        snapshot: folderSnapshot,
      }),
    ).toEqual({
      containerId: "folder-work",
      includeSubfolders: false,
      includeTrash: true,
      status: "folder",
    });

    // If the route differs from the snapshot, the route wins while flags carry over.
    expect(
      reconcileRestoredSearchScopeState({
        activeExplorerContainerId: null,
        route: { kind: "global" },
        snapshot: folderSnapshot,
      }),
    ).toEqual({
      includeSubfolders: false,
      includeTrash: true,
      lastFolderId: "folder-work",
      status: "global",
    });
  });
});
