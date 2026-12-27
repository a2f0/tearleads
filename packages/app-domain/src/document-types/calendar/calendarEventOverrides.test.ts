import { describe, expect, test } from "bun:test";
import type { CalendarEventDraft } from "./calendarEventFields";
import {
  buildSingleOccurrenceDraft,
  mergeConcurrentExdates,
  withExcludedOccurrenceDate,
  withoutExcludedOccurrenceDate,
} from "./calendarEventOverrides";
import { expandCalendarOccurrences } from "./calendarRecurrence";

const WEEKLY_SERIES: CalendarEventDraft = {
  allDay: false,
  endDate: "2026-07-03",
  endTime: "10:30",
  exdates: ["2026-07-15"],
  location: "Room 4B",
  notes: "Weekly status",
  repeat: "weekly",
  repeatInterval: 1,
  repeatUntil: "2026-08-05",
  startDate: "2026-07-01",
  startTime: "09:00",
  timeZone: "America/New_York",
  title: "Team Sync",
};

describe("calendarEventOverrides", () => {
  test("buildSingleOccurrenceDraft creates a standalone draft preserving multi-day duration and details", () => {
    const override = buildSingleOccurrenceDraft(WEEKLY_SERIES, "2026-07-08");
    expect(override).toEqual({
      allDay: false,
      endDate: "2026-07-10",
      endTime: "10:30",
      exdates: [],
      location: "Room 4B",
      notes: "Weekly status",
      repeat: "",
      repeatInterval: 1,
      repeatUntil: "",
      startDate: "2026-07-08",
      startTime: "09:00",
      timeZone: "America/New_York",
      title: "Team Sync",
    });

    // Clamps multi-day endDate cleanly at MAX_CALENDAR_ISO_DATE.
    const clamped = buildSingleOccurrenceDraft(WEEKLY_SERIES, "9999-12-30");
    expect(clamped.endDate).toBe("9999-12-31");
  });

  test("withExcludedOccurrenceDate adds sorted unique exdates and ignores non-recurring or invalid dates", () => {
    const updated = withExcludedOccurrenceDate(WEEKLY_SERIES, "2026-07-08");
    expect(updated.exdates).toEqual(["2026-07-08", "2026-07-15"]);

    // Duplicate date is a no-op returning the same reference.
    expect(withExcludedOccurrenceDate(updated, "2026-07-08")).toBe(updated);

    // Invalid date or non-recurring event is a no-op.
    expect(withExcludedOccurrenceDate(WEEKLY_SERIES, "not-a-date")).toBe(
      WEEKLY_SERIES,
    );
    const standalone = { ...WEEKLY_SERIES, exdates: [], repeat: "" as const };
    expect(withExcludedOccurrenceDate(standalone, "2026-07-08")).toBe(
      standalone,
    );
  });

  test("withoutExcludedOccurrenceDate removes only the chosen excluded date", () => {
    const twoExcluded = withExcludedOccurrenceDate(WEEKLY_SERIES, "2026-07-08");
    const restored = withoutExcludedOccurrenceDate(twoExcluded, "2026-07-15");
    expect(restored.exdates).toEqual(["2026-07-08"]);
    expect(withoutExcludedOccurrenceDate(restored, "2026-07-22")).toBe(
      restored,
    );
  });

  test("mergeConcurrentExdates preserves peer exclusions while applying local restores", () => {
    expect(
      mergeConcurrentExdates(
        ["2026-07-02", "2026-07-03"],
        ["2026-07-02"],
        ["2026-07-02", "2026-07-03", "2026-07-05"],
      ),
    ).toEqual(["2026-07-02", "2026-07-05"]);

    // Untouched exdates preserve concurrent additions and removals verbatim.
    expect(
      mergeConcurrentExdates(
        ["2026-07-02"],
        ["2026-07-02"],
        ["2026-07-02", "2026-07-09"],
      ),
    ).toEqual(["2026-07-02", "2026-07-09"]);
  });

  test("excluding an occurrence and expanding the override replaces only that date in calendar expansion", () => {
    const updatedSeries = withExcludedOccurrenceDate(
      WEEKLY_SERIES,
      "2026-07-08",
    );
    const movedOverride: CalendarEventDraft = {
      ...buildSingleOccurrenceDraft(WEEKLY_SERIES, "2026-07-08"),
      endDate: "2026-07-11",
      startDate: "2026-07-09",
      title: "Team Sync (Moved)",
    };

    const seriesOccurrences = expandCalendarOccurrences(
      {
        ...updatedSeries,
        endTime: updatedSeries.endTime || null,
        repeatUntil: updatedSeries.repeatUntil || null,
        startTime: updatedSeries.startTime || null,
      },
      "2026-07-01",
      "2026-07-31",
      "series",
    );
    expect(seriesOccurrences.map((occ) => occ.occurrenceDate)).toEqual([
      "2026-07-01",
      "2026-07-22",
      "2026-07-29",
    ]);

    const overrideOccurrences = expandCalendarOccurrences(
      {
        ...movedOverride,
        endTime: movedOverride.endTime || null,
        repeatUntil: null,
        startTime: movedOverride.startTime || null,
      },
      "2026-07-01",
      "2026-07-31",
      "override",
    );
    expect(overrideOccurrences.map((occ) => occ.occurrenceDate)).toEqual([
      "2026-07-09",
    ]);
    expect(overrideOccurrences[0]?.endDate).toBe("2026-07-11");
  });
});
