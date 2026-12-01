import type {
  CalendarItemRow,
  DocumentCalendarRecurrence,
} from "@tearleads/client-sdk";
import { resolveCalendarItemColorCssVar } from "../../../document-types/calendar/calendarColors";
import {
  addDaysIso,
  addMonthsAnchoredIso,
  type CalendarOccurrence,
  expandCalendarOccurrences,
} from "../../../document-types/calendar/calendarRecurrence";
import {
  addDaysClampedIso,
  clampIsoDate,
  compareLex,
  MAX_CALENDAR_ISO_DATE,
  MIN_CALENDAR_ISO_DATE,
} from "./calendarRange";
import {
  appendCalendarOccurrenceDays,
  type CalendarRenderedOccurrence,
  compareCalendarRenderedOccurrences,
} from "./calendarViewModel";

export const AGENDA_PAST_ACTIVE_DAYS = 60;
export const AGENDA_FUTURE_ACTIVE_DAYS = 60;
const SHIFT_EDGE_STEP_DAYS = 20;
const MAX_SPAN_DAYS_PER_ITEM = 400;

export interface CalendarAgendaDayGroup {
  readonly dateIso: string;
  readonly entries: ReadonlyArray<CalendarRenderedOccurrence>;
  readonly isToday: boolean;
}

