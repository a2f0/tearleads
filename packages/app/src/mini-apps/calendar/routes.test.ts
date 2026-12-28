import { expect, test } from "bun:test";
import {
  type CalendarRoute,
  DEFAULT_CALENDAR_ROUTE,
  formatCalendarRouteSegments,
  getCalendarItemPlace,
  parseCalendarRouteSegments,
} from "./routes";

test("a path names one occurrence of an item", () => {
  const route: CalendarRoute = {
    place: getCalendarItemPlace(
      { itemKey: "event:r1", localId: "cal-1" },
      "2026-06-10",
    ),
    view: "item",
  };
  const path = ["items", "cal-1", "event:r1", "2026-06-10"];
  expect(formatCalendarRouteSegments(route)).toEqual(path);
  expect(parseCalendarRouteSegments(path)).toEqual(route);
});

test.each<[string, ReadonlyArray<string>]>([
  ["nothing", []],
  ["a calendar to reveal", ["calendars", "cal-1"]],
  ["an item without a day", ["items", "cal-1", "event:r1"]],
  ["a day that is no date", ["items", "cal-1", "event:r1", "today"]],
  ["a day no month has", ["items", "cal-1", "event:r1", "2026-02-30"]],
  ["a month no year has", ["items", "cal-1", "event:r1", "2026-13-01"]],
  ["a day before the first", ["items", "cal-1", "event:r1", "0000-06-10"]],
  ["more after the day", ["items", "cal-1", "event:r1", "2026-06-10", "x"]],
])("a path with %s shows the calendar", (_name, path) => {
  expect(parseCalendarRouteSegments(path)).toEqual(DEFAULT_CALENDAR_ROUTE);
});

test("the calendar has no path of its own", () => {
  expect(formatCalendarRouteSegments(DEFAULT_CALENDAR_ROUTE)).toEqual([]);
});
