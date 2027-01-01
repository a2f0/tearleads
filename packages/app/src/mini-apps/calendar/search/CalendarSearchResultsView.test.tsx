import { afterEach, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { createRef } from "react";
import { CALENDAR_LABELS } from "../labels";
import { CalendarSearchResultsView } from "./CalendarSearchResultsView";
import type { CalendarSearchState } from "./calendarSearchMachine";
import type { CalendarSearchSortMode } from "./calendarSearchViewModel";

afterEach(cleanup);

function makeSearchState(params: {
  displayedTotalCount: number | null;
  effectiveQuery: string;
  settledQuery: string | null;
  status: "searching" | "ready" | "error";
}): CalendarSearchState {
  if (params.status === "error") {
    return {
      message: "Query failed",
      previousItems: [],
      previousQuery: params.settledQuery,
      previousTotalCount: params.displayedTotalCount,
      requestId: 1,
      status: "error",
      unhydratedDocumentCount: 0,
    };
  }
  if (params.status === "ready") {
    return {
      items: [],
      query: params.effectiveQuery,
      requestId: 1,
      status: "ready",
      totalCount: 0,
      unhydratedDocumentCount: 0,
    };
  }
  return {
    previousItems: [],
    previousQuery: params.settledQuery,
    previousTotalCount: params.displayedTotalCount,
    query: params.effectiveQuery,
    requestId: 1,
    status: "searching",
    unhydratedDocumentCount: 0,
  };
}

function renderResults(params: {
  displayedTotalCount: number | null;
  effectiveQuery?: string;
  onSetSortMode?: (mode: CalendarSearchSortMode) => void;
  query?: string;
  settledQuery: string | null;
  status: "searching" | "ready" | "error";
}) {
  const effectiveQuery = params.effectiveQuery ?? "dentist";
  const query = params.query ?? effectiveQuery;
  return render(
    <CalendarSearchResultsView
      dateGroups={[]}
      displayed={{
        displayedTotalCount: params.displayedTotalCount,
        items: [],
        settledQuery: params.settledQuery,
        totalCount: params.displayedTotalCount ?? 0,
      }}
      effectiveQuery={effectiveQuery}
      onFocusSearch={() => false}
      onSelectMatch={() => undefined}
      onSetSortMode={params.onSetSortMode ?? (() => undefined)}
      query={query}
      resolvedMatches={[]}
      resultsContainerRef={createRef<HTMLElement | null>()}
      searchState={makeSearchState({
        displayedTotalCount: params.displayedTotalCount,
        effectiveQuery,
        settledQuery: params.settledQuery,
        status: params.status,
      })}
      sortMode="date"
      sourcesByLocalId={new Map()}
      todayIso="2026-06-10"
    />,
  );
}

test("CalendarSearchResultsView avoids flashing Searching on same-query 0-match sync refresh while still showing Searching on a new query", () => {
  const initial = renderResults({
    displayedTotalCount: null,
    settledQuery: null,
    status: "searching",
  });
  expect(initial.getAllByText(CALENDAR_LABELS.searchSearching).length).toBe(2);
  expect(initial.queryByText(CALENDAR_LABELS.searchEmptyHint)).toBeNull();
  initial.unmount();

  // Same query settled at 0 matches, then background sync refreshes it.
  const settledRefresh = renderResults({
    displayedTotalCount: 0,
    effectiveQuery: "dentist",
    query: "dentist",
    settledQuery: "dentist",
    status: "searching",
  });
  expect(
    settledRefresh.queryByText(CALENDAR_LABELS.searchSearching),
  ).toBeNull();
  expect(
    settledRefresh.getByText(CALENDAR_LABELS.searchEmptyHint),
  ).toBeTruthy();
  expect(
    settledRefresh.getByText(CALENDAR_LABELS.searchNoMatches),
  ).toBeTruthy();
  settledRefresh.unmount();

  // User edits query after a 0-match result: must show Searching while pending/searching.
  const queryChanged = renderResults({
    displayedTotalCount: 0,
    effectiveQuery: "dentist",
    query: "doctor",
    settledQuery: "dentist",
    status: "ready",
  });
  expect(
    queryChanged.getAllByText(CALENDAR_LABELS.searchSearching).length,
  ).toBe(2);
  expect(queryChanged.queryByText(CALENDAR_LABELS.searchEmptyHint)).toBeNull();
  queryChanged.unmount();

  const settledError = renderResults({
    displayedTotalCount: 0,
    settledQuery: "dentist",
    status: "error",
  });
  expect(settledError.getByText("Query failed")).toBeTruthy();
  expect(settledError.queryByText(CALENDAR_LABELS.searchEmptyHint)).toBeNull();
});

test("results are sorted by date until relevance is chosen", () => {
  const chosen: string[] = [];
  const view = renderResults({
    displayedTotalCount: 0,
    onSetSortMode: (mode) => chosen.push(mode),
    settledQuery: "dentist",
    status: "ready",
  });
  const byDate = view.getByRole("button", {
    name: CALENDAR_LABELS.searchSortDate,
  });

  expect(byDate.getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(
    view.getByRole("button", { name: CALENDAR_LABELS.searchSortRelevance }),
  );
  fireEvent.click(byDate);
  expect(chosen).toEqual(["relevance", "date"]);
});
