import { describe, expect, test } from "bun:test";
import {
  addMonthsAnchoredIso,
  type CalendarExpandableItem,
  endOfWeekIso,
  expandCalendarOccurrences,
  resolveRepresentativeOccurrence,
  startOfWeekIso,
} from "./calendarRecurrence";

function makeItem(
  overrides: Partial<CalendarExpandableItem> = {},
): CalendarExpandableItem {
  return {
    allDay: true,
    endDate: "2026-06-10",
    endTime: null,
    exdates: [],
    repeat: "",
    repeatInterval: 1,
    repeatUntil: null,
    startDate: "2026-06-10",
    startTime: null,
    ...overrides,
  };
}

describe("expandCalendarOccurrences", () => {
  test("returns a single overlapping one-off event and skips non-overlapping ranges", () => {
    const item = makeItem({ endDate: "2026-06-12", startDate: "2026-06-10" });
    expect(
      expandCalendarOccurrences(item, "2026-06-01", "2026-06-09", "e1"),
    ).toEqual([]);
    expect(
      expandCalendarOccurrences(item, "2026-06-12", "2026-06-20", "e1"),
    ).toHaveLength(1);
    expect(
      expandCalendarOccurrences(item, "2026-06-13", "2026-06-20", "e1"),
    ).toEqual([]);
  });

  test("expands daily, weekdays, and weekly series with intervals, repeatUntil, and exdates", () => {
    const daily = makeItem({
      endDate: "2026-06-01",
      exdates: ["2026-06-05"],
      repeat: "daily",
      repeatInterval: 2,
      repeatUntil: "2026-06-07",
      startDate: "2026-06-01",
    });
    expect(
      expandCalendarOccurrences(daily, "2026-06-01", "2026-06-30", "d").map(
        (occ) => occ.occurrenceDate,
      ),
    ).toEqual(["2026-06-01", "2026-06-03", "2026-06-07"]);

    // 2026-06-05 is Friday; 06/07 are Sat/Sun; 08 is Monday.
    const weekdays = makeItem({
      endDate: "2026-06-05",
      repeat: "weekdays",
      startDate: "2026-06-05",
    });
    expect(
      expandCalendarOccurrences(weekdays, "2026-06-05", "2026-06-10", "w").map(
        (occ) => occ.occurrenceDate,
      ),
    ).toEqual(["2026-06-05", "2026-06-08", "2026-06-09", "2026-06-10"]);

    // A weekdays series anchored on Saturday (2026-06-06) starts on Monday.
    const weekendAnchored = makeItem({
      endDate: "2026-06-06",
      repeat: "weekdays",
      startDate: "2026-06-06",
    });
    expect(
      expandCalendarOccurrences(
        weekendAnchored,
        "2026-06-05",
        "2026-06-10",
        "wa",
      ).map((occ) => occ.occurrenceDate),
    ).toEqual(["2026-06-08", "2026-06-09", "2026-06-10"]);

    // Passing limit=1 stops immediately after the first occurrence.
    expect(
      expandCalendarOccurrences(daily, "2026-06-01", "2026-06-30", "d1", 1).map(
        (occ) => occ.occurrenceDate,
      ),
    ).toEqual(["2026-06-01"]);

    const weekly = makeItem({
      endDate: "2026-01-01",
      repeat: "weekly",
      repeatInterval: 2,
      startDate: "2026-01-01",
    });
    expect(
      expandCalendarOccurrences(weekly, "2026-06-01", "2026-06-30", "wk").map(
        (occ) => occ.occurrenceDate,
      ),
    ).toEqual(["2026-06-04", "2026-06-18"]);
  });

  test("preserves anchor day for monthly clamping and yearly leap-day clamping across decades", () => {
    const monthly = makeItem({
      endDate: "2026-01-31",
      repeat: "monthly",
      startDate: "2026-01-31",
    });
    expect(
      expandCalendarOccurrences(monthly, "2026-01-01", "2026-05-31", "m").map(
        (occ) => occ.occurrenceDate,
      ),
    ).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
      "2026-04-30",
      "2026-05-31",
    ]);

    const leapBirthday = makeItem({
      endDate: "1924-02-29",
      repeat: "yearly",
      startDate: "1924-02-29",
    });
    expect(
      expandCalendarOccurrences(
        leapBirthday,
        "2026-01-01",
        "2028-12-31",
        "bday",
      ).map((occ) => occ.occurrenceDate),
    ).toEqual(["2026-02-28", "2027-02-28", "2028-02-29"]);
  });

  test("includes multi-day recurring occurrences that start before rangeStart and span into the window", () => {
    const trip = makeItem({
      endDate: "2026-05-03",
      repeat: "monthly",
      startDate: "2026-04-30",
    });
    const occs = expandCalendarOccurrences(
      trip,
      "2026-06-01",
      "2026-06-10",
      "trip",
    );
    expect(occs).toHaveLength(1);
    expect(occs[0]?.startDate).toBe("2026-05-30");
    expect(occs[0]?.endDate).toBe("2026-06-02");
  });

  test("returns empty for invalid dates or inverted ranges", () => {
    const bad = makeItem({ startDate: "not-a-date" });
    expect(
      expandCalendarOccurrences(bad, "2026-06-01", "2026-06-30", "bad"),
    ).toEqual([]);
    expect(
      expandCalendarOccurrences(makeItem(), "2026-06-15", "2026-06-01", "inv"),
    ).toEqual([]);
  });
});

