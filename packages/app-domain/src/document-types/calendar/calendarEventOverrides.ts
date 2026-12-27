import { isValidIsoCalendarDate } from "@tearleads/client-sdk";
import type { CalendarEventDraft } from "./calendarEventFields";
import {
  addDaysIso,
  diffDaysIso,
  MAX_CALENDAR_ISO_DATE,
} from "./calendarRecurrence";

function addDaysClampedToMax(dateIso: string, days: number): string {
  if (days <= 0) return dateIso;
  const maxRemaining = diffDaysIso(dateIso, MAX_CALENDAR_ISO_DATE);
  return days >= maxRemaining
    ? MAX_CALENDAR_ISO_DATE
    : addDaysIso(dateIso, days);
}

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
      ? addDaysClampedToMax(startDate, durationDays)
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
