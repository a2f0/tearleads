import {
  type DocumentCalendarRecurrence,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";

const MS_PER_DAY = 86_400_000;
const MAX_OCCURRENCES_PER_ITEM = 500;
export const MIN_CALENDAR_ISO_DATE = "0001-01-01";
export const MAX_CALENDAR_ISO_DATE = "9999-12-31";

export interface CalendarExpandableItem {
  readonly allDay: boolean;
  readonly endDate: string;
  readonly endTime: string | null;
  readonly exdates: ReadonlyArray<string>;
  readonly repeat: DocumentCalendarRecurrence;
  readonly repeatInterval: number;
  readonly repeatUntil: string | null;
  readonly startDate: string;
  readonly startTime: string | null;
}

export interface CalendarOccurrence<TItem extends CalendarExpandableItem> {
  readonly allDay: boolean;
  readonly endDate: string;
  readonly endTime: string | null;
  readonly item: TItem;
  readonly occurrenceDate: string;
  readonly occurrenceKey: string;
  readonly startDate: string;
  readonly startTime: string | null;
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function pad4(value: number): string {
  return String(value).padStart(4, "0");
}

/** Local viewer date as `YYYY-MM-DD`. */
export function localTodayIso(now: Date = new Date()): string {
  return `${pad4(now.getFullYear())}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function parseIsoDateToUtcMs(dateIso: string): number {
  const date = new Date(0);
  date.setUTCFullYear(
    Number(dateIso.slice(0, 4)),
    Number(dateIso.slice(5, 7)) - 1,
    Number(dateIso.slice(8, 10)),
  );
  return date.getTime();
}

function formatUtcMsToIsoDate(utcMs: number): string {
  const date = new Date(utcMs);
  return `${pad4(date.getUTCFullYear())}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

export function addDaysIso(dateIso: string, days: number): string {
  return formatUtcMsToIsoDate(parseIsoDateToUtcMs(dateIso) + days * MS_PER_DAY);
}

export function diffDaysIso(startIso: string, endIso: string): number {
  return Math.round(
    (parseIsoDateToUtcMs(endIso) - parseIsoDateToUtcMs(startIso)) / MS_PER_DAY,
  );
}

/** Day of week in UTC: 0 = Sunday .. 6 = Saturday. */
function getWeekdayUtc(dateIso: string): number {
  return new Date(parseIsoDateToUtcMs(dateIso)).getUTCDay();
}

/**
 * Add `months` to `anchorIso` while preserving the original anchor day and
 * clamping to the target month's length (e.g., Jan 31 + 1m -> Feb 28/29,
 * Jan 31 + 2m -> Mar 31; Feb 29 + 12m -> Feb 28, + 48m -> Feb 29).
 */
export function addMonthsAnchoredIso(
  anchorIso: string,
  months: number,
): string {
  const anchorYear = Number(anchorIso.slice(0, 4));
  const anchorMonthIndex = Number(anchorIso.slice(5, 7)) - 1;
  const anchorDay = Number(anchorIso.slice(8, 10));
  const totalMonths = anchorYear * 12 + anchorMonthIndex + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonthIndex = ((totalMonths % 12) + 12) % 12;
  const lastDayDate = new Date(0);
  lastDayDate.setUTCFullYear(targetYear, targetMonthIndex + 1, 0);
  const clampedDay = Math.min(anchorDay, lastDayDate.getUTCDate());
  return `${pad4(targetYear)}-${pad2(targetMonthIndex + 1)}-${pad2(clampedDay)}`;
}

export function startOfMonthIso(dateIso: string): string {
  return `${dateIso.slice(0, 7)}-01`;
}

export function startOfWeekIso(
  dateIso: string,
  weekStartsOn: 0 | 1 = 0,
): string {
  const weekday = getWeekdayUtc(dateIso);
  const delta = (weekday - weekStartsOn + 7) % 7;
  return addDaysIso(dateIso, -delta);
}

export function endOfWeekIso(dateIso: string, weekStartsOn: 0 | 1 = 0): string {
  return addDaysIso(startOfWeekIso(dateIso, weekStartsOn), 6);
}

function isWeekdayIso(dateIso: string): boolean {
  const day = getWeekdayUtc(dateIso);
  return day >= 1 && day <= 5;
}

function advanceWeekdaysIso(dateIso: string, stepWeekdays: number): string {
  // Fast jump whole 5-weekday weeks (7 calendar days each), then step remainder.
  const fullWeeks = Math.floor(stepWeekdays / 5);
  let remaining = stepWeekdays % 5;
  let current = fullWeeks > 0 ? addDaysIso(dateIso, fullWeeks * 7) : dateIso;
  while (remaining > 0) {
    current = addDaysIso(current, 1);
    if (isWeekdayIso(current)) {
      remaining -= 1;
    }
  }
  return current;
}

function nextCandidateStart(
  anchorDate: string,
  repeat: Exclude<DocumentCalendarRecurrence, "">,
  interval: number,
  stepIndex: number,
): string {
  switch (repeat) {
    case "daily":
      return addDaysIso(anchorDate, stepIndex * interval);
    case "weekly":
      return addDaysIso(anchorDate, stepIndex * interval * 7);
    case "monthly":
      return addMonthsAnchoredIso(anchorDate, stepIndex * interval);
    case "yearly":
      return addMonthsAnchoredIso(anchorDate, stepIndex * interval * 12);
    case "weekdays": {
      // A weekdays series anchored on Saturday or Sunday begins on the
      // following Monday so every expanded occurrence lands on Mon-Fri.
      let firstWeekday = anchorDate;
      while (!isWeekdayIso(firstWeekday)) {
        firstWeekday = addDaysIso(firstWeekday, 1);
      }
      return advanceWeekdaysIso(firstWeekday, stepIndex * interval);
    }
  }
}

function initialStepIndex(
  anchorDate: string,
  earliestStart: string,
  repeat: Exclude<DocumentCalendarRecurrence, "">,
  interval: number,
): number {
  if (earliestStart <= anchorDate) {
    return 0;
  }
  const dayGap = diffDaysIso(anchorDate, earliestStart);
  switch (repeat) {
    case "daily":
      return Math.max(0, Math.floor(dayGap / interval) - 1);
    case "weekly":
      return Math.max(0, Math.floor(dayGap / (interval * 7)) - 1);
    case "weekdays": {
      const approxWeekdays = Math.floor((dayGap * 5) / 7);
      return Math.max(0, Math.floor(approxWeekdays / interval) - 2);
    }
    case "monthly": {
      const anchorMonths =
        Number(anchorDate.slice(0, 4)) * 12 +
        (Number(anchorDate.slice(5, 7)) - 1);
      const targetMonths =
        Number(earliestStart.slice(0, 4)) * 12 +
        (Number(earliestStart.slice(5, 7)) - 1);
      return Math.max(
        0,
        Math.floor((targetMonths - anchorMonths) / interval) - 1,
      );
    }
    case "yearly": {
      const yearGap =
        Number(earliestStart.slice(0, 4)) - Number(anchorDate.slice(0, 4));
      return Math.max(0, Math.floor(yearGap / interval) - 1);
    }
  }
}

function resolveUntilBound(
  repeatUntil: string | null,
  rangeEnd: string,
): string {
  if (!repeatUntil || !isValidIsoCalendarDate(repeatUntil)) {
    return rangeEnd;
  }
  return repeatUntil < rangeEnd ? repeatUntil : rangeEnd;
}

function computeClampedOccurrenceEnd(
  occStart: string,
  durationDays: number,
): string {
  if (durationDays <= 0) {
    return occStart;
  }
  const rawOccEnd = addDaysIso(occStart, durationDays);
  return rawOccEnd.length === 10 ? rawOccEnd : MAX_CALENDAR_ISO_DATE;
}

function expandRecurringOccurrences<TItem extends CalendarExpandableItem>(
  item: TItem,
  repeat: Exclude<DocumentCalendarRecurrence, "">,
  durationDays: number,
  rangeStart: string,
  rangeEnd: string,
  keyPrefix: string,
  limit = MAX_OCCURRENCES_PER_ITEM,
): CalendarOccurrence<TItem>[] {
  const interval = Math.max(1, Math.floor(item.repeatInterval));
  const untilBound = resolveUntilBound(item.repeatUntil, rangeEnd);
  if (untilBound < item.startDate) {
    return [];
  }

  const maxResults = Math.max(1, Math.min(limit, MAX_OCCURRENCES_PER_ITEM));
  const exdateSet = new Set(item.exdates);
  const earliestStart = addDaysIso(rangeStart, -durationDays);
  let step = initialStepIndex(item.startDate, earliestStart, repeat, interval);
  const results: CalendarOccurrence<TItem>[] = [];

  for (let guard = 0; guard < MAX_OCCURRENCES_PER_ITEM * 4; guard += 1) {
    const occStart = nextCandidateStart(item.startDate, repeat, interval, step);
    step += 1;
    if (occStart.length !== 10 || occStart > untilBound) {
      break;
    }
    const occEnd = computeClampedOccurrenceEnd(occStart, durationDays);
    if (occEnd < rangeStart || exdateSet.has(occStart)) {
      continue;
    }
    results.push({
      allDay: item.allDay,
      endDate: occEnd,
      endTime: item.endTime,
      item,
      occurrenceDate: occStart,
      occurrenceKey: `${keyPrefix}:${occStart}`,
      startDate: occStart,
      startTime: item.startTime,
    });
    if (results.length >= maxResults) {
      break;
    }
  }

  return results;
}

/**
 * Expand a single calendar item (either a one-off event or a recurring series)
 * into concrete occurrences overlapping `[rangeStart, rangeEnd]` (inclusive).
 */
export function expandCalendarOccurrences<TItem extends CalendarExpandableItem>(
  item: TItem,
  rangeStart: string,
  rangeEnd: string,
  keyPrefix = "",
  limit?: number | undefined,
): CalendarOccurrence<TItem>[] {
  if (
    !isValidIsoCalendarDate(item.startDate) ||
    !isValidIsoCalendarDate(rangeStart) ||
    !isValidIsoCalendarDate(rangeEnd) ||
    rangeEnd < rangeStart
  ) {
    return [];
  }

  const endDate =
    isValidIsoCalendarDate(item.endDate) && item.endDate >= item.startDate
      ? item.endDate
      : item.startDate;
  const durationDays = Math.max(0, diffDaysIso(item.startDate, endDate));

  if (item.repeat === "") {
    if (item.startDate > rangeEnd || endDate < rangeStart) {
      return [];
    }
    return [
      {
        allDay: item.allDay,
        endDate,
        endTime: item.endTime,
        item,
        occurrenceDate: item.startDate,
        occurrenceKey: `${keyPrefix}:${item.startDate}`,
        startDate: item.startDate,
        startTime: item.startTime,
      },
    ];
  }

  return expandRecurringOccurrences(
    item,
    item.repeat,
    durationDays,
    rangeStart,
    rangeEnd,
    keyPrefix,
    limit,
  );
}

function buildOccurrence<TItem extends CalendarExpandableItem>(
  item: TItem,
  occStart: string,
  durationDays: number,
  keyPrefix: string,
): CalendarOccurrence<TItem> {
  const occEnd =
    durationDays > 0 ? addDaysIso(occStart, durationDays) : occStart;
  return {
    allDay: item.allDay,
    endDate: occEnd,
    endTime: item.endTime,
    item,
    occurrenceDate: occStart,
    occurrenceKey: `${keyPrefix}:${occStart}`,
    startDate: occStart,
    startTime: item.startTime,
  };
}

function clampedInitialStep(
  anchorDate: string,
  targetDate: string,
  repeat: Exclude<DocumentCalendarRecurrence, "">,
  interval: number,
): number {
  let step = initialStepIndex(anchorDate, targetDate, repeat, interval);
  while (
    step > 0 &&
    nextCandidateStart(anchorDate, repeat, interval, step) > targetDate
  ) {
    step -= 1;
  }
  return step;
}

function findNextOccurrenceOnOrAfter(params: {
  readonly durationDays: number;
  readonly exdateSet: ReadonlySet<string>;
  readonly interval: number;
  readonly repeat: Exclude<DocumentCalendarRecurrence, "">;
  readonly repeatUntil: string | null;
  readonly startDate: string;
  readonly todayIso: string;
}): string | null {
  const {
    durationDays,
    exdateSet,
    interval,
    repeat,
    repeatUntil,
    startDate,
    todayIso,
  } = params;
  const earliestStart =
    durationDays > 0 ? addDaysIso(todayIso, -durationDays) : todayIso;
  if (repeatUntil !== null && repeatUntil < earliestStart) {
    return null;
  }
  let step = clampedInitialStep(startDate, earliestStart, repeat, interval);
  const maxSteps = exdateSet.size + 32;
  for (let guard = 0; guard < maxSteps; guard += 1) {
    const occStart = nextCandidateStart(startDate, repeat, interval, step);
    step += 1;
    if (repeatUntil !== null && occStart > repeatUntil) {
      return null;
    }
    const occEnd =
      durationDays > 0 ? addDaysIso(occStart, durationDays) : occStart;
    if (occEnd < todayIso) {
      continue;
    }
    if (!exdateSet.has(occStart)) {
      return occStart;
    }
  }
  return null;
}

function findLastOccurrenceOnOrBefore(params: {
  readonly exdateSet: ReadonlySet<string>;
  readonly interval: number;
  readonly repeat: Exclude<DocumentCalendarRecurrence, "">;
  readonly startDate: string;
  readonly upperBound: string;
}): string | null {
  const { exdateSet, interval, repeat, startDate, upperBound } = params;
  if (upperBound < startDate) {
    return null;
  }
  let step = clampedInitialStep(startDate, upperBound, repeat, interval);
  // Advance from the O(1) jump estimate to the exact highest step <= upperBound.
  for (let guard = 0; guard < 32; guard += 1) {
    if (
      nextCandidateStart(startDate, repeat, interval, step + 1) <= upperBound
    ) {
      step += 1;
    } else {
      break;
    }
  }
  for (let cursor = step; cursor >= 0; cursor -= 1) {
    const occStart = nextCandidateStart(startDate, repeat, interval, cursor);
    if (occStart <= upperBound && !exdateSet.has(occStart)) {
      return occStart;
    }
  }
  return null;
}

/**
 * Resolve one representative occurrence for a calendar item relative to
 * `todayIso`: the next non-excluded occurrence on or after `todayIso`
 * (respecting `repeatUntil` and `exdates`), or if none exists, the last
 * non-excluded past occurrence before `todayIso`. Falls back to `item.startDate`
 * when every candidate occurrence is excluded.
 *
 * Jumps directly near `todayIso` / `min(repeatUntil, todayIso)` instead of
 * scanning forward from `item.startDate`, so long-running daily or weekday
 * series with >500 historical occurrences still resolve accurately.
 */
export function resolveRepresentativeOccurrence<
  TItem extends CalendarExpandableItem,
>(item: TItem, todayIso: string, keyPrefix = ""): CalendarOccurrence<TItem> {
  const validStart = isValidIsoCalendarDate(item.startDate);
  const endDate =
    validStart &&
    isValidIsoCalendarDate(item.endDate) &&
    item.endDate >= item.startDate
      ? item.endDate
      : item.startDate;
  const durationDays = validStart
    ? Math.max(0, diffDaysIso(item.startDate, endDate))
    : 0;

  if (item.repeat === "" || !validStart || !isValidIsoCalendarDate(todayIso)) {
    return buildOccurrence(item, item.startDate, durationDays, keyPrefix);
  }

  const interval = Math.max(1, Math.floor(item.repeatInterval));
  const exdateSet = new Set(item.exdates);
  const repeatUntil =
    item.repeatUntil && isValidIsoCalendarDate(item.repeatUntil)
      ? item.repeatUntil
      : null;

  const upcoming = findNextOccurrenceOnOrAfter({
    durationDays,
    exdateSet,
    interval,
    repeat: item.repeat,
    repeatUntil,
    startDate: item.startDate,
    todayIso,
  });
  if (upcoming !== null) {
    return buildOccurrence(item, upcoming, durationDays, keyPrefix);
  }

  const pastUpperBound =
    repeatUntil !== null && repeatUntil < todayIso
      ? repeatUntil
      : addDaysIso(todayIso, -1);
  const past = findLastOccurrenceOnOrBefore({
    exdateSet,
    interval,
    repeat: item.repeat,
    startDate: item.startDate,
    upperBound: pastUpperBound,
  });
  return buildOccurrence(item, past ?? item.startDate, durationDays, keyPrefix);
}
