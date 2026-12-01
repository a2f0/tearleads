import type { CalendarItemRow, CalendarSourceRow } from "@tearleads/client-sdk";
import { resolveCalendarItemColorCssVar } from "../../../document-types/calendar/calendarColors";
import {
  addDaysIso,
  addMonthsAnchoredIso,
  type CalendarOccurrence,
  endOfWeekIso,
  expandCalendarOccurrences,
  startOfMonthIso,
  startOfWeekIso,
} from "../../../document-types/calendar/calendarRecurrence";
import { computeInitialAgendaRange } from "./calendarAgendaMachine";
import type {
  CalendarViewMode,
  CalendarWeekStart,
} from "./calendarPreferences";

export interface CalendarVisibleRange {
  readonly rangeEnd: string;
  readonly rangeStart: string;
}

export interface CalendarMonthCell {
  readonly dateIso: string;
  readonly dayNumber: number;
  readonly inCurrentMonth: boolean;
  readonly isToday: boolean;
}

export interface CalendarRenderedOccurrence {
  readonly colorCssVar: string;
  readonly occurrence: CalendarOccurrence<CalendarItemRow>;
}

export interface CalendarAgendaDayGroup {
  readonly dateIso: string;
  readonly entries: ReadonlyArray<CalendarRenderedOccurrence>;
  readonly isToday: boolean;
}

export interface CalendarTimedBlock {
  readonly columnCount: number;
  readonly columnIndex: number;
  readonly entry: CalendarRenderedOccurrence;
  readonly heightPercent: number;
  readonly topPercent: number;
}

const MAX_OCCURRENCE_SPAN_DAYS = 400;
const MINUTES_PER_DAY = 24 * 60;
const MIN_TIMED_BLOCK_MINUTES = 30;
const DEFAULT_TIMED_DURATION_MINUTES = 60;

const SHORT_WEEKDAYS_SUN = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const SHORT_WEEKDAYS_MON = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const MONTH_YEAR_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "long",
  timeZone: "UTC",
  year: "numeric",
});
const SHORT_DAY_FORMATTER = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});
const FULL_DAY_FORMATTER = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "long",
  timeZone: "UTC",
  weekday: "long",
  year: "numeric",
});
const DAY_COLUMN_LABEL_FORMATTER = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  weekday: "short",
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

export function getWeekdayHeaders(
  weekStartsOn: CalendarWeekStart,
): ReadonlyArray<string> {
  return weekStartsOn === 1 ? SHORT_WEEKDAYS_MON : SHORT_WEEKDAYS_SUN;
}

export function computeCalendarVisibleRange(
  view: CalendarViewMode,
  anchorDate: string,
  weekStartsOn: CalendarWeekStart,
): CalendarVisibleRange {
  switch (view) {
    case "month": {
      const firstOfMonth = startOfMonthIso(anchorDate);
      const gridStart = startOfWeekIso(firstOfMonth, weekStartsOn);
      return {
        rangeEnd: addDaysIso(gridStart, 41),
        rangeStart: gridStart,
      };
    }
    case "week":
      return {
        rangeEnd: endOfWeekIso(anchorDate, weekStartsOn),
        rangeStart: startOfWeekIso(anchorDate, weekStartsOn),
      };
    case "day":
      return { rangeEnd: anchorDate, rangeStart: anchorDate };
    case "agenda":
      return computeInitialAgendaRange(anchorDate);
  }
}

export function stepCalendarAnchorDate(
  view: CalendarViewMode,
  anchorDate: string,
  delta: -1 | 1,
): string {
  switch (view) {
    case "month":
      return addMonthsAnchoredIso(startOfMonthIso(anchorDate), delta);
    case "week":
      return addDaysIso(anchorDate, delta * 7);
    case "day":
      return addDaysIso(anchorDate, delta);
    case "agenda":
      return addMonthsAnchoredIso(anchorDate, delta);
  }
}

