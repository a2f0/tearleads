import { describe, expect, test } from "bun:test";
import {
  type CalendarExpandableItem,
  expandCalendarOccurrences,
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
