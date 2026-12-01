import type { CalendarItemRow } from "@tearleads/client-sdk";
import { resolveCalendarItemColorCssVar } from "../../../document-types/calendar/calendarColors";
import { expandCalendarOccurrences } from "../../../document-types/calendar/calendarRecurrence";
import {
  addDaysClampedIso,
  type CalendarVisibleRange,
  MAX_CALENDAR_ISO_DATE,
  MIN_CALENDAR_ISO_DATE,
} from "./calendarAgendaMachine";
import {
  appendCalendarOccurrenceDays,
  type CalendarRenderedOccurrence,
  compareCalendarRenderedOccurrences,
} from "./calendarViewModel";

export interface CalendarAgendaDayGroup {
  readonly dateIso: string;
  readonly entries: ReadonlyArray<CalendarRenderedOccurrence>;
  readonly isToday: boolean;
}

export interface CalendarAgendaModel {
  readonly canExtendBackward: boolean;
  readonly canExtendForward: boolean;
  readonly effectiveHorizonEnd: string;
  readonly effectiveHorizonStart: string;
  readonly entriesByDay: Map<string, CalendarRenderedOccurrence[]>;
}

const RECURRENCE_SLICE_DAYS = 365;
const AUTO_FINITE_PAST_YEARS_DAYS = 365 * 20;
const AUTO_FINITE_FUTURE_YEARS_DAYS = 365 * 20;

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function buildCalendarAgendaDays(params: {
  readonly entriesByDay: ReadonlyMap<
    string,
    ReadonlyArray<CalendarRenderedOccurrence>
  >;
  readonly rangeEnd: string;
  readonly rangeStart: string;
  readonly todayIso: string;
}): CalendarAgendaDayGroup[] {
  const { entriesByDay, rangeEnd, rangeStart, todayIso } = params;
  const dateSet = new Set<string>();
  for (const [dateIso, entries] of entriesByDay) {
    if (entries.length > 0 && dateIso >= rangeStart && dateIso <= rangeEnd) {
      dateSet.add(dateIso);
    }
  }
  if (todayIso >= rangeStart && todayIso <= rangeEnd) {
    dateSet.add(todayIso);
  }
  return Array.from(dateSet)
    .sort(compareLex)
    .map((dateIso) => ({
      dateIso,
      entries: entriesByDay.get(dateIso) ?? [],
      isToday: dateIso === todayIso,
    }));
}

function computeEffectiveRecurrenceHorizon(params: {
  readonly horizonEnd: string;
  readonly horizonStart: string;
  readonly items: ReadonlyArray<CalendarItemRow>;
  readonly todayIso: string;
}): CalendarVisibleRange {
  const { horizonEnd, horizonStart, items, todayIso } = params;
  const hasHighDensitySeries = items.some(
    (item) => item.repeat === "daily" || item.repeat === "weekdays",
  );
  if (hasHighDensitySeries) {
    return { rangeEnd: horizonEnd, rangeStart: horizonStart };
  }

  const minBound = addDaysClampedIso(todayIso, -AUTO_FINITE_PAST_YEARS_DAYS);
  const maxBound = addDaysClampedIso(todayIso, AUTO_FINITE_FUTURE_YEARS_DAYS);
  let start = horizonStart;
  let end = horizonEnd;
  for (const item of items) {
    if (item.repeat !== "") continue;
    if (item.startDate < start && item.startDate >= minBound) {
      start = item.startDate;
    }
    const itemEnd =
      item.endDate >= item.startDate ? item.endDate : item.startDate;
    if (itemEnd > end && itemEnd <= maxBound) {
      end = itemEnd;
    }
  }
  return { rangeEnd: end, rangeStart: start };
}

function expandRecurringItemInSlices(params: {
  readonly byDay: Map<string, CalendarRenderedOccurrence[]>;
  readonly colorCssVar: string;
  readonly horizonEnd: string;
  readonly horizonStart: string;
  readonly item: CalendarItemRow;
}): void {
  const { byDay, colorCssVar, horizonEnd, horizonStart, item } = params;
  const keyPrefix = `${item.localId}:${item.itemKey}`;
  const seenKeys = new Set<string>();
  let sliceStart =
    item.startDate > horizonStart ? item.startDate : horizonStart;

  while (sliceStart <= horizonEnd) {
    const candidateEnd = addDaysClampedIso(sliceStart, RECURRENCE_SLICE_DAYS);
    const sliceEnd = candidateEnd < horizonEnd ? candidateEnd : horizonEnd;
    const occurrences = expandCalendarOccurrences(
      item,
      sliceStart,
      sliceEnd,
      keyPrefix,
    );
    for (const occurrence of occurrences) {
      if (seenKeys.has(occurrence.occurrenceKey)) continue;
      seenKeys.add(occurrence.occurrenceKey);
      appendCalendarOccurrenceDays(
        byDay,
        colorCssVar,
        occurrence,
        horizonStart,
        horizonEnd,
      );
    }
    if (sliceEnd >= horizonEnd) break;
    sliceStart = addDaysClampedIso(sliceEnd, 1);
  }
}

/**
 * Projects all non-recurring calendar items across all dates (`0001-01-01` ..
 * `9999-12-31`) while expanding recurring series across an accumulating
 * `[effectiveHorizonStart, effectiveHorizonEnd]` window that grows on scroll.
 */
export function buildCalendarAgendaModel(input: {
  readonly calendarColorByLocalId: ReadonlyMap<string, string | null>;
  readonly horizonEnd: string;
  readonly horizonStart: string;
  readonly items: ReadonlyArray<CalendarItemRow>;
  readonly todayIso: string;
}): CalendarAgendaModel {
  const { calendarColorByLocalId, horizonEnd, horizonStart, items, todayIso } =
    input;
  const effective = computeEffectiveRecurrenceHorizon({
    horizonEnd,
    horizonStart,
    items,
    todayIso,
  });
  const byDay = new Map<string, CalendarRenderedOccurrence[]>();
  let canExtendBackward = false;
  let canExtendForward = false;

  for (const item of items) {
    const colorCssVar = resolveCalendarItemColorCssVar({
      calendarColor: calendarColorByLocalId.get(item.localId),
      category: item.category,
    });
    if (item.repeat === "") {
      const keyPrefix = `${item.localId}:${item.itemKey}`;
      for (const occurrence of expandCalendarOccurrences(
        item,
        MIN_CALENDAR_ISO_DATE,
        MAX_CALENDAR_ISO_DATE,
        keyPrefix,
      )) {
        appendCalendarOccurrenceDays(
          byDay,
          colorCssVar,
          occurrence,
          MIN_CALENDAR_ISO_DATE,
          MAX_CALENDAR_ISO_DATE,
        );
      }
      continue;
    }

    if (
      effective.rangeStart > MIN_CALENDAR_ISO_DATE &&
      item.startDate < effective.rangeStart
    ) {
      canExtendBackward = true;
    }
    if (
      effective.rangeEnd < MAX_CALENDAR_ISO_DATE &&
      (item.repeatUntil === null || item.repeatUntil > effective.rangeEnd)
    ) {
      canExtendForward = true;
    }
    expandRecurringItemInSlices({
      byDay,
      colorCssVar,
      horizonEnd: effective.rangeEnd,
      horizonStart: effective.rangeStart,
      item,
    });
  }

  for (const entries of byDay.values()) {
    entries.sort(compareCalendarRenderedOccurrences);
  }

  return {
    canExtendBackward,
    canExtendForward,
    effectiveHorizonEnd: effective.rangeEnd,
    effectiveHorizonStart: effective.rangeStart,
    entriesByDay: byDay,
  };
}