export function formatCalendarHeading(
  view: CalendarViewMode,
  anchorDate: string,
  weekStartsOn: CalendarWeekStart,
): string {
  switch (view) {
    case "month":
    case "agenda":
      return MONTH_YEAR_FORMATTER.format(
        toUtcDate(startOfMonthIso(anchorDate)),
      );
    case "day":
      return FULL_DAY_FORMATTER.format(toUtcDate(anchorDate));
    case "week": {
      const range = computeCalendarVisibleRange(view, anchorDate, weekStartsOn);
      return `${SHORT_DAY_FORMATTER.format(toUtcDate(range.rangeStart))} – ${SHORT_DAY_FORMATTER.format(toUtcDate(range.rangeEnd))}`;
    }
  }
}

export function formatCalendarDayLabel(dateIso: string): string {
  return DAY_COLUMN_LABEL_FORMATTER.format(toUtcDate(dateIso));
}

export function buildCalendarMonthGrid(
  anchorDate: string,
  todayIso: string,
  weekStartsOn: CalendarWeekStart,
): CalendarMonthCell[] {
  const firstOfMonth = startOfMonthIso(anchorDate);
  const currentMonthPrefix = firstOfMonth.slice(0, 7);
  const gridStart = startOfWeekIso(firstOfMonth, weekStartsOn);
  const cells: CalendarMonthCell[] = [];
  for (let offset = 0; offset < 42; offset += 1) {
    const dateIso = addDaysIso(gridStart, offset);
    cells.push({
      dateIso,
      dayNumber: Number(dateIso.slice(8, 10)),
      inCurrentMonth: dateIso.slice(0, 7) === currentMonthPrefix,
      isToday: dateIso === todayIso,
    });
  }
  return cells;
}

export function listDatesInRange(
  rangeStart: string,
  rangeEnd: string,
  maxDays = 62,
): string[] {
  const dates: string[] = [];
  let current = rangeStart;
  while (current <= rangeEnd && dates.length < maxDays) {
    dates.push(current);
    current = addDaysIso(current, 1);
  }
  return dates;
}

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

function compareRenderedOccurrences(
  a: CalendarRenderedOccurrence,
  b: CalendarRenderedOccurrence,
): number {
  return (
    Number(b.occurrence.allDay) - Number(a.occurrence.allDay) ||
    compareLex(a.occurrence.startTime ?? "", b.occurrence.startTime ?? "") ||
    compareLex(
      a.occurrence.item.title.toLowerCase(),
      b.occurrence.item.title.toLowerCase(),
    ) ||
    compareLex(a.occurrence.occurrenceKey, b.occurrence.occurrenceKey)
  );
}

export function buildCalendarDayEntries(input: {
  readonly calendarColorByLocalId: ReadonlyMap<string, string | null>;
  readonly items: ReadonlyArray<CalendarItemRow>;
  readonly rangeEnd: string;
  readonly rangeStart: string;
}): Map<string, CalendarRenderedOccurrence[]> {
  const byDay = new Map<string, CalendarRenderedOccurrence[]>();
  const { calendarColorByLocalId, items, rangeEnd, rangeStart } = input;

  for (const item of items) {
    const colorCssVar = resolveCalendarItemColorCssVar({
      calendarColor: calendarColorByLocalId.get(item.localId),
      category: item.category,
    });
    const keyPrefix = `${item.localId}:${item.itemKey}`;
    const occurrences = expandCalendarOccurrences(
      item,
      rangeStart,
      rangeEnd,
      keyPrefix,
    );
    for (const occurrence of occurrences) {
      const spanStart =
        occurrence.startDate < rangeStart ? rangeStart : occurrence.startDate;
      const spanEnd =
        occurrence.endDate > rangeEnd ? rangeEnd : occurrence.endDate;
      let cursor = spanStart;
      let guard = 0;
      while (cursor <= spanEnd && guard < MAX_OCCURRENCE_SPAN_DAYS) {
        const list = byDay.get(cursor) ?? [];
        list.push({ colorCssVar, occurrence });
        byDay.set(cursor, list);
        cursor = addDaysIso(cursor, 1);
        guard += 1;
      }
    }
  }

  for (const entries of byDay.values()) {
    entries.sort(compareRenderedOccurrences);
  }
  return byDay;
}

function parseMinutes(clockTime: string | null): number | null {
  if (!clockTime || clockTime.length < 5) return null;
  const hours = Number(clockTime.slice(0, 2));
  const minutes = Number(clockTime.slice(3, 5));
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return null;
  return hours * 60 + minutes;
}

