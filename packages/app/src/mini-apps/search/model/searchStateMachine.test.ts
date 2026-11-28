import { describe, expect, test } from "bun:test";
import type { DocumentSearchResultRow } from "@tearleads/client-sdk";
import {
  createInitialSearchScopeState,
  getNextSearchSort,
  INITIAL_SEARCH_BACKFILL_STATE,
  INITIAL_SEARCH_QUERY_STATE,
  isSearchQueryWindowCovered,
  transitionSearchBackfillState,
  transitionSearchQueryState,
  transitionSearchScopeState,
} from "./searchStateMachine";

const SAMPLE_ROW: DocumentSearchResultRow = {
  containerId: "folder-1",
  documentId: null,
  documentKind: "note",
  linkedContainerCount: 1,
  localId: "doc-1",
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

describe("searchStateMachine", () => {
  test("ignores stale resolve/fail events from superseded requests", () => {
    let state = transitionSearchQueryState(INITIAL_SEARCH_QUERY_STATE, {
      requestId: 1,
      type: "start",
    });
    state = transitionSearchQueryState(state, {
      requestId: 2,
      type: "start",
    });

    // Stale response from request 1 must be ignored.
    const afterStale = transitionSearchQueryState(state, {
      offset: 0,
      requestId: 1,
      rows: [SAMPLE_ROW],
      totalCount: 1,
      type: "resolve",
      unhydratedDocumentCount: 0,
    });
    expect(afterStale).toBe(state);

    // Current response from request 2 transitions to ready.
    const ready = transitionSearchQueryState(afterStale, {
      offset: 0,
      requestId: 2,
      rows: [SAMPLE_ROW],
      totalCount: 1,
      type: "resolve",
      unhydratedDocumentCount: 3,
    });
    expect(ready).toEqual({
      offset: 0,
      requestId: 2,
      rows: [SAMPLE_ROW],
      status: "ready",
      totalCount: 1,
      unhydratedDocumentCount: 3,
    });

    // Starting request 3 preserves previous rows while loading.
    const searchingAgain = transitionSearchQueryState(ready, {
      requestId: 3,
      type: "start",
    });
    expect(searchingAgain).toMatchObject({
      previousRows: [SAMPLE_ROW],
      previousTotalCount: 1,
      requestId: 3,
      status: "searching",
    });

    // Failure keeps previous rows available and captures error message.
    const failed = transitionSearchQueryState(searchingAgain, {
      message: "SQLite busy",
      requestId: 3,
      type: "fail",
    });
    expect(failed).toMatchObject({
      message: "SQLite busy",
      previousRows: [SAMPLE_ROW],
      status: "error",
    });

    // Clear returns cleanly to idle.
    expect(
      transitionSearchQueryState(failed, {
        type: "clear",
        unhydratedDocumentCount: 2,
      }),
    ).toEqual({
      status: "idle",
      unhydratedDocumentCount: 2,
    });
  });

  test("tracks backfill indexing progress and completion", () => {
    const indexing = transitionSearchBackfillState(
      INITIAL_SEARCH_BACKFILL_STATE,
      { indexedCount: 5, totalCount: 20, type: "progress" },
    );
    expect(indexing).toEqual({
      indexedCount: 5,
      status: "indexing",
      totalCount: 20,
    });

    const autoReady = transitionSearchBackfillState(indexing, {
      indexedCount: 20,
      totalCount: 20,
      type: "progress",
    });
    expect(autoReady).toEqual({
      indexedCount: 20,
      status: "ready",
      totalCount: 20,
    });

    const failed = transitionSearchBackfillState(indexing, {
      message: "SQLite busy",
      type: "fail",
    });
    expect(failed).toEqual({
      message: "SQLite busy",
      status: "error",
    });
  });

  test("transitions explicit search scope state cleanly across routes, bus hand-offs, and toggles", () => {
    const initialFolder = createInitialSearchScopeState({
      activeExplorerContainerId: "folder-home",
      route: { containerId: "folder-work", kind: "folder" },
    });
    expect(initialFolder).toEqual({
      containerId: "folder-work",
      includeSubfolders: true,
      includeTrash: false,
      status: "folder",
    });

    const directOnly = transitionSearchScopeState(initialFolder, {
      checked: false,
      type: "set-include-subfolders",
    });
    expect(directOnly).toMatchObject({
      containerId: "folder-work",
      includeSubfolders: false,
      status: "folder",
    });

    const globalState = transitionSearchScopeState(directOnly, {
      type: "select-global",
    });
    expect(globalState).toEqual({
      includeSubfolders: false,
      includeTrash: false,
      lastFolderId: "folder-work",
      status: "global",
    });

    const withTrash = transitionSearchScopeState(globalState, {
      checked: true,
      type: "set-include-trash",
    });
    expect(withTrash).toMatchObject({ includeTrash: true, status: "global" });

    const fromBus = transitionSearchScopeState(withTrash, {
      scope: {
        containerId: "folder-vault",
        includeSubfolders: true,
        kind: "folder",
      },
      type: "apply-bus-scope",
    });
    expect(fromBus).toEqual({
      containerId: "folder-vault",
      includeSubfolders: true,
      includeTrash: true,
      status: "folder",
    });
  });

  test("toggles sort direction appropriately per sort key", () => {
    expect(
      getNextSearchSort({ direction: "asc", key: "relevance" }, "modified"),
    ).toEqual({
      direction: "desc",
      key: "modified",
    });
    expect(
      getNextSearchSort({ direction: "desc", key: "modified" }, "modified"),
    ).toEqual({
      direction: "asc",
      key: "modified",
    });
    expect(
      getNextSearchSort({ direction: "asc", key: "name" }, "relevance"),
    ).toEqual({
      direction: "asc",
      key: "relevance",
    });
  });

  test("checks window coverage strictly against the ready state and matching query token", () => {
    const queryToken = Symbol("budget");
    const searching = transitionSearchQueryState(INITIAL_SEARCH_QUERY_STATE, {
      requestId: 1,
      type: "start",
    });
    expect(
      isSearchQueryWindowCovered({
        limit: 24,
        offset: 0,
        queryToken,
        state: searching,
      }),
    ).toBe(false);

    const readyPartial = transitionSearchQueryState(searching, {
      offset: 0,
      queryToken,
      requestId: 1,
      rows: [SAMPLE_ROW],
      totalCount: 5,
      type: "resolve",
      unhydratedDocumentCount: 0,
    });
    expect(
      isSearchQueryWindowCovered({
        limit: 1,
        offset: 0,
        queryToken,
        state: readyPartial,
      }),
    ).toBe(true);
    expect(
      isSearchQueryWindowCovered({
        limit: 5,
        offset: 0,
        queryToken,
        state: readyPartial,
      }),
    ).toBe(false);
    expect(
      isSearchQueryWindowCovered({
        limit: 1,
        offset: 0,
        queryToken: Symbol("budget"),
        state: readyPartial,
      }),
    ).toBe(false);

    const searchingAgain = transitionSearchQueryState(readyPartial, {
      requestId: 2,
      type: "start",
    });
    expect(
      isSearchQueryWindowCovered({
        limit: 1,
        offset: 0,
        queryToken,
        state: searchingAgain,
      }),
    ).toBe(false);

    const readyEmpty = transitionSearchQueryState(searchingAgain, {
      offset: 0,
      queryToken,
      requestId: 2,
      rows: [],
      totalCount: 0,
      type: "resolve",
      unhydratedDocumentCount: 0,
    });
    expect(
      isSearchQueryWindowCovered({
        limit: 29,
        offset: 0,
        queryToken,
        state: readyEmpty,
      }),
    ).toBe(true);
  });
});
