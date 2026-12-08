import type { DocumentCalendarRecurrence } from "@tearleads/client-sdk";
import { CalendarDateMathOp } from "@tearleads/core";
import { getRustDocumentProjectorClient } from "../../utils/rustViewModels";

export const MIN_CALENDAR_ISO_DATE = "0001-01-01";
export const MAX_CALENDAR_ISO_DATE = "9999-12-31";
const MAX_OCCURRENCES_PER_ITEM = 500;
const MIN_INT32 = -2_147_483_648;
const MAX_INT32 = 2_147_483_647;

function clampInt32(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(MIN_INT32, Math.min(MAX_INT32, Math.trunc(value)));
}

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

export function addDaysIso(dateIso: string, days: number): string {
  return getRustDocumentProjectorClient().calendarDateMath({
    dateIso,
    delta: clampInt32(days),
    endDateIso: "",
    op: CalendarDateMathOp.ADD_DAYS,
    weekStartsOn: 0,
  }).dateIso;
}

export function diffDaysIso(startIso: string, endIso: string): number {
  return getRustDocumentProjectorClient().calendarDateMath({
    dateIso: startIso,
    delta: 0,
    endDateIso: endIso,
    op: CalendarDateMathOp.DIFF_DAYS,
    weekStartsOn: 0,
  }).diffDays;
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
  return getRustDocumentProjectorClient().calendarDateMath({
    dateIso: anchorIso,
    delta: clampInt32(months),
    endDateIso: "",
    op: CalendarDateMathOp.ADD_MONTHS_ANCHORED,
    weekStartsOn: 0,
  }).dateIso;
}

export function startOfMonthIso(dateIso: string): string {
  return `${dateIso.slice(0, 7)}-01`;
}

export function startOfWeekIso(
  dateIso: string,
  weekStartsOn: 0 | 1 = 0,
): string {
  return getRustDocumentProjectorClient().calendarDateMath({
    dateIso,
    delta: 0,
    endDateIso: "",
    op: CalendarDateMathOp.START_OF_WEEK,
    weekStartsOn,
  }).dateIso;
}

export function endOfWeekIso(dateIso: string, weekStartsOn: 0 | 1 = 0): string {
  return getRustDocumentProjectorClient().calendarDateMath({
    dateIso,
    delta: 0,
    endDateIso: "",
    op: CalendarDateMathOp.END_OF_WEEK,
    weekStartsOn,
  }).dateIso;
}

function buildOccurrence<TItem extends CalendarExpandableItem>(
  item: TItem,
  startDate: string,
  endDate: string,
  keyPrefix: string,
): CalendarOccurrence<TItem> {
  return {
    allDay: item.allDay,
    endDate,
    endTime: item.endTime,
    item,
    occurrenceDate: startDate,
    occurrenceKey: `${keyPrefix}:${startDate}`,
    startDate,
    startTime: item.startTime,
  };
}

/**
 * Expand a single calendar item (either a one-off event or a recurring series)
 * into concrete occurrences overlapping `[rangeStart, rangeEnd]` (inclusive),
 * backed by `tearleads-viewmodels`.
 */
export function expandCalendarOccurrences<TItem extends CalendarExpandableItem>(
  item: TItem,
  rangeStart: string,
  rangeEnd: string,
  keyPrefix = "",
  limit?: number | undefined,
): CalendarOccurrence<TItem>[] {
  const sanitizedLimit =
    limit !== undefined && Number.isFinite(limit)
      ? Math.min(MAX_OCCURRENCES_PER_ITEM, Math.max(1, Math.trunc(limit)))
      : undefined;
  const response = getRustDocumentProjectorClient().expandCalendarOccurrences({
    endDate: item.endDate,
    exdates: [...item.exdates],
    limit: sanitizedLimit,
    rangeEnd,
    rangeStart,
    repeat: item.repeat,
    repeatInterval: item.repeatInterval,
    repeatUntil: item.repeatUntil ?? undefined,
    startDate: item.startDate,
  });
  return response.occurrences.map((span) =>
    buildOccurrence(item, span.startDate, span.endDate, keyPrefix),
  );
}

/**
 * Resolve one representative occurrence for a calendar item relative to
 * `todayIso`, backed by `tearleads-viewmodels`.
 */
export function resolveRepresentativeOccurrence<
  TItem extends CalendarExpandableItem,
>(item: TItem, todayIso: string, keyPrefix = ""): CalendarOccurrence<TItem> {
  const span = getRustDocumentProjectorClient().resolveRepresentativeOccurrence(
    {
      endDate: item.endDate,
      exdates: [...item.exdates],
      repeat: item.repeat,
      repeatInterval: item.repeatInterval,
      repeatUntil: item.repeatUntil ?? undefined,
      startDate: item.startDate,
      todayIso,
    },
  );
  return buildOccurrence(item, span.startDate, span.endDate, keyPrefix);
}