interface RawTimedBlock {
  readonly endMinutes: number;
  readonly entry: CalendarRenderedOccurrence;
  readonly startMinutes: number;
}

function layoutTimedCluster(
  cluster: ReadonlyArray<RawTimedBlock>,
): CalendarTimedBlock[] {
  const columnEndMinutes: number[] = [];
  const placed: Array<{ columnIndex: number; raw: RawTimedBlock }> = [];
  for (const raw of cluster) {
    let columnIndex = columnEndMinutes.findIndex(
      (endMinutes) => endMinutes <= raw.startMinutes,
    );
    if (columnIndex === -1) {
      columnIndex = columnEndMinutes.length;
      columnEndMinutes.push(raw.endMinutes);
    } else {
      columnEndMinutes[columnIndex] = raw.endMinutes;
    }
    placed.push({ columnIndex, raw });
  }
  const columnCount = Math.max(1, columnEndMinutes.length);
  return placed.map(({ columnIndex, raw }) => ({
    columnCount,
    columnIndex,
    entry: raw.entry,
    heightPercent:
      ((raw.endMinutes - raw.startMinutes) / MINUTES_PER_DAY) * 100,
    topPercent: (raw.startMinutes / MINUTES_PER_DAY) * 100,
  }));
}

export function buildTimedBlocksForDay(
  entries: ReadonlyArray<CalendarRenderedOccurrence>,
  dayIso: string,
): CalendarTimedBlock[] {
  const rawBlocks: RawTimedBlock[] = [];
  for (const entry of entries) {
    const { occurrence } = entry;
    if (occurrence.allDay || !occurrence.startTime) continue;
    const isStartDay = occurrence.startDate === dayIso;
    const isEndDay = occurrence.endDate === dayIso;
    const startMinutes = isStartDay
      ? (parseMinutes(occurrence.startTime) ?? 0)
      : 0;
    const rawEnd = isEndDay
      ? (parseMinutes(occurrence.endTime) ??
        startMinutes + DEFAULT_TIMED_DURATION_MINUTES)
      : MINUTES_PER_DAY;
    const endMinutes = Math.min(
      MINUTES_PER_DAY,
      Math.max(startMinutes + MIN_TIMED_BLOCK_MINUTES, rawEnd),
    );
    rawBlocks.push({ endMinutes, entry, startMinutes });
  }
  rawBlocks.sort(
    (a, b) =>
      a.startMinutes - b.startMinutes ||
      b.endMinutes - a.endMinutes ||
      compareLex(
        a.entry.occurrence.occurrenceKey,
        b.entry.occurrence.occurrenceKey,
      ),
  );

  const blocks: CalendarTimedBlock[] = [];
  let cluster: RawTimedBlock[] = [];
  let clusterMaxEnd = -1;
  for (const raw of rawBlocks) {
    if (cluster.length > 0 && raw.startMinutes >= clusterMaxEnd) {
      blocks.push(...layoutTimedCluster(cluster));
      cluster = [];
      clusterMaxEnd = -1;
    }
    cluster.push(raw);
    clusterMaxEnd = Math.max(clusterMaxEnd, raw.endMinutes);
  }
  if (cluster.length > 0) {
    blocks.push(...layoutTimedCluster(cluster));
  }
  return blocks;
}

export function partitionCalendarSources(
  sources: ReadonlyArray<CalendarSourceRow>,
  currentOrganizationId: string | null | undefined,
): {
  readonly myCalendars: CalendarSourceRow[];
  readonly sharedCalendars: CalendarSourceRow[];
} {
  const myCalendars: CalendarSourceRow[] = [];
  const sharedCalendars: CalendarSourceRow[] = [];
  for (const source of sources) {
    const isMine =
      source.organizationId.length === 0 ||
      currentOrganizationId === null ||
      currentOrganizationId === undefined ||
      source.organizationId === currentOrganizationId;
    if (isMine) {
      myCalendars.push(source);
    } else {
      sharedCalendars.push(source);
    }
  }
  return { myCalendars, sharedCalendars };
}
