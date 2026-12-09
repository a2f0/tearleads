import { describe, expect, test } from "bun:test";
import type { CalendarSearchResultRow } from "@tearleads/client-sdk";
import {
  INITIAL_CALENDAR_SEARCH_STATE,
  readDisplayedCalendarSearchResults,
  transitionCalendarSearchState,
} from "./calendarSearchMachine";
import {
  groupCalendarSearchMatchesByDate,
  resolveCalendarSearchMatches,
} from "./calendarSearchViewModel";

function makeSearchRow(
  overrides: Partial<CalendarSearchResultRow> = {},
): CalendarSearchResultRow {
  const title = overrides.title ?? "Sample Event";
  const location = overrides.location ?? "";
  return {
    allDay: true,
    calendarColor: "blue",
    canWrite: true,
    category: "event",
    containerId: "folder-1",
    documentId: "doc-1",
    documentKind: "calendar",
    documentTitle: "Personal",
    endDate: overrides.startDate ?? "2026-06-15",
    endTime: null,
    exdates: [],
    itemKey: "event:e1",
    localId: "cal-1",
    location,
    locationSegments: location ? [{ highlighted: false, text: location }] : [],
    matchSource: "word",
    notes: "",
    notesSnippet: null,
    repeat: "",
    repeatInterval: 1,
    repeatUntil: null,
    rowId: "e1",
    startDate: "2026-06-15",
    startTime: null,
    timeZone: null,
    title,
    titleSegments: [{ highlighted: true, text: title }],
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("calendarSearchMachine", () => {
  test("preserves prior results while refining and ignores stale async completions", () => {
    const firstRow = makeSearchRow({ itemKey: "event:1", title: "Alpha" });
    const secondRow = makeSearchRow({ itemKey: "event:2", title: "Alpine" });

    let state = transitionCalendarSearchState(INITIAL_CALENDAR_SEARCH_STATE, {
      query: "alp",
      requestId: 1,
      type: "start",
    });
    expect(state.status).toBe("searching");
    expect(readDisplayedCalendarSearchResults(state)).toEqual({
      displayedTotalCount: null,
      items: [],
      settledQuery: null,
      totalCount: 0,
    });

    state = transitionCalendarSearchState(state, {
      items: [firstRow],
      requestId: 1,
      totalCount: 1,
      type: "resolve",
      unhydratedDocumentCount: 0,
    });
    expect(state.status).toBe("ready");

    // Start request 2: previous settled results stay displayed while searching.
    state = transitionCalendarSearchState(state, {
      query: "alpi",
      requestId: 2,
      type: "start",
    });
    expect(state.status).toBe("searching");
    expect(readDisplayedCalendarSearchResults(state).items).toEqual([firstRow]);
    expect(readDisplayedCalendarSearchResults(state).settledQuery).toBe("alp");

    // Start request 3 before request 2 finishes.
    state = transitionCalendarSearchState(state, {
      query: "alpine",
      requestId: 3,
      type: "start",
    });

    // Late resolution or failure from request 2 is ignored.
    const afterStaleResolve = transitionCalendarSearchState(state, {
      items: [firstRow],
      requestId: 2,
      totalCount: 1,
      type: "resolve",
      unhydratedDocumentCount: 0,
    });
    expect(afterStaleResolve).toBe(state);

    const afterStaleFail = transitionCalendarSearchState(state, {
      message: "stale error",
      requestId: 2,
      type: "fail",
    });
    expect(afterStaleFail).toBe(state);

    // Request 3 settles cleanly.
    state = transitionCalendarSearchState(state, {
      items: [secondRow],
      requestId: 3,
      totalCount: 1,
      type: "resolve",
      unhydratedDocumentCount: 2,
    });
    expect(state.status).toBe("ready");
    expect(readDisplayedCalendarSearchResults(state)).toEqual({
      displayedTotalCount: 1,
      items: [secondRow],
      settledQuery: "alpine",
      totalCount: 1,
    });

    // Clearing resets back to idle and ignores late completions.
    state = transitionCalendarSearchState(state, { type: "clear" });
    expect(state).toEqual(INITIAL_CALENDAR_SEARCH_STATE);
  });
});

describe("groupCalendarSearchMatchesByDate", () => {
  test("groups upcoming/today ascending first, then past descending, and sorts within a day like Agenda", () => {
    const todayIso = "2026-06-15";
    const rows = [
      makeSearchRow({
        allDay: false,
        itemKey: "event:past-old",
        startDate: "2026-01-10",
        startTime: "09:00",
        title: "Old Past",
      }),
      makeSearchRow({
        allDay: false,
        itemKey: "event:future-late",
        startDate: "2026-08-01",
        startTime: "10:00",
        title: "Future Later",
      }),
      makeSearchRow({
        allDay: false,
        itemKey: "event:today-timed-pm",
        startDate: todayIso,
        startTime: "14:00",
        title: "Afternoon Sync",
      }),
      makeSearchRow({
        allDay: true,
        itemKey: "event:today-allday",
        startDate: todayIso,
        title: "All-Day Summit",
      }),
      makeSearchRow({
        allDay: false,
        itemKey: "event:today-timed-am",
        startDate: todayIso,
        startTime: "09:00",
        title: "Morning Sync",
      }),
      makeSearchRow({
        allDay: false,
        itemKey: "event:past-recent",
        startDate: "2026-06-10",
        startTime: "11:00",
        title: "Recent Past",
      }),
      makeSearchRow({
        allDay: true,
        itemKey: "event:future-soon",
        startDate: "2026-06-20",
        title: "Future Soon",
      }),
    ];

    const matches = resolveCalendarSearchMatches({
      calendarColorByLocalId: new Map([["cal-1", "blue"]]),
      items: rows,
      todayIso,
    });
    const groups = groupCalendarSearchMatchesByDate(matches, todayIso);

    expect(groups.map((group) => group.dateIso)).toEqual([
      "2026-06-15",
      "2026-06-20",
      "2026-08-01",
      "2026-06-10",
      "2026-01-10",
    ]);
    expect(groups[0]?.isToday).toBe(true);
    expect(groups[0]?.isPast).toBe(false);
    expect(groups[3]?.isPast).toBe(true);

    // Within today: all-day first, then 09:00, then 14:00.
    expect(groups[0]?.matches.map((match) => match.row.title)).toEqual([
      "All-Day Summit",
      "Morning Sync",
      "Afternoon Sync",
    ]);

    // An in-progress multi-day event (started before today, ends tomorrow)
    // is grouped under today (not muted as past).
    const ongoing = resolveCalendarSearchMatches({
      calendarColorByLocalId: new Map([["cal-1", "blue"]]),
      items: [
        makeSearchRow({
          allDay: true,
          endDate: "2026-06-16",
          itemKey: "event:ongoing",
          startDate: "2026-06-14",
          title: "Ongoing Conference",
        }),
      ],
      todayIso,
    });
    const ongoingGroups = groupCalendarSearchMatchesByDate(ongoing, todayIso);
    expect(ongoingGroups).toHaveLength(1);
    expect(ongoingGroups[0]?.dateIso).toBe(todayIso);
    expect(ongoingGroups[0]?.isToday).toBe(true);
    expect(ongoingGroups[0]?.isPast).toBe(false);
  });
});