describe("resolveRepresentativeOccurrence", () => {
  test("returns the item's own dates for non-recurring items", () => {
    const pastOneOff = makeItem({
      endDate: "2024-03-12",
      startDate: "2024-03-10",
    });
    const resolved = resolveRepresentativeOccurrence(
      pastOneOff,
      "2026-06-15",
      "cal:e1",
    );
    expect(resolved.occurrenceDate).toBe("2024-03-10");
    expect(resolved.endDate).toBe("2024-03-12");
    expect(resolved.occurrenceKey).toBe("cal:e1:2024-03-10");
  });

  test("returns the next upcoming occurrence on or after todayIso for active recurring series", () => {
    // Weekly series starting 2025-01-01 (Wednesday); next Wednesday on/after 2026-06-15 (Monday) is 2026-06-17.
    const weekly = makeItem({
      endDate: "2025-01-01",
      repeat: "weekly",
      startDate: "2025-01-01",
    });
    expect(
      resolveRepresentativeOccurrence(weekly, "2026-06-15", "w").occurrenceDate,
    ).toBe("2026-06-17");

    // When today itself is an occurrence, returns today.
    expect(
      resolveRepresentativeOccurrence(weekly, "2026-06-17", "w").occurrenceDate,
    ).toBe("2026-06-17");

    // Future series returns its first occurrence.
    const future = makeItem({
      endDate: "2027-01-10",
      repeat: "monthly",
      startDate: "2027-01-10",
    });
    expect(
      resolveRepresentativeOccurrence(future, "2026-06-15", "f").occurrenceDate,
    ).toBe("2027-01-10");
  });

  test("skips excluded todayIso via exdates and falls back to last past occurrence when repeatUntil is reached", () => {
    const dailySkippedToday = makeItem({
      endDate: "2026-06-10",
      exdates: ["2026-06-15"],
      repeat: "daily",
      startDate: "2026-06-10",
    });
    expect(
      resolveRepresentativeOccurrence(dailySkippedToday, "2026-06-15", "d")
        .occurrenceDate,
    ).toBe("2026-06-16");

    // If today is both repeatUntil and excluded, resolve to the last non-excluded past occurrence.
    const endedOnExcludedToday = makeItem({
      endDate: "2026-06-10",
      exdates: ["2026-06-15"],
      repeat: "daily",
      repeatUntil: "2026-06-15",
      startDate: "2026-06-10",
    });
    expect(
      resolveRepresentativeOccurrence(endedOnExcludedToday, "2026-06-15", "e")
        .occurrenceDate,
    ).toBe("2026-06-14");
  });

  test("resolves the true final occurrence for ended daily and weekday series with >500 historical occurrences", () => {
    // 2020-01-01 to 2024-06-15 is 1,628 daily occurrences (> MAX_OCCURRENCES_PER_ITEM = 500).
    const longDaily = makeItem({
      endDate: "2020-01-01",
      repeat: "daily",
      repeatUntil: "2024-06-15",
      startDate: "2020-01-01",
    });
    expect(
      resolveRepresentativeOccurrence(longDaily, "2026-12-01", "ld")
        .occurrenceDate,
    ).toBe("2024-06-15");

    // 2020-01-01 to 2024-06-15 (Saturday) has ~1,163 weekday occurrences; final weekday is Friday 2024-06-14.
    const longWeekdays = makeItem({
      endDate: "2020-01-01",
      repeat: "weekdays",
      repeatUntil: "2024-06-15",
      startDate: "2020-01-01",
    });
    expect(
      resolveRepresentativeOccurrence(longWeekdays, "2026-12-01", "lw")
        .occurrenceDate,
    ).toBe("2024-06-14");

    // Exdate on the final occurrence steps back to Thursday 2024-06-13.
    const longWeekdaysFinalExcluded = makeItem({
      endDate: "2020-01-01",
      exdates: ["2024-06-14"],
      repeat: "weekdays",
      repeatUntil: "2024-06-15",
      startDate: "2020-01-01",
    });
    expect(
      resolveRepresentativeOccurrence(
        longWeekdaysFinalExcluded,
        "2026-12-01",
        "lwe",
      ).occurrenceDate,
    ).toBe("2024-06-13");
  });

  test("returns the active in-progress occurrence for a multi-day recurring series", () => {
    const weeklySprint = makeItem({
      endDate: "2026-06-16",
      repeat: "weekly",
      startDate: "2026-06-14",
    });
    const resolved = resolveRepresentativeOccurrence(
      weeklySprint,
      "2026-06-15",
      "sprint",
    );
    expect(resolved.occurrenceDate).toBe("2026-06-14");
    expect(resolved.endDate).toBe("2026-06-16");
  });

  test("falls back cleanly to item.startDate when every candidate occurrence is excluded by exdates", () => {
    const fullyExcluded = makeItem({
      endDate: "2026-06-01",
      exdates: ["2026-06-01", "2026-06-02", "2026-06-03"],
      repeat: "daily",
      repeatUntil: "2026-06-03",
      startDate: "2026-06-01",
    });
    expect(
      resolveRepresentativeOccurrence(fullyExcluded, "2026-06-15", "all-ex")
        .occurrenceDate,
    ).toBe("2026-06-01");
  });
});

