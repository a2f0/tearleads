import { describe, expect, test } from "bun:test";
import { addDaysIso } from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import type { CalendarItemRow } from "@tearleads/client-sdk";
import {
  AGENDA_FUTURE_ACTIVE_DAYS,
  AGENDA_PAST_ACTIVE_DAYS,
  buildCalendarAgendaModel,
  pickShiftedWindowCenterDate,
} from "./calendarAgendaModel";

const MAX_ACTIVE_DAYS = AGENDA_PAST_ACTIVE_DAYS + 1 + AGENDA_FUTURE_ACTIVE_DAYS;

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
    startDate: "2020-01-01",
    startTime: null,
    timeZone: null,
    title: "Series",
    updatedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("calendarAgendaModel", () => {
  test("expands weekly, weekdays, and monthly series backward and forward with repeatInterval > 1 and zero gaps", () => {
    const colorMap = new Map([["cal-1", "blue"]]);

    // Biweekly (weekly, repeatInterval: 2) from Wednesday 2020-01-01 (> 180 past occurrences).
    const biweekly = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "2020-01-01",
          itemKey: "event:biweekly",
          repeat: "weekly",
          repeatInterval: 2,
          startDate: "2020-01-01",
          title: "Biweekly Sync",
        }),
      ],
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(biweekly.days).toHaveLength(MAX_ACTIVE_DAYS);
    expect(biweekly.hasEarlierDays).toBe(true);
    expect(biweekly.hasLaterDays).toBe(true);
    // Consecutive non-Today active days must each be 14 days apart with zero gaps.
    const biweeklyEventDates = biweekly.days
      .filter((d) => d.entries.length > 0)
      .map((d) => d.dateIso);
    for (let i = 1; i < biweeklyEventDates.length; i += 1) {
      const prev = biweeklyEventDates[i - 1] ?? "";
      expect(addDaysIso(prev, 14)).toBe(biweeklyEventDates[i] ?? "");
    }

    // Every-2nd-weekday (weekdays, repeatInterval: 2) from 2025-01-06.
    const weekdays = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "2025-01-06",
          itemKey: "event:weekdays",
          repeat: "weekdays",
          repeatInterval: 2,
          startDate: "2025-01-06",
          title: "Weekday Check-in",
        }),
      ],
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(weekdays.days.length).toBeLessThanOrEqual(MAX_ACTIVE_DAYS);
    expect(weekdays.hasEarlierDays).toBe(true);
    expect(weekdays.hasLaterDays).toBe(true);
    for (const day of weekdays.days) {
      if (day.entries.length === 0) continue;
      const utcDay = new Date(`${day.dateIso}T00:00:00Z`).getUTCDay();
      expect(utcDay >= 1 && utcDay <= 5).toBe(true);
    }

    // Quarterly (monthly, repeatInterval: 3) anchored on Jan 31 from 2000-01-31 (> 100 past occurrences).
    const quarterly = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "2000-01-31",
          itemKey: "event:quarterly",
          repeat: "monthly",
          repeatInterval: 3,
          startDate: "2000-01-31",
          title: "Quarterly Review",
        }),
      ],
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(quarterly.days).toHaveLength(MAX_ACTIVE_DAYS);
    expect(quarterly.hasEarlierDays).toBe(true);
    expect(quarterly.hasLaterDays).toBe(true);
    expect(quarterly.entriesByDay.has("2026-10-31")).toBe(true);
    expect(quarterly.entriesByDay.has("2027-01-31")).toBe(true);
  });

  test("handles exdates emptying an entire backward chunk, repeatUntil before centerDate, and malformed repeatUntil", () => {
    const colorMap = new Map([["cal-1", "blue"]]);

    // Exclude 90 consecutive daily dates right before 2026-12-01 so the first backward
    // chunk (69 days) is completely empty and must step back to an earlier chunk.
    const exdates: string[] = [];
    for (let offset = 1; offset <= 90; offset += 1) {
      exdates.push(addDaysIso("2026-12-01", -offset));
    }
    const gappedDaily = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "2026-01-01",
          exdates,
          itemKey: "event:exdates",
          repeat: "daily",
          repeatUntil: "2027-03-01",
          startDate: "2026-01-01",
          title: "Standup With Sabbatical",
        }),
      ],
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(gappedDaily.hasEarlierDays).toBe(true);
    // 2026-09-02 is 90 days before 2026-12-01 (excluded), while 2026-09-01 is kept!
    expect(gappedDaily.entriesByDay.has("2026-09-02")).toBe(false);
    expect(gappedDaily.entriesByDay.has("2026-09-01")).toBe(true);
    expect(gappedDaily.days).toHaveLength(MAX_ACTIVE_DAYS);

    // repeatUntil earlier than windowCenterDate collects historical occurrences cleanly.
    const endedIn2024 = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "2024-01-01",
          itemKey: "event:ended",
          repeat: "weekly",
          repeatUntil: "2024-06-30",
          startDate: "2024-01-01",
          title: "Legacy Weekly",
        }),
      ],
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(endedIn2024.hasEarlierDays).toBe(false);
    expect(endedIn2024.hasLaterDays).toBe(false);
    expect(endedIn2024.days[0]?.dateIso).toBe("2024-01-01");
    expect(endedIn2024.days.at(-1)?.dateIso).toBe("2026-12-01");

    // Malformed repeatUntil is ignored consistently in both backward and forward passes.
    const malformedUntil = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "2026-01-01",
          itemKey: "event:malformed-until",
          repeat: "monthly",
          repeatUntil: "not-a-valid-date",
          startDate: "2026-01-01",
          title: "Monthly Check",
        }),
      ],
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(malformedUntil.entriesByDay.has("2026-11-01")).toBe(true);
    expect(malformedUntil.entriesByDay.has("2027-01-01")).toBe(true);
    expect(malformedUntil.hasLaterDays).toBe(true);

    // Malformed recurring startDate returns immediately without scanning chunks.
    const malformedStart = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "",
          itemKey: "event:bad-start",
          repeat: "daily",
          startDate: "",
          title: "Corrupt Start",
        }),
      ],
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(malformedStart.days.map((d) => d.dateIso)).toEqual(["2026-12-01"]);
  });

  test("handles multi-day recurring series, >400-day spans covering centerDate, year-9999 clamp, and 1,000 yearly birthdays", () => {
    const colorMap = new Map([["cal-1", "blue"]]);

    // 4-day multi-day weekly sprint starting 2024-01-01 -> zero duplicate occurrenceKeys on any day.
    const multiDayRecurring = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "2024-01-04",
          itemKey: "event:sprint",
          repeat: "weekly",
          startDate: "2024-01-01",
          title: "4-Day Sprint",
        }),
      ],
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(multiDayRecurring.days).toHaveLength(MAX_ACTIVE_DAYS);
    expect(multiDayRecurring.hasEarlierDays).toBe(true);
    for (const day of multiDayRecurring.days) {
      const keys = day.entries.map((e) => e.occurrence.occurrenceKey);
      expect(new Set(keys).size).toBe(keys.length);
    }

    // Single 600-day event starting > 450 days before Today and covering Today:
    // Today MUST contain the event, and active days MUST remain capped at 121!
    const longSpan = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "2027-04-01",
          itemKey: "event:sabbatical",
          startDate: "2025-08-01",
          title: "Multi-Year Deployment",
        }),
      ],
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(longSpan.days).toHaveLength(MAX_ACTIVE_DAYS);
    expect(longSpan.hasEarlierDays).toBe(true);
    expect(longSpan.hasLaterDays).toBe(true);
    const todayGroup = longSpan.days.find((d) => d.dateIso === "2026-12-01");
    expect(todayGroup?.entries.map((e) => e.occurrence.item.title)).toEqual([
      "Multi-Year Deployment",
    ]);

    // Multi-day event clamped at 9999-12-31 never wraps to 10000-01-01.
    const endOfTime = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: [
        makeItem({
          endDate: "9999-12-31",
          itemKey: "event:9999",
          startDate: "9999-12-28",
          title: "Year 9999 Finale",
        }),
      ],
      todayIso: "9999-12-30",
      windowCenterDate: "9999-12-30",
    });
    expect(endOfTime.days.map((d) => d.dateIso)).toEqual([
      "9999-12-28",
      "9999-12-29",
      "9999-12-30",
      "9999-12-31",
    ]);
    expect(endOfTime.hasLaterDays).toBe(false);

    // 1,000 yearly birthdays across the calendar year stay fast and strictly bounded at 121 days.
    const thousandBirthdays: CalendarItemRow[] = [];
    for (let i = 0; i < 1000; i += 1) {
      const birthIso = addDaysIso("1985-01-01", i % 365);
      thousandBirthdays.push(
        makeItem({
          category: "birthday",
          endDate: birthIso,
          itemKey: `bday:${i}`,
          localId: `contact-${i}`,
          repeat: "yearly",
          rowId: String(i),
          startDate: birthIso,
          title: `Contact ${i}`,
        }),
      );
    }
    const bdayModel = buildCalendarAgendaModel({
      calendarColorByLocalId: colorMap,
      items: thousandBirthdays,
      todayIso: "2026-12-01",
      windowCenterDate: "2026-12-01",
    });
    expect(bdayModel.days).toHaveLength(MAX_ACTIVE_DAYS);
    expect(bdayModel.sliceStart).toBe("2026-10-02");
    expect(bdayModel.sliceEnd).toBe("2027-01-30");
    expect(
      pickShiftedWindowCenterDate(bdayModel.days, "forward", "2026-12-01") >
        "2026-12-01",
    ).toBe(true);
  });
});
