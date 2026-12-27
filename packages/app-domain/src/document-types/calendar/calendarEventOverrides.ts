import { isValidIsoCalendarDate } from "@tearleads/client-sdk";
import type { CalendarEventDraft } from "./calendarEventFields";
import { addDaysClamped } from "./calendarIcsDateTime";
import { diffDaysIso } from "./calendarRecurrence";

/**
 * Build a standalone, non-recurring override draft anchored at
 * `occurrenceDate` while preserving the series' multi-day span and metadata.
 */
export function buildSingleOccurrenceDraft(
  series: CalendarEventDraft,
  occurrenceDate: string,
): CalendarEventDraft {
  const startDate = isValidIsoCalendarDate(occurrenceDate)
    ? occurrenceDate
    : series.startDate;
  const durationDays =
    isValidIsoCalendarDate(series.startDate) &&
    isValidIsoCalendarDate(series.endDate) &&
    series.endDate >= series.startDate
      ? diffDaysIso(series.startDate, series.endDate)
      : 0;
  const endDate =
    isValidIsoCalendarDate(startDate) && durationDays > 0
      ? addDaysClamped(startDate, durationDays)
      : startDate;

  return {
    allDay: series.allDay,
    endDate,
    endTime: series.allDay ? "" : series.endTime,
    exdates: [],
    location: series.location,
    notes: series.notes,
    repeat: "",
    repeatInterval: 1,
    repeatUntil: "",
    startDate,
    startTime: series.allDay ? "" : series.startTime,
    timeZone: series.timeZone,
    title: series.title,
  };
}

/**
 * Return a copy of `series` with `occurrenceDate` added to `exdates`
 * (deduplicated and canonically sorted). No-op for non-recurring drafts or
 * invalid dates.
 */
export function withExcludedOccurrenceDate(
  series: CalendarEventDraft,
  occurrenceDate: string,
): CalendarEventDraft {
  if (series.repeat === "" || !isValidIsoCalendarDate(occurrenceDate)) {
    return series;
  }
  if (series.exdates.includes(occurrenceDate)) return series;
  return {
    ...series,
    exdates: Array.from(new Set([...series.exdates, occurrenceDate])).sort(),
  };
}

/**
 * Return a copy of `series` with `excludedDate` removed from `exdates`.
 */
export function withoutExcludedOccurrenceDate(
  series: CalendarEventDraft,
  excludedDate: string,
): CalendarEventDraft {
  if (!series.exdates.includes(excludedDate)) return series;
  return {
    ...series,
    exdates: series.exdates.filter((date) => date !== excludedDate),
  };
}

/**
 * Merge local `exdates` edits (`previousExdates` -> `nextExdates`) onto
 * `liveExdates` so concurrent peer exclusions synced while the form was open
 * are preserved instead of overwritten.
 */
export function mergeConcurrentExdates(
  previousExdates: ReadonlyArray<string>,
  nextExdates: ReadonlyArray<string>,
  liveExdates: ReadonlyArray<string>,
): string[] {
  const nextSet = new Set(nextExdates);
  const previousSet = new Set(previousExdates);
  const removed = new Set(previousExdates.filter((date) => !nextSet.has(date)));
  const added = nextExdates.filter((date) => !previousSet.has(date));
  return Array.from(
    new Set([...liveExdates.filter((date) => !removed.has(date)), ...added]),
  ).sort();
}
