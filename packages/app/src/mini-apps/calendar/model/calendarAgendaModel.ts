import { resolveCalendarItemColorCssVar } from "@tearleads/app-domain/document-types/calendar/calendarColors";
import {
  addDaysIso,
  addMonthsAnchoredIso,
  type CalendarOccurrence,
  diffDaysIso,
  expandCalendarOccurrences,
} from "@tearleads/app-domain/document-types/calendar/calendarRecurrence";
import {
  type CalendarItemRow,
  type DocumentCalendarRecurrence,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";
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
const COMPACT_SET_THRESHOLD = 122;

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

function computeItemDurationDays(item: CalendarItemRow): number {
  if (!isValidIsoCalendarDate(item.endDate) || item.endDate < item.startDate) {
    return 0;
  }
  return Math.max(0, diffDaysIso(item.startDate, item.endDate));
}

function resolveBackwardUntil(
  repeatUntil: string | null,
  latestStart: string,
): string {
  if (
    repeatUntil &&
    isValidIsoCalendarDate(repeatUntil) &&
    repeatUntil < latestStart
  ) {
    return repeatUntil;
  }
  return latestStart;
}

function collectOccurrencesBeforeDate(
  item: CalendarItemRow,
  beforeExclusiveIso: string,
  maxOccurrences: number,
  minEndDate = MIN_CALENDAR_ISO_DATE,
): CalendarOccurrence<CalendarItemRow>[] {
  if (
    !isValidIsoCalendarDate(item.startDate) ||
    beforeExclusiveIso <= MIN_CALENDAR_ISO_DATE
  ) {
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
      minEndDate,
      latestStart,
      keyPrefix,
      1,
    );
  }

  const until = resolveBackwardUntil(item.repeatUntil, latestStart);
  const durationDays = computeItemDurationDays(item);
  const minStartFloor =
    durationDays > 0
      ? addDaysClampedIso(minEndDate, -durationDays)
      : minEndDate;
  const stopStart =
    minStartFloor > item.startDate ? minStartFloor : item.startDate;
  if (until < stopStart) {
    return [];
  }

  // Query disjoint start-date chunks with zero duration so multi-day recurring
  // items never duplicate across chunk boundaries or exhaust per-chunk limits,
  // then restore each occurrence's clamped endDate.
  const startOnlyItem: CalendarItemRow =
    durationDays > 0 ? { ...item, endDate: item.startDate } : item;
  const interval = Math.max(1, Math.floor(item.repeatInterval));
  const collected: CalendarOccurrence<CalendarItemRow>[] = [];
  let chunkEnd = until;

  while (chunkEnd >= stopStart && collected.length < maxOccurrences) {
    const needed = maxOccurrences - collected.length + 8;
    const rawStart = stepBackRecurrenceBound(
      chunkEnd,
      item.repeat,
      interval,
      needed,
    );
    const chunkStart = rawStart < stopStart ? stopStart : rawStart;
    const batch = expandCalendarOccurrences(
      startOnlyItem,
      chunkStart,
      chunkEnd,
      keyPrefix,
      needed + 24,
    ).map((occ) => ({
      ...occ,
      endDate:
        durationDays > 0
          ? addDaysClampedIso(occ.startDate, durationDays)
          : occ.startDate,
      item,
    }));
    collected.unshift(...batch);
    if (chunkStart <= stopStart) {
      break;
    }
    chunkEnd = addDaysClampedIso(chunkStart, -1);
  }

  return collected.slice(-maxOccurrences);
}

interface ActiveDateCollector {
  futureCeiling: string;
  readonly futureDates: Set<string>;
  readonly futureLimit: number;
  pastFloor: string;
  readonly pastDates: Set<string>;
  readonly pastLimit: number;
}

function addPastActiveDate(
  collector: ActiveDateCollector,
  dateIso: string,
): void {
  if (dateIso < collector.pastFloor) {
    return;
  }
  collector.pastDates.add(dateIso);
  if (collector.pastDates.size < COMPACT_SET_THRESHOLD) {
    return;
  }
  const kept = Array.from(collector.pastDates)
    .sort(compareLex)
    .slice(-collector.pastLimit);
  collector.pastDates.clear();
  for (const d of kept) {
    collector.pastDates.add(d);
  }
  collector.pastFloor = kept[0] ?? collector.pastFloor;
}

