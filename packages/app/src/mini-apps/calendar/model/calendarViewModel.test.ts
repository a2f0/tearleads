import { describe, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import {
  buildCalendarDayEntries,
  buildCalendarMonthGrid,
  buildTimedBlocksForDay,
  computeCalendarVisibleRange,
  formatCalendarHeading,
  partitionCalendarSources,
  stepCalendarAnchorDate,
} from "./calendarViewModel";

function makeItem(overrides: Partial<CalendarItemRow> = {}): CalendarItemRow {
  return {
    allDay: true,
    calendarColor: "blue",
    canWrite: true,
    category: "event",
    containerId: "root-1",
    documentId: null,
    documentKind: "calendar",
    documentTitle: "Personal",
    endDate: "2026-06-10",
    endTime: null,
    exdates: [],
    itemKey: "event:1",
    localId: "cal-1",
    location: "",
    notes: "",
    repeat: "",
    repeatInterval: 1,
    repeatUntil: null,
    rowId: "1",
    startDate: "2026-06-10",
    startTime: null,
    timeZone: null,
    title: "Dentist",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeSource(
  overrides: Partial<CalendarSourceRow> = {},
): CalendarSourceRow {
  return {
    canWrite: true,
    color: "green",
    containerId: "root-1",
    containerName: "/",
    description: null,
    documentId: null,
    linkedContainerCount: 1,
    localId: "cal-1",
    organizationId: "org-1",
    timeZone: null,
    title: "Personal",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("calendarViewModel", () => {
  test("computes visible ranges and anchor steps across all four views", () => {
    // 2026-06-01 is Monday.
    expect(computeCalendarVisibleRange("month", "2026-06-15", 0)).toEqual({
      rangeEnd: "2026-07-11",
      rangeStart: "2026-05-31",
    });
    expect(computeCalendarVisibleRange("month", "2026-06-15", 1)).toEqual({
      rangeEnd: "2026-07-12",
      rangeStart: "2026-06-01",
    });
    expect(computeCalendarVisibleRange("week", "2026-06-10", 0)).toEqual({
      rangeEnd: "2026-06-13",
      rangeStart: "2026-06-07",
    });
    expect(computeCalendarVisibleRange("day", "2026-06-10", 0)).toEqual({
      rangeEnd: "2026-06-10",
      rangeStart: "2026-06-10",
    });
    expect(computeCalendarVisibleRange("agenda", "2026-06-01", 0)).toEqual({
      rangeEnd: "2026-06-30",
      rangeStart: "2026-06-01",
    });

    expect(stepCalendarAnchorDate("month", "2026-01-31", 1)).toBe("2026-02-01");
    expect(stepCalendarAnchorDate("week", "2026-06-10", -1)).toBe("2026-06-03");
    expect(stepCalendarAnchorDate("day", "2026-06-10", 1)).toBe("2026-06-11");
    expect(stepCalendarAnchorDate("agenda", "2026-06-01", 1)).toBe(
      "2026-07-01",
    );
    expect(formatCalendarHeading("month", "2026-06-15", 0)).toBe("June 2026");
  });

  test("builds 42-cell month grids and expands multi-day, recurring, and overlay items", () => {
    const grid = buildCalendarMonthGrid("2026-06-15", "2026-06-10", 0);
    expect(grid).toHaveLength(42);
    expect(grid.find((cell) => cell.isToday)?.dateIso).toBe("2026-06-10");

    const byDay = buildCalendarDayEntries({
      calendarColorByLocalId: new Map([["cal-1", "green"]]),
      items: [
        makeItem({
          endDate: "2026-06-12",
          itemKey: "event:trip",
          startDate: "2026-06-10",
          title: "Road Trip",
        }),
        makeItem({
          allDay: false,
          endDate: "2026-06-10",
          endTime: "10:30",
          itemKey: "event:standup",
          startDate: "2026-06-10",
          startTime: "09:00",
          title: "Standup",
        }),
        makeItem({
          category: "expiration",
          itemKey: "field:expirationDate",
          localId: "passport-1",
          rowId: null,
          startDate: "2026-06-10",
          endDate: "2026-06-10",
          title: "Passport expires",
        }),
      ],
      rangeEnd: "2026-06-15",
      rangeStart: "2026-06-08",
    });

    const june10 = byDay.get("2026-06-10") ?? [];
    expect(june10.map((entry) => entry.occurrence.item.title)).toEqual([
      "Passport expires",
      "Road Trip",
      "Standup",
    ]);
    expect(june10[0]?.colorCssVar).toBe("var(--calendar-overlay-expiration)");
    expect(june10[1]?.colorCssVar).toBe("var(--calendar-color-green)");
    expect(
      byDay.get("2026-06-12")?.map((e) => e.occurrence.item.title),
    ).toEqual(["Road Trip"]);

    const blocks = buildTimedBlocksForDay(june10, "2026-06-10");
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.topPercent).toBeCloseTo((9 / 24) * 100, 4);
    expect(blocks[0]?.heightPercent).toBeCloseTo((1.5 / 24) * 100, 4);
  });

  test("partitions my calendars vs shared calendars by organization", () => {
    const mine = makeSource({ localId: "mine", organizationId: "org-1" });
    const localOnly = makeSource({ localId: "local", organizationId: "" });
    const shared = makeSource({ localId: "shared", organizationId: "org-2" });

    const partitioned = partitionCalendarSources(
      [mine, localOnly, shared],
      "org-1",
    );
    expect(partitioned.myCalendars.map((c) => c.localId)).toEqual([
      "mine",
      "local",
    ]);
    expect(partitioned.sharedCalendars.map((c) => c.localId)).toEqual([
      "shared",
    ]);
  });
});