describe("calendarRecurrence date helpers", () => {
  test("startOfWeekIso and endOfWeekIso handle Sunday and Monday week starts, including Sunday under weekStartsOn=1", () => {
    // 2026-06-14 is Sunday; 2026-06-15 is Monday; 2026-06-20 is Saturday.
    expect(startOfWeekIso("2026-06-14", 0)).toBe("2026-06-14");
    expect(endOfWeekIso("2026-06-14", 0)).toBe("2026-06-20");

    expect(startOfWeekIso("2026-06-14", 1)).toBe("2026-06-08");
    expect(endOfWeekIso("2026-06-14", 1)).toBe("2026-06-14");

    expect(startOfWeekIso("2026-06-15", 1)).toBe("2026-06-15");
    expect(endOfWeekIso("2026-06-15", 1)).toBe("2026-06-21");

    expect(startOfWeekIso("2026-06-17", 0)).toBe("2026-06-14");
    expect(endOfWeekIso("2026-06-17", 0)).toBe("2026-06-20");
    expect(startOfWeekIso("2026-06-17", 1)).toBe("2026-06-15");
    expect(endOfWeekIso("2026-06-17", 1)).toBe("2026-06-21");
  });

  test("addMonthsAnchoredIso preserves anchor day with month-end clamping, negative deltas, and leap years", () => {
    expect(addMonthsAnchoredIso("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonthsAnchoredIso("2026-01-31", 2)).toBe("2026-03-31");
    expect(addMonthsAnchoredIso("2026-01-31", 3)).toBe("2026-04-30");
    expect(addMonthsAnchoredIso("2026-03-31", -1)).toBe("2026-02-28");
    expect(addMonthsAnchoredIso("2024-01-31", 1)).toBe("2024-02-29");
    expect(addMonthsAnchoredIso("2024-02-29", 12)).toBe("2025-02-28");
    expect(addMonthsAnchoredIso("2024-02-29", 48)).toBe("2028-02-29");
    expect(addMonthsAnchoredIso("2024-02-29", -12)).toBe("2023-02-28");
  });
});