function addFutureActiveDate(
  collector: ActiveDateCollector,
  dateIso: string,
): void {
  if (dateIso > collector.futureCeiling) {
    return;
  }
  collector.futureDates.add(dateIso);
  if (collector.futureDates.size < COMPACT_SET_THRESHOLD) {
    return;
  }
  const kept = Array.from(collector.futureDates)
    .sort(compareLex)
    .slice(0, collector.futureLimit);
  collector.futureDates.clear();
  for (const d of kept) {
    collector.futureDates.add(d);
  }
  collector.futureCeiling = kept.at(-1) ?? collector.futureCeiling;
}

function recordPastSpanDates(
  startDate: string,
  endDate: string,
  centerDate: string,
  collector: ActiveDateCollector,
): void {
  const pastStart =
    endDate < centerDate ? endDate : addDaysClampedIso(centerDate, -1);
  const pastStop =
    startDate > collector.pastFloor ? startDate : collector.pastFloor;
  if (pastStart >= centerDate || pastStart < pastStop) return;
  let cursor = pastStart;
  for (let count = 0; count < collector.pastLimit; count += 1) {
    if (cursor.length !== 10 || cursor < pastStop) break;
    addPastActiveDate(collector, cursor);
    if (cursor <= MIN_CALENDAR_ISO_DATE) break;
    cursor = addDaysIso(cursor, -1);
  }
}

function recordFutureSpanDates(
  startDate: string,
  endDate: string,
  centerDate: string,
  collector: ActiveDateCollector,
): void {
  const futureStart =
    startDate > centerDate ? startDate : addDaysClampedIso(centerDate, 1);
  const futureStop =
    endDate < collector.futureCeiling ? endDate : collector.futureCeiling;
  if (futureStart <= centerDate || futureStart > futureStop) return;
  let cursor = futureStart;
  for (let count = 0; count < collector.futureLimit; count += 1) {
    if (cursor.length !== 10 || cursor > futureStop) break;
    addFutureActiveDate(collector, cursor);
    if (cursor >= MAX_CALENDAR_ISO_DATE) break;
    cursor = addDaysIso(cursor, 1);
  }
}

function recordActiveDatesFromSpan(
  startDate: string,
  endDate: string,
  centerDate: string,
  collector: ActiveDateCollector,
): void {
  recordPastSpanDates(startDate, endDate, centerDate, collector);
  recordFutureSpanDates(startDate, endDate, centerDate, collector);
}

function collectItemActiveDates(
  item: CalendarItemRow,
  centerDate: string,
  collector: ActiveDateCollector,
): void {
  if (item.repeat === "" && item.startDate === item.endDate) {
    if (isValidIsoCalendarDate(item.startDate)) {
      if (item.startDate < centerDate) {
        addPastActiveDate(collector, item.startDate);
      } else if (item.startDate > centerDate) {
        addFutureActiveDate(collector, item.startDate);
      }
    }
    return;
  }

  const keyPrefix = `${item.localId}:${item.itemKey}`;
  const pastOccs = collectOccurrencesBeforeDate(
    item,
    centerDate,
    collector.pastLimit,
    collector.pastFloor,
  );
  for (const occ of pastOccs) {
    recordActiveDatesFromSpan(
      occ.startDate,
      occ.endDate,
      centerDate,
      collector,
    );
  }
  if (centerDate <= collector.futureCeiling) {
    const futureOccs = expandCalendarOccurrences(
      item,
      centerDate,
      collector.futureCeiling,
      keyPrefix,
      collector.futureLimit + 1,
    );
    for (const occ of futureOccs) {
      recordActiveDatesFromSpan(
        occ.startDate,
        occ.endDate,
        centerDate,
        collector,
      );
    }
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
  const collector: ActiveDateCollector = {
    futureCeiling: MAX_CALENDAR_ISO_DATE,
    futureDates: new Set<string>(),
    futureLimit: AGENDA_FUTURE_ACTIVE_DAYS + 1,
    pastDates: new Set<string>(),
    pastFloor: MIN_CALENDAR_ISO_DATE,
    pastLimit: AGENDA_PAST_ACTIVE_DAYS + 1,
  };

  if (todayIso < centerDate) {
    addPastActiveDate(collector, todayIso);
  } else if (todayIso > centerDate) {
    addFutureActiveDate(collector, todayIso);
  }

  for (const item of items) {
    collectItemActiveDates(item, centerDate, collector);
  }

  const sortedPast = Array.from(collector.pastDates).sort(compareLex);
  const sortedFuture = Array.from(collector.futureDates).sort(compareLex);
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
