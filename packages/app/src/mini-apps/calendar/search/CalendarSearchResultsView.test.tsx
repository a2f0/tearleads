import { afterEach, expect, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { createRef } from "react";
import { CALENDAR_LABELS } from "../labels";
import { CalendarSearchResultsView } from "./CalendarSearchResultsView";
import type { CalendarSearchState } from "./calendarSearchMachine";

afterEach(cleanup);

function makeSearchState(params: {
  displayedTotalCount: number | null;
  status: "searching" | "ready" | "error";
}): CalendarSearchState {
  if (params.status === "error") {
    return {
      message: "Query failed",
      previousItems: [],
      previousTotalCount: params.displayedTotalCount,
      requestId: 1,
      status: "error",
      unhydratedDocumentCount: 0,
    };
  }
  if (params.status === "ready") {
    return {
      items: [],
      requestId: 1,
      status: "ready",
      totalCount: 0,
      unhydratedDocumentCount: 0,
    };
  }
  return {
    previousItems: [],
    previousTotalCount: params.displayedTotalCount,
    requestId: 1,
    status: "searching",
    unhydratedDocumentCount: 0,
  };
}

function renderResults(params: {
  displayedTotalCount: number | null;
  status: "searching" | "ready" | "error";
}) {
  return render(
    <CalendarSearchResultsView
      dateGroups={[]}
      displayed={{
        displayedTotalCount: params.displayedTotalCount,
        items: [],
        totalCount: params.displayedTotalCount ?? 0,
      }}
      effectiveQuery="dentist"
      onFocusSearch={() => false}
      onSelectMatch={() => undefined}
      onSetSortMode={() => undefined}
      query="dentist"
      resolvedMatches={[]}
      resultsContainerRef={createRef<HTMLElement | null>()}
      searchState={makeSearchState(params)}
      sortMode="date"
      sourcesByLocalId={new Map()}
      todayIso="2026-06-10"
    />,
  );
}

test("CalendarSearchResultsView shows Searching on initial empty load, not on settled 0-match sync refresh", () => {
  const initial = renderResults({
    displayedTotalCount: null,
    status: "searching",
  });
  expect(initial.getAllByText(CALENDAR_LABELS.searchSearching).length).toBe(2);
  expect(initial.queryByText(CALENDAR_LABELS.searchEmptyHint)).toBeNull();
  initial.unmount();

  const settledRefresh = renderResults({
    displayedTotalCount: 0,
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

  const settledError = renderResults({
    displayedTotalCount: 0,
    status: "error",
  });
  expect(settledError.getByText("Query failed")).toBeTruthy();
  expect(settledError.queryByText(CALENDAR_LABELS.searchEmptyHint)).toBeNull();
});
