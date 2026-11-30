import { describe, expect, test } from "bun:test";
import type { DocumentSearchResultRow } from "@tearleads/client-sdk";
import {
  getNextSearchSort,
  INITIAL_SEARCH_BACKFILL_STATE,
  INITIAL_SEARCH_QUERY_STATE,
  isSearchQueryWindowCovered,
  readDisplayedSearchResults,
  transitionSearchBackfillState,
  transitionSearchQueryState,
} from "./searchQueryMachine";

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

describe("searchQueryMachine", () => {
  test("ignores stale resolve/fail events from superseded requests", () => {
    let state = transitionSearchQueryState(INITIAL_SEARCH_QUERY_STATE, {
      requestId: 1,
      type: "start",
    });
    expect(state).toMatchObject({
      previousRows: [],
      previousTotalCount: null,
      requestId: 1,
      status: "searching",
    });
    state = transitionSearchQueryState(state, {
      requestId: 2,
      type: "start",
    });
    expect(state).toMatchObject({
      previousTotalCount: null,
      requestId: 2,
      status: "searching",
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
    const cleared = transitionSearchQueryState(failed, {
      type: "clear",
      unhydratedDocumentCount: 2,
    });
    expect(cleared).toEqual({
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
    // An empty result covers every window even if the previous offset was non-zero.
    const readyEmptyOffset = transitionSearchQueryState(searchingAgain, {
      offset: 20,
      queryToken,
      requestId: 2,
      rows: [],
      totalCount: 0,
      type: "resolve",
      unhydratedDocumentCount: 0,
    });
    expect(
      isSearchQueryWindowCovered({
        limit: 24,
        offset: 0,
        queryToken,
        state: readyEmptyOffset,
      }),
    ).toBe(true);

    // Re-searching after a 0-match result preserves previousTotalCount === 0
    // (distinct from null on initial idle searches) across superseded starts and failures.
    const searchingFromEmpty = transitionSearchQueryState(readyEmpty, {
      requestId: 3,
      type: "start",
    });
    expect(searchingFromEmpty).toMatchObject({
      previousRows: [],
      previousTotalCount: 0,
      requestId: 3,
      status: "searching",
    });
    const supersededFromEmpty = transitionSearchQueryState(searchingFromEmpty, {
      requestId: 4,
      type: "start",
    });
    expect(supersededFromEmpty).toMatchObject({
      previousTotalCount: 0,
      requestId: 4,
      status: "searching",
    });
    const failedFromEmpty = transitionSearchQueryState(supersededFromEmpty, {
      message: "SQLite busy",
      requestId: 4,
      type: "fail",
    });
    expect(failedFromEmpty).toMatchObject({
      previousTotalCount: 0,
      status: "error",
    });
    const cleared = transitionSearchQueryState(failedFromEmpty, {
      type: "clear",
      unhydratedDocumentCount: 0,
    });
    expect(
      transitionSearchQueryState(cleared, {
        type: "clear",
        unhydratedDocumentCount: 0,
      }),
    ).toBe(cleared);
  });

  test("keeps the last settled window on screen while a search runs or fails", () => {
    expect(readDisplayedSearchResults(INITIAL_SEARCH_QUERY_STATE)).toEqual({
      displayedTotalCount: null,
      rows: [],
      servedOffset: 0,
      totalCount: 0,
    });

    const ready = transitionSearchQueryState(
      transitionSearchQueryState(INITIAL_SEARCH_QUERY_STATE, {
        requestId: 1,
        type: "start",
      }),
      {
        offset: 0,
        requestId: 1,
        rows: [SAMPLE_ROW],
        totalCount: 1,
        type: "resolve",
        unhydratedDocumentCount: 0,
      },
    );
    const settled = {
      displayedTotalCount: 1,
      rows: [SAMPLE_ROW],
      servedOffset: 0,
      totalCount: 1,
    };
    expect(readDisplayedSearchResults(ready)).toEqual(settled);

    const searching = transitionSearchQueryState(ready, {
      requestId: 2,
      type: "start",
    });
    expect(readDisplayedSearchResults(searching)).toEqual(settled);

    const failed = transitionSearchQueryState(searching, {
      message: "SQLite busy",
      requestId: 2,
      type: "fail",
    });
    expect(readDisplayedSearchResults(failed)).toEqual(settled);
  });
});
