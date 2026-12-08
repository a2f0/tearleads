import { resolveCalendarItemColorCssVar } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import {
  type CalendarOccurrence,
  resolveRepresentativeOccurrence,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import type { CalendarSearchResultRow } from "@tearleads/client-sdk";

export type CalendarSearchSortMode = "date" | "relevance";

export interface ResolvedCalendarSearchMatch {
  readonly colorCssVar: string;
  readonly occurrence: CalendarOccurrence<CalendarSearchResultRow>;
  readonly row: CalendarSearchResultRow;
}

export interface CalendarSearchDateGroup {
  readonly dateIso: string;
  readonly isPast: boolean;
  readonly isToday: boolean;
  readonly matches: ReadonlyArray<ResolvedCalendarSearchMatch>;
}

const SEARCH_DATE_SAME_YEAR_FORMATTER = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  weekday: "short",
});

const SEARCH_DATE_WITH_YEAR_FORMATTER = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  weekday: "short",
  year: "numeric",
});

function toUtcDate(dateIso: string): Date {
  const date = new Date(0);
  date.setUTCFullYear(
    Number(dateIso.slice(0, 4)),
    Number(dateIso.slice(5, 7)) - 1,
    Number(dateIso.slice(8, 10)),
  );
  return date;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareMatchesWithinDay(
  a: ResolvedCalendarSearchMatch,
  b: ResolvedCalendarSearchMatch,
): number {
  return (
    Number(b.occurrence.allDay) - Number(a.occurrence.allDay) ||
    compareLex(a.occurrence.startTime ?? "", b.occurrence.startTime ?? "") ||
    compareLex(a.row.title.toLowerCase(), b.row.title.toLowerCase()) ||
    compareLex(a.occurrence.occurrenceKey, b.occurrence.occurrenceKey)
  );
}

/**
 * Format a resolved occurrence date for Calendar search headers and relevance
 * rows, including the year whenever it differs from `todayIso`'s year.
 */
export function formatCalendarSearchDate(
  dateIso: string,
  todayIso: string,
): string {
  const sameYear = dateIso.slice(0, 4) === todayIso.slice(0, 4);
  const formatter = sameYear
    ? SEARCH_DATE_SAME_YEAR_FORMATTER
    : SEARCH_DATE_WITH_YEAR_FORMATTER;
  return formatter.format(toUtcDate(dateIso));
}

export function resolveCalendarSearchMatches(params: {
  readonly calendarColorByLocalId: ReadonlyMap<string, string | null>;
  readonly items: ReadonlyArray<CalendarSearchResultRow>;
  readonly todayIso: string;
}): ResolvedCalendarSearchMatch[] {
  const { calendarColorByLocalId, items, todayIso } = params;
  return items.map((row) => {
    const colorCssVar = resolveCalendarItemColorCssVar({
      calendarColor:
        calendarColorByLocalId.get(row.localId) ?? row.calendarColor,
      category: row.category,
    });
    const keyPrefix = `${row.localId}:${row.itemKey}`;
    const occurrence = resolveRepresentativeOccurrence(
      row,
      todayIso,
      keyPrefix,
    );
    return { colorCssVar, occurrence, row };
  });
}

/**
 * Group resolved search matches by `occurrenceDate` with upcoming/today dates
 * (`>= todayIso`) ascending first, followed by past dates (`< todayIso`) most
 * recent first. Within each day, matches are ordered like `CalendarAgendaView`.
 */
export function groupCalendarSearchMatchesByDate(
  matches: ReadonlyArray<ResolvedCalendarSearchMatch>,
  todayIso: string,
): CalendarSearchDateGroup[] {
  const byDate = new Map<string, ResolvedCalendarSearchMatch[]>();
  for (const match of matches) {
    const { endDate, occurrenceDate } = match.occurrence;
    // An in-progress multi-day event (started before today, ending today or
    // later) belongs under today in the upcoming section rather than past.
    const dateIso =
      occurrenceDate < todayIso && endDate >= todayIso
        ? todayIso
        : occurrenceDate;
    const list = byDate.get(dateIso) ?? [];
    list.push(match);
    byDate.set(dateIso, list);
  }

  const upcomingDates: string[] = [];
  const pastDates: string[] = [];
  for (const dateIso of byDate.keys()) {
    if (dateIso >= todayIso) {
      upcomingDates.push(dateIso);
    } else {
      pastDates.push(dateIso);
    }
  }
  upcomingDates.sort(compareLex);
  pastDates.sort((a, b) => compareLex(b, a));

  return [...upcomingDates, ...pastDates].map((dateIso) => {
    const groupMatches = byDate.get(dateIso) ?? [];
    groupMatches.sort(compareMatchesWithinDay);
    return {
      dateIso,
      isPast: dateIso < todayIso,
      isToday: dateIso === todayIso,
      matches: groupMatches,
    };
  });
}
