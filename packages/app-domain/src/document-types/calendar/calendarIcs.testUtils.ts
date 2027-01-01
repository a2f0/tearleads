import { expect } from "bun:test";
import type { CalendarEventRecord } from "./calendarEventFields";
import {
  type ParsedIcsCalendar,
  parseIcsCalendar,
  serializeCalendarToIcsWithWarnings,
} from "./calendarIcs";

export const FIXED_STAMP = new Date("2026-06-01T12:00:00.000Z");

/** An all-day event on one date, unless `overrides` says otherwise. */
export function makeEvent(
  overrides: Partial<CalendarEventRecord> &
    Pick<CalendarEventRecord, "id" | "startDate" | "title">,
): CalendarEventRecord {
  return {
    allDay: true,
    endDate: overrides.startDate,
    endTime: "",
    exdates: [],
    location: "",
    notes: "",
    repeat: "",
    repeatInterval: 1,
    repeatUntil: "",
    startTime: "",
    timeZone: "",
    ...overrides,
  };
}

/** Parses a calendar file with these events, each given as its own lines. */
export function parseIcsEvents(
  events: ReadonlyArray<ReadonlyArray<string>>,
  calendarTimeZone?: string,
): ParsedIcsCalendar {
  return parseIcsCalendar(
    [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      ...(calendarTimeZone ? [`X-WR-TIMEZONE:${calendarTimeZone}`] : []),
      ...events.flatMap((lines) => ["BEGIN:VEVENT", ...lines, "END:VEVENT"]),
      "END:VCALENDAR",
    ].join("\r\n"),
  );
}

/** Writes a calendar file with these events; see `makeEvent`. */
export function exportEvents(
  events: ReadonlyArray<Parameters<typeof makeEvent>[0]>,
  timeZone?: string,
) {
  return serializeCalendarToIcsWithWarnings({
    dtStamp: FIXED_STAMP,
    events: events.map(makeEvent),
    ...(timeZone ? { timeZone } : {}),
  });
}

/** Each of `texts` is part of a warning. */
export function expectWarnings(
  result: { readonly warnings: ReadonlyArray<string> },
  ...texts: ReadonlyArray<string>
): void {
  for (const text of texts) {
    expect(result.warnings).toContainEqual(expect.stringContaining(text));
  }
}