export interface CalendarAgendaModel {
  readonly days: ReadonlyArray<CalendarAgendaDayGroup>;
  readonly entriesByDay: Map<string, CalendarRenderedOccurrence[]>;
  readonly hasEarlierDays: boolean;
  readonly hasLaterDays: boolean;
  readonly sliceEnd: string;
  readonly sliceStart: string;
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

export function pickShiftedWindowCenterDate(
  days: ReadonlyArray<{ readonly dateIso: string }>,
  direction: "backward" | "forward",
  currentCenter: string,
): string {
  if (days.length === 0) {
    return currentCenter;
  }
  if (direction === "backward") {
    const idx = Math.min(SHIFT_EDGE_STEP_DAYS, days.length - 1);
    const candidate = days[idx]?.dateIso ?? days[0]?.dateIso ?? currentCenter;
    return candidate < currentCenter
      ? candidate
      : (days[0]?.dateIso ?? currentCenter);
  }
  const idx = Math.max(0, days.length - 1 - SHIFT_EDGE_STEP_DAYS);
  const candidate = days[idx]?.dateIso ?? days.at(-1)?.dateIso ?? currentCenter;
  return candidate > currentCenter
    ? candidate
    : (days.at(-1)?.dateIso ?? currentCenter);
}

function stepBackRecurrenceBound(
  untilIso: string,
  repeat: Exclude<DocumentCalendarRecurrence, "">,
  interval: number,
  steps: number,
): string {
  switch (repeat) {
    case "daily":
      return addDaysClampedIso(untilIso, -(steps * interval + 4));
    case "weekdays":
      return addDaysClampedIso(
        untilIso,
        -(Math.ceil((steps * interval * 7) / 5) + 10),
      );
    case "weekly":
      return addDaysClampedIso(untilIso, -(steps * interval * 7 + 14));
    case "monthly":
      return clampIsoDate(
        addMonthsAnchoredIso(untilIso, -(steps * interval + 2)),
      );
    case "yearly":
      return clampIsoDate(
        addMonthsAnchoredIso(untilIso, -(steps * interval * 12 + 24)),
      );
  }
}

function collectOccurrencesBeforeDate(
  item: CalendarItemRow,
  beforeExclusiveIso: string,
  maxOccurrences: number,
): CalendarOccurrence<CalendarItemRow>[] {
  if (beforeExclusiveIso <= MIN_CALENDAR_ISO_DATE) {
    return [];
  }
  const latestStart = addDaysClampedIso(beforeExclusiveIso, -1);
  if (latestStart < item.startDate) {
    return [];
  }
  const keyPrefix = `${item.localId}:${item.itemKey}`;
  if (item.repeat === "") {
    return expandCalendarOccurrences(
      item,
      MIN_CALENDAR_ISO_DATE,
      latestStart,
      keyPrefix,
      1,
    );
  }

  const until =
    item.repeatUntil && item.repeatUntil < latestStart
      ? item.repeatUntil
      : latestStart;
  if (until < item.startDate) {
    return [];
  }
  const interval = Math.max(1, Math.floor(item.repeatInterval));
  const collected: CalendarOccurrence<CalendarItemRow>[] = [];
  let chunkEnd = until;

  while (chunkEnd >= item.startDate && collected.length < maxOccurrences) {
    const needed = maxOccurrences - collected.length + 8;
    const rawStart = stepBackRecurrenceBound(
      chunkEnd,
      item.repeat,
      interval,
      needed,
    );
    const chunkStart = rawStart < item.startDate ? item.startDate : rawStart;
    const batch = expandCalendarOccurrences(
      item,
      chunkStart,
      chunkEnd,
      keyPrefix,
      needed + 16,
    ).filter((occ) => occ.startDate < beforeExclusiveIso);
    collected.unshift(...batch);
    if (chunkStart <= item.startDate) {
      break;
    }
    chunkEnd = addDaysClampedIso(chunkStart, -1);
  }

  return collected.slice(-maxOccurrences);
}

function recordActiveDatesFromOccurrence(
  occ: CalendarOccurrence<CalendarItemRow>,
  pastSet: Set<string>,
  futureSet: Set<string>,
  centerDate: string,
): void {
  let cursor = occ.startDate;
  let guard = 0;
  while (cursor <= occ.endDate && guard < MAX_SPAN_DAYS_PER_ITEM) {
    if (cursor < centerDate) {
      pastSet.add(cursor);
    } else if (cursor > centerDate) {
      futureSet.add(cursor);
    }
    cursor = addDaysIso(cursor, 1);
    guard += 1;
  }
}

function computeActiveAgendaSliceBounds(params: {
  readonly centerDate: string;
  readonly items: ReadonlyArray<CalendarItemRow>;
  readonly todayIso: string;
}): {
  readonly hasEarlierDays: boolean;
  readonly hasLaterDays: boolean;
  readonly sliceEnd: string;
  readonly sliceStart: string;
} {
  const { centerDate, items, todayIso } = params;
  const pastLimit = AGENDA_PAST_ACTIVE_DAYS + 1;
  const futureLimit = AGENDA_FUTURE_ACTIVE_DAYS + 1;
  const pastDates = new Set<string>();
  const futureDates = new Set<string>();

  if (todayIso < centerDate) {
    pastDates.add(todayIso);
  } else if (todayIso > centerDate) {
    futureDates.add(todayIso);
  }

  for (const item of items) {
    const keyPrefix = `${item.localId}:${item.itemKey}`;
    const pastOccs = collectOccurrencesBeforeDate(item, centerDate, pastLimit);
    for (const occ of pastOccs) {
      recordActiveDatesFromOccurrence(occ, pastDates, futureDates, centerDate);
    }
    const futureOccs = expandCalendarOccurrences(
      item,
      centerDate,
      MAX_CALENDAR_ISO_DATE,
      keyPrefix,
      futureLimit + 1,
    );
    for (const occ of futureOccs) {
      recordActiveDatesFromOccurrence(occ, pastDates, futureDates, centerDate);
    }
  }

  const sortedPast = Array.from(pastDates).sort(compareLex);
  const sortedFuture = Array.from(futureDates).sort(compareLex);
  const hasEarlierDays = sortedPast.length > AGENDA_PAST_ACTIVE_DAYS;
  const hasLaterDays = sortedFuture.length > AGENDA_FUTURE_ACTIVE_DAYS;
  const keptPast = hasEarlierDays
    ? sortedPast.slice(-AGENDA_PAST_ACTIVE_DAYS)
    : sortedPast;
  const keptFuture = hasLaterDays
    ? sortedFuture.slice(0, AGENDA_FUTURE_ACTIVE_DAYS)
    : sortedFuture;

  return {
    hasEarlierDays,
    hasLaterDays,
    sliceEnd: keptFuture.at(-1) ?? centerDate,
    sliceStart: keptPast[0] ?? centerDate,
  };
}

/**
 * Selects a bounded active-day window (`<= AGENDA_PAST_ACTIVE_DAYS + 1 +
 * AGENDA_FUTURE_ACTIVE_DAYS` active dates) around `windowCenterDate` across ALL
 * calendar items in SQLite, then expands every occurrence in `[sliceStart,
 * sliceEnd]` without gaps or unbounded DOM growth.
 */
export function buildCalendarAgendaModel(input: {
  readonly calendarColorByLocalId: ReadonlyMap<string, string | null>;
  readonly items: ReadonlyArray<CalendarItemRow>;
  readonly todayIso: string;
  readonly windowCenterDate: string;
}): CalendarAgendaModel {
  const { calendarColorByLocalId, items, todayIso, windowCenterDate } = input;
  const bounds = computeActiveAgendaSliceBounds({
    centerDate: windowCenterDate,
    items,
    todayIso,
  });
  const byDay = new Map<string, CalendarRenderedOccurrence[]>();

  for (const item of items) {
    const colorCssVar = resolveCalendarItemColorCssVar({
      calendarColor: calendarColorByLocalId.get(item.localId),
      category: item.category,
    });
    const keyPrefix = `${item.localId}:${item.itemKey}`;
    const occurrences = expandCalendarOccurrences(
      item,
      bounds.sliceStart,
      bounds.sliceEnd,
      keyPrefix,
    );
    for (const occurrence of occurrences) {
      appendCalendarOccurrenceDays(
        byDay,
        colorCssVar,
        occurrence,
        bounds.sliceStart,
        bounds.sliceEnd,
      );
    }
  }

  for (const entries of byDay.values()) {
    entries.sort(compareCalendarRenderedOccurrences);
  }

  const days = buildCalendarAgendaDays({
    entriesByDay: byDay,
    rangeEnd: bounds.sliceEnd,
    rangeStart: bounds.sliceStart,
    todayIso,
  });

  return {
    days,
    entriesByDay: byDay,
    hasEarlierDays: bounds.hasEarlierDays,
    hasLaterDays: bounds.hasLaterDays,
    sliceEnd: bounds.sliceEnd,
    sliceStart: bounds.sliceStart,
  };
}
