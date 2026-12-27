import {
  isValidCalendarClockTime,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";
import { isValidIanaTimeZone } from "./calendarDocumentDefinition";
import {
  addDaysIso,
  addMonthsAnchoredIso,
  diffDaysIso,
  MAX_CALENDAR_ISO_DATE,
} from "./calendarRecurrence";

export interface ParsedIcsDatePoint {
  readonly allDay: boolean;
  readonly date: string;
  readonly originalUtcTime?: string | undefined;
  readonly time: string;
  readonly timeZone: string;
}

export interface ParsedIcsDuration {
  readonly days: number;
  readonly minutes: number;
}

const DATE_ONLY_PATTERN = /^(\d{4})(\d{2})(\d{2})$/u;
const DATE_TIME_PATTERN = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/u;
const DURATION_PATTERN =
  /^([+-])?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/u;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function formatUtcInTimeZone(
  utcDate: Date,
  timeZone: string,
): { readonly date: string; readonly time: string } | null {
  try {
    const formatter = new Intl.DateTimeFormat("en-CA", {
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      month: "2-digit",
      timeZone,
      year: "numeric",
    });
    const parts = formatter.formatToParts(utcDate);
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((part) => part.type === type)?.value ?? "";
    const rawHour = get("hour");
    const date = `${get("year")}-${get("month")}-${get("day")}`;
    const time = `${rawHour === "24" ? "00" : rawHour}:${get("minute")}`;
    if (!isValidIsoCalendarDate(date) || !isValidCalendarClockTime(time)) {
      return null;
    }
    return { date, time };
  } catch {
    return null;
  }
}

function wallClockOffsetMs(utcMs: number, timeZone: string): number | null {
  const formatted = formatUtcInTimeZone(new Date(utcMs), timeZone);
  if (!formatted) return null;
  const second = new Date(utcMs).getUTCSeconds();
  const observedMs = Date.UTC(
    Number(formatted.date.slice(0, 4)),
    Number(formatted.date.slice(5, 7)) - 1,
    Number(formatted.date.slice(8, 10)),
    Number(formatted.time.slice(0, 2)),
    Number(formatted.time.slice(3, 5)),
    second,
  );
  return observedMs - utcMs;
}

function localWallClockToUtcDate(
  dateIso: string,
  clockTime: string,
  second: number,
  timeZone: string,
): Date | null {
  const year = Number(dateIso.slice(0, 4));
  const month = Number(dateIso.slice(5, 7));
  const day = Number(dateIso.slice(8, 10));
  const hour = Number(clockTime.slice(0, 2));
  const minute = Number(clockTime.slice(3, 5));
  const targetMs = Date.UTC(year, month - 1, day, hour, minute, second);
  if (timeZone === "UTC") return new Date(targetMs);
  const firstOffset = wallClockOffsetMs(targetMs, timeZone);
  if (firstOffset === null) return null;
  const firstGuess = targetMs - firstOffset;
  // Re-evaluate offset at the estimated instant so dates adjacent to a DST
  // transition (e.g. Australia/Sydney 2026-04-04 23:59) resolve accurately.
  const refinedOffset = wallClockOffsetMs(firstGuess, timeZone);
  return new Date(targetMs - (refinedOffset ?? firstOffset));
}

export function convertWallClockBetweenTimeZones(
  dateIso: string,
  clockTime: string,
  fromTimeZone: string,
  toTimeZone: string,
): { readonly date: string; readonly time: string } | null {
  if (fromTimeZone === toTimeZone) return { date: dateIso, time: clockTime };
  const utc = localWallClockToUtcDate(dateIso, clockTime, 0, fromTimeZone);
  if (!utc) return null;
  if (toTimeZone === "UTC") {
    return {
      date: `${String(utc.getUTCFullYear()).padStart(4, "0")}-${pad2(utc.getUTCMonth() + 1)}-${pad2(utc.getUTCDate())}`,
      time: `${pad2(utc.getUTCHours())}:${pad2(utc.getUTCMinutes())}`,
    };
  }
  return formatUtcInTimeZone(utc, toTimeZone);
}

export function formatLocalEndOfDayAsUtcUntil(
  dateIso: string,
  timeZone: string,
): string {
  const compact = dateIso.replace(/-/gu, "");
  if (timeZone.length === 0) return `${compact}T235959`;
  if (timeZone === "UTC") return `${compact}T235959Z`;

  const utc = localWallClockToUtcDate(dateIso, "23:59", 59, timeZone);
  if (!utc) return `${compact}T235959Z`;
  return (
    `${utc.getUTCFullYear()}${pad2(utc.getUTCMonth() + 1)}${pad2(utc.getUTCDate())}` +
    `T${pad2(utc.getUTCHours())}${pad2(utc.getUTCMinutes())}${pad2(utc.getUTCSeconds())}Z`
  );
}

export function normalizeIanaTimeZone(raw: string | undefined): string {
  const trimmed = raw?.trim() ?? "";
  if (trimmed.length === 0) return "";
  if (trimmed.toUpperCase() === "UTC" || trimmed.toUpperCase() === "GMT") {
    return "UTC";
  }
  return isValidIanaTimeZone(trimmed) ? trimmed : "";
}

export type IcsUtcConversionMode = "convert" | "preserve-utc" | "recurring";

export function detectLocalIanaTimeZone(): string {
  try {
    return normalizeIanaTimeZone(
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    );
  } catch {
    return "";
  }
}

function timeZoneObservesDst(timeZone: string, year: number): boolean {
  if (timeZone.length === 0 || timeZone === "UTC") return false;
  const jan = wallClockOffsetMs(Date.UTC(year, 0, 1, 12), timeZone);
  const jul = wallClockOffsetMs(Date.UTC(year, 6, 1, 12), timeZone);
  return jan !== null && jul !== null && jan !== jul;
}

function parseUtcDateTimePoint(params: {
  readonly clockTime: string;
  readonly fallbackTimeZone: string;
  readonly isoDate: string;
  readonly match: RegExpExecArray;
  readonly second: number;
  readonly utcMode: IcsUtcConversionMode;
  readonly warnings: string[];
}): ParsedIcsDatePoint {
  const { clockTime, isoDate, match, second, utcMode, warnings } = params;
  if (utcMode === "preserve-utc") {
    return {
      allDay: false,
      date: isoDate,
      originalUtcTime: clockTime,
      time: clockTime,
      timeZone: "UTC",
    };
  }
  const targetTz = normalizeIanaTimeZone(params.fallbackTimeZone);
  if (targetTz.length > 0 && targetTz !== "UTC") {
    const utcDate = new Date(
      Date.UTC(
        Number(match[1]),
        Number(match[2]) - 1,
        Number(match[3]),
        Number(match[4]),
        Number(match[5]),
        Math.min(59, second),
      ),
    );
    const converted = formatUtcInTimeZone(utcDate, targetTz);
    if (converted) {
      if (utcMode === "recurring" && converted.date !== isoDate) {
        warnings.push(
          `Kept recurring UTC event in UTC because converting to ${targetTz} shifts its date; calendar views display UTC clock times.`,
        );
        return {
          allDay: false,
          date: isoDate,
          originalUtcTime: clockTime,
          time: clockTime,
          timeZone: "UTC",
        };
      }
      if (
        utcMode === "recurring" &&
        timeZoneObservesDst(targetTz, Number(match[1]))
      ) {
        warnings.push(
          `Converted recurring UTC event to ${targetTz}; local clock time stays fixed across daylight saving changes.`,
        );
      }
      return {
        allDay: false,
        date: converted.date,
        originalUtcTime: clockTime,
        time: converted.time,
        timeZone: targetTz,
      };
    }
  }
  if (targetTz !== "UTC") {
    warnings.push(
      "Imported UTC time without a calendar time zone; calendar views display UTC clock times.",
    );
  }
  return {
    allDay: false,
    date: isoDate,
    originalUtcTime: clockTime,
    time: clockTime,
    timeZone: "UTC",
  };
}

function resolveNonUtcTimeZone(
  rawTzid: string,
  fallbackTimeZone: string,
  warnings: string[],
): string {
  const normalized = normalizeIanaTimeZone(rawTzid);
  if (rawTzid.length > 0 && normalized.length === 0) {
    warnings.push(
      `Unsupported time zone "${rawTzid}" imported as floating local time.`,
    );
    return "";
  }
  return normalized.length > 0
    ? normalized
    : normalizeIanaTimeZone(fallbackTimeZone);
}

export function parseIcsDateOrDateTime(
  rawValue: string,
  params: ReadonlyMap<string, string>,
  fallbackTimeZone: string,
  warnings: string[],
  utcMode: IcsUtcConversionMode = "convert",
): ParsedIcsDatePoint | null {
  const value = rawValue.trim();
  const valueType = (params.get("VALUE") ?? "").toUpperCase();
  const dateMatch = DATE_ONLY_PATTERN.exec(value);
  if (dateMatch || valueType === "DATE") {
    if (!dateMatch) return null;
    const date = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
    return isValidIsoCalendarDate(date)
      ? { allDay: true, date, time: "", timeZone: "" }
      : null;
  }

  const dtMatch = DATE_TIME_PATTERN.exec(value);
  if (!dtMatch) return null;
  const second = Number(dtMatch[6]);
  const isoDate = `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}`;
  const clockTime = `${dtMatch[4]}:${dtMatch[5]}`;
  if (
    !isValidIsoCalendarDate(isoDate) ||
    !isValidCalendarClockTime(clockTime) ||
    second > 60
  ) {
    return null;
  }

  if (dtMatch[7] === "Z") {
    return parseUtcDateTimePoint({
      clockTime,
      fallbackTimeZone,
      isoDate,
      match: dtMatch,
      second,
      utcMode,
      warnings,
    });
  }
  const timeZone = resolveNonUtcTimeZone(
    params.get("TZID")?.trim() ?? "",
    fallbackTimeZone,
    warnings,
  );
  return { allDay: false, date: isoDate, time: clockTime, timeZone };
}

export function parseIcsDuration(rawValue: string): ParsedIcsDuration | null {
  const match = DURATION_PATTERN.exec(rawValue.trim());
  if (!match || match[1] === "-") return null;
  const days = Number(match[2] ?? "0") * 7 + Number(match[3] ?? "0");
  const minutes =
    Number(match[4] ?? "0") * 60 +
    Number(match[5] ?? "0") +
    Math.floor(Number(match[6] ?? "0") / 60);
  return { days, minutes };
}

export function addDaysClamped(startDate: string, days: number): string {
  if (days <= 0) return startDate;
  const maxRemaining = diffDaysIso(startDate, MAX_CALENDAR_ISO_DATE);
  return days >= maxRemaining
    ? MAX_CALENDAR_ISO_DATE
    : addDaysIso(startDate, days);
}

export function addMonthsClamped(startDate: string, months: number): string {
  if (months <= 0) return startDate;
  const startYear = Number(startDate.slice(0, 4));
  const startMonth = Number(startDate.slice(5, 7));
  const maxMonths = (9999 - startYear) * 12 + (12 - startMonth);
  return months >= maxMonths
    ? MAX_CALENDAR_ISO_DATE
    : addMonthsAnchoredIso(startDate, months);
}

export function applyIcsDuration(
  start: ParsedIcsDatePoint,
  duration: ParsedIcsDuration,
): { readonly endDate: string; readonly endTime: string } {
  if (start.allDay) {
    return {
      endDate: addDaysClamped(start.date, Math.max(1, duration.days) - 1),
      endTime: "",
    };
  }
  const startTotalMinutes =
    Number(start.time.slice(0, 2)) * 60 +
    Number(start.time.slice(3, 5)) +
    duration.minutes;
  const overflowDays = Math.floor(startTotalMinutes / 1440);
  const minuteOfDay = ((startTotalMinutes % 1440) + 1440) % 1440;
  return {
    endDate: addDaysClamped(start.date, duration.days + overflowDays),
    endTime: `${pad2(Math.floor(minuteOfDay / 60))}:${pad2(minuteOfDay % 60)}`,
  };
}

export function isoWeekdayFromDate(dateIso: string): number {
  return new Date(
    Date.UTC(
      Number(dateIso.slice(0, 4)),
      Number(dateIso.slice(5, 7)) - 1,
      Number(dateIso.slice(8, 10)),
    ),
  ).getUTCDay();
}

export function parsePositiveInt(
  raw: string | undefined,
  max: number,
): number | null {
  if (!raw || !/^\d+$/u.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(max, parsed) : null;
}
