import { describe, expect, test } from "bun:test";
import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import { stepCalendarAnchorDate } from "./calendarAgendaMachine";
import {
  buildCalendarAgendaDays,
  buildCalendarAgendaModel,
} from "./calendarAgendaModel";
import {
  buildCalendarDayEntries,
  buildCalendarMonthGrid,
  buildTimedBlocksForDay,
  computeCalendarVisibleRange,
  formatCalendarHeading,
  partitionCalendarSources,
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
      rangeEnd: "9999-12-31",
      rangeStart: "0001-01-01",
    });

    expect(stepCalendarAnchorDate("month", "2026-01-31", 1)).toBe("2026-02-01");
    expect(stepCalendarAnchorDate("week", "2026-06-10", -1)).toBe("2026-06-03");
    expect(stepCalendarAnchorDate("day", "2026-06-10", 1)).toBe("2026-06-11");
    expect(stepCalendarAnchorDate("agenda", "2026-06-15", 1)).toBe(
      "2026-07-15",
    );
    expect(stepCalendarAnchorDate("agenda", "2026-06-15", -1)).toBe(
      "2026-05-15",
    );
    expect(formatCalendarHeading("month", "2026-06-15", 0)).toBe("June 2026");
    expect(formatCalendarHeading("agenda", "2026-12-01", 0)).toBe(
      "December 2026",
    );
  });

  test("builds agenda day groups sorted chronologically and always includes Today when in range", () => {
    const byDay = buildCalendarDayEntries({
      calendarColorByLocalId: new Map([["cal-1", "blue"]]),
      items: [
        makeItem({
          endDate: "2026-11-20",
          itemKey: "event:past",
          startDate: "2026-11-20",
          title: "Past Retro",
        }),
        makeItem({
          endDate: "2026-12-18",
          itemKey: "event:future",
          startDate: "2026-12-18",
          title: "Future Planning",
        }),
      ],
      rangeEnd: "2027-01-31",
      rangeStart: "2026-11-01",
    });

    const groups = buildCalendarAgendaDays({
      entriesByDay: byDay,
      rangeEnd: "2027-01-31",
      rangeStart: "2026-11-01",
      todayIso: "2026-12-01",
    });
    expect(
      groups.map((g) => ({
        dateIso: g.dateIso,
        count: g.entries.length,
        isToday: g.isToday,
      })),
    ).toEqual([
      { count: 1, dateIso: "2026-11-20", isToday: false },
      { count: 0, dateIso: "2026-12-01", isToday: true },
      { count: 1, dateIso: "2026-12-18", isToday: false },
    ]);

    // Outside Today's range, Today is not fabricated into distant windows.
    const distant = buildCalendarAgendaDays({
      entriesByDay: new Map(),
      rangeEnd: "2028-06-30",
      rangeStart: "2028-06-01",
      todayIso: "2026-12-01",
    });
    expect(distant).toEqual([]);

    // buildCalendarAgendaModel includes ALL one-off events across distant years
    // and slices recurring series right up to the farthest finite item.
    const model = buildCalendarAgendaModel({
      calendarColorByLocalId: new Map([["cal-1", "blue"]]),
      horizonEnd: "2027-12-01",
      horizonStart: "2025-12-01",
      items: [
        makeItem({
          endDate: "2018-04-02",
          itemKey: "event:2018",
          startDate: "2018-04-02",
          title: "Archive Launch",
        }),
        makeItem({
          category: "expiration",
          endDate: "2035-09-14",
          itemKey: "field:expirationDate",
          localId: "passport-1",
          startDate: "2035-09-14",
          title: "Passport expires",
        }),
        makeItem({
          category: "birthday",
          endDate: "1985-05-10",
          itemKey: "field:birthDate",
          localId: "contact-1",
          repeat: "yearly",
          startDate: "1985-05-10",
          title: "Alex Birthday",
        }),
      ],
      todayIso: "2026-12-01",
    });
    expect(model.entriesByDay.has("2018-04-02")).toBe(true);
    expect(model.entriesByDay.has("2035-09-14")).toBe(true);
    // Yearly birthday expanded across the full 2018..2035 span automatically:
    expect(model.entriesByDay.has("2019-05-10")).toBe(true);
    expect(model.entriesByDay.has("2034-05-10")).toBe(true);
    // And since Alex Birthday started in 1985 (< 2018) with no repeatUntil, both directions can still extend:
    expect(model.canExtendBackward).toBe(true);
    expect(model.canExtendForward).toBe(true);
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
    expect(blocks[0]?.columnIndex).toBe(0);
    expect(blocks[0]?.columnCount).toBe(1);
  });

  test("assigns side-by-side columns to overlapping timed events without affecting non-overlapping clusters", () => {
    const byDay = buildCalendarDayEntries({
      calendarColorByLocalId: new Map([["cal-1", "blue"]]),
      items: [
        makeItem({
          allDay: false,
          endTime: "10:30",
          itemKey: "event:a",
          startTime: "09:00",
          title: "Design Review",
        }),
        makeItem({
          allDay: false,
          endTime: "11:00",
          itemKey: "event:b",
          startTime: "09:30",
          title: "1:1 Sync",
        }),
        makeItem({
          allDay: false,
          endTime: "10:00",
          itemKey: "event:c",
          startTime: "09:15",
          title: "Quick Check-in",
        }),
        makeItem({
          allDay: false,
          endTime: "15:00",
          itemKey: "event:d",
          startTime: "14:00",
          title: "Solo Afternoon",
        }),
      ],
      rangeEnd: "2026-06-10",
      rangeStart: "2026-06-10",
    });

    const blocks = buildTimedBlocksForDay(
      byDay.get("2026-06-10") ?? [],
      "2026-06-10",
    );
    const byTitle = new Map(
      blocks.map((block) => [block.entry.occurrence.item.title, block]),
    );
    const overlapping = [
      byTitle.get("Design Review"),
      byTitle.get("1:1 Sync"),
      byTitle.get("Quick Check-in"),
    ];
    expect(overlapping.map((b) => b?.columnCount)).toEqual([3, 3, 3]);
    expect(new Set(overlapping.map((b) => b?.columnIndex))).toEqual(
      new Set([0, 1, 2]),
    );
    expect(byTitle.get("Solo Afternoon")?.columnCount).toBe(1);
    expect(byTitle.get("Solo Afternoon")?.columnIndex).toBe(0);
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
