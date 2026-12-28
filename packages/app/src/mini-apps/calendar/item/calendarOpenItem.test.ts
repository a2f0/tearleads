import { expect, test } from "bun:test";
import type {
  CalendarItemRow,
  DocumentIndexState,
} from "@tearleads/client-sdk";
import {
  type CalendarQueryState,
  INITIAL_CALENDAR_QUERY_STATE,
} from "../model/calendarQueryMachine";
import { type CalendarItemPlace, getCalendarItemPlace } from "../routes";
import { resolveCalendarOpenItem } from "./calendarOpenItem";

const JUNE = { rangeEnd: "2026-06-30", rangeStart: "2026-06-01" };

const WEEKLY: CalendarItemRow = {
  allDay: true,
  calendarColor: null,
  canWrite: false,
  category: "event",
  containerId: "root-1",
  documentId: null,
  documentKind: "calendar",
  documentTitle: "Team",
  endDate: "2026-06-03",
  endTime: null,
  exdates: ["2026-06-17"],
  itemKey: "event:r1",
  localId: "cal-1",
  location: "",
  notes: "",
  repeat: "weekly",
  repeatInterval: 1,
  repeatUntil: null,
  rowId: "r1",
  startDate: "2026-06-03",
  startTime: null,
  timeZone: null,
  title: "Standup",
  updatedAt: "2026-06-01T00:00:00.000Z",
};

const READY: CalendarQueryState = {
  ...INITIAL_CALENDAR_QUERY_STATE,
  items: [WEEKLY],
  loadedRange: JUNE,
  sourcesAuthoritative: true,
  status: "ready",
};

function resolve(
  place: CalendarItemPlace | null,
  queryState: CalendarQueryState = READY,
  indexStatus: DocumentIndexState["status"] = "ready",
) {
  return resolveCalendarOpenItem({
    indexStatus,
    place,
    queryState,
    visibleRange: JUNE,
  });
}

test("an occurrence of a loaded item opens on its own day", () => {
  expect(resolve(null)).toEqual({ status: "closed" });
  expect(resolve(getCalendarItemPlace(WEEKLY, "2026-06-10"))).toEqual({
    item: WEEKLY,
    occurrenceDate: "2026-06-10",
    status: "open",
  });
  // Its item is at hand, so the calendar can stay on the dates it shows.
  expect(resolve(getCalendarItemPlace(WEEKLY, "2026-07-01")).status).toBe(
    "open",
  );
});

test.each<[string, string]>([
  ["a day between its repeats", "2026-06-11"],
  ["a day it was cancelled on", "2026-06-17"],
])("an item is gone on %s", (_name, date) => {
  expect(resolve(getCalendarItemPlace(WEEKLY, date))).toEqual({
    status: "gone",
  });
});

const missing = getCalendarItemPlace(
  { itemKey: "event:r2", localId: "cal-1" },
  "2026-06-10",
);

test("an item on dates not on show waits for the calendar to get there", () => {
  expect(resolve({ ...missing, occurrenceDate: "2026-08-10" })).toEqual({
    status: "other-dates",
  });
});

test.each<[string, CalendarQueryState]>([
  ["loading", { ...READY, status: "loading" }],
  [
    "loading",
    {
      ...READY,
      loadedRange: { rangeEnd: "2026-05-31", rangeStart: "2026-05-01" },
    },
  ],
  ["loading", { ...READY, sourcesAuthoritative: false }],
  ["failed", { ...READY, message: "no luck", status: "error" }],
  ["downloading", { ...READY, unhydratedDocumentCount: 2 }],
  ["gone", READY],
])("an item that is not found is %s", (status, queryState) => {
  expect(resolve(missing, queryState)).toEqual({ status } as ReturnType<
    typeof resolve
  >);
});

test("a missing item is not gone while the index may still find it", () => {
  expect(resolve(missing, READY, "indexing")).toEqual({ status: "loading" });
  expect(resolve(missing, READY, "error")).toEqual({ status: "failed" });
});
