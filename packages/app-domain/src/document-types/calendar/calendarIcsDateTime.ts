import {
  type DocumentCalendarRecurrence,
  isValidCalendarClockTime,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";
import { isValidIanaTimeZone } from "./calendarDocumentDefinition";
import { addDaysIso, addMonthsAnchoredIso } from "./calendarRecurrence";

export interface ParsedIcsDatePoint {
  readonly allDay: boolean;
  readonly date: string;
  readonly time: string;
  readonly timeZone: string;
}

export interface ParsedIcsDuration {
  readonly days: number;
  readonly minutes: number;
}

export interface ParsedIcsRrule {
  readonly repeat: DocumentCalendarRecurrence;
  readonly repeatInterval: number;
  readonly repeatUntil: string;
  readonly warnings: ReadonlyArray<string>;
}

const DATE_ONLY_PATTERN = /^(\d{4})(\d{2})(\d{2})$/u;
const DATE_TIME_PATTERN = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/u;
const DURATION_PATTERN =
  /^([+-])?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/u;

const WEEKDAYS_SET = new Set(["MO", "TU", "WE", "TH", "FR"]);
const UNSUPPORTED_RRULE_PARTS = [
  "BYMONTH",
  "BYMONTHDAY",
  "BYSETPOS",
  "BYWEEKNO",
  "BYYEARDAY",
] as const;
const MAX_REPEAT_INTERVAL = 999;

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

export function formatLocalEndOfDayAsUtcUntil(
  dateIso: string,
  timeZone: string,
): string {
  const compact = dateIso.replace(/-/gu, "");
  if (timeZone.length === 0) return `${compact}T235959`;
  if (timeZone === "UTC") return `${compact}T235959Z`;

  const year = Number(dateIso.slice(0, 4));
  const month = Number(dateIso.slice(5, 7));
  const day = Number(dateIso.slice(8, 10));
  const targetMs = Date.UTC(year, month - 1, day, 23, 59, 59);
  const formatted = formatUtcInTimeZone(new Date(targetMs), timeZone);
  if (!formatted) return `${compact}T235959Z`;

  const observedMs = Date.UTC(
    Number(formatted.date.slice(0, 4)),
    Number(formatted.date.slice(5, 7)) - 1,
    Number(formatted.date.slice(8, 10)),
    Number(formatted.time.slice(0, 2)),
    Number(formatted.time.slice(3, 5)),
    59,
  );
  const utc = new Date(targetMs - (observedMs - targetMs));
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

function parseUtcDateTimePoint(
  match: RegExpExecArray,
  isoDate: string,
  clockTime: string,
  second: number,
  fallbackTimeZone: string,
): ParsedIcsDatePoint {
  const targetTz = normalizeIanaTimeZone(fallbackTimeZone);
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
      return {
        allDay: false,
        date: converted.date,
        time: converted.time,
        timeZone: targetTz,
      };
    }
  }
  return { allDay: false, date: isoDate, time: clockTime, timeZone: "UTC" };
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
    return parseUtcDateTimePoint(
      dtMatch,
      isoDate,
      clockTime,
      second,
      fallbackTimeZone,
    );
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

export function applyIcsDuration(
  start: ParsedIcsDatePoint,
  duration: ParsedIcsDuration,
): { readonly endDate: string; readonly endTime: string } {
  if (start.allDay) {
    const inclusiveDays = Math.max(1, duration.days) - 1;
    return {
      endDate:
        inclusiveDays > 0 ? addDaysIso(start.date, inclusiveDays) : start.date,
      endTime: "",
    };
  }
  const startTotalMinutes =
    Number(start.time.slice(0, 2)) * 60 +
    Number(start.time.slice(3, 5)) +
    duration.minutes;
  const overflowDays = Math.floor(startTotalMinutes / 1440);
  const minuteOfDay = ((startTotalMinutes % 1440) + 1440) % 1440;
  const totalDayDelta = duration.days + overflowDays;
  return {
    endDate:
      totalDayDelta > 0 ? addDaysIso(start.date, totalDayDelta) : start.date,
    endTime: `${pad2(Math.floor(minuteOfDay / 60))}:${pad2(minuteOfDay % 60)}`,
  };
}

function isoWeekdayFromDate(dateIso: string): number {
  return new Date(
    Date.UTC(
      Number(dateIso.slice(0, 4)),
      Number(dateIso.slice(5, 7)) - 1,
      Number(dateIso.slice(8, 10)),
    ),
  ).getUTCDay();
}

function advanceWeekdays(
  startDate: string,
  count: number,
  interval: number,
): string {
  let current = startDate;
  let seen = 0;
  let weekdayOffset = 0;
  const limit = count * interval * 7 + 14;
  for (let step = 0; step < limit; step += 1) {
    const dow = isoWeekdayFromDate(current);
    if (dow >= 1 && dow <= 5) {
      if (weekdayOffset % interval === 0) {
        seen += 1;
        if (seen >= count) return current;
      }
      weekdayOffset += 1;
    }
    current = addDaysIso(current, 1);
  }
  return current;
}

function computeUntilFromCount(
  repeat: DocumentCalendarRecurrence,
  startDate: string,
  interval: number,
  count: number,
): string {
  if (count <= 1) return startDate;
  const steps = count - 1;
  switch (repeat) {
    case "":
      return "";
    case "daily":
      return addDaysIso(startDate, steps * interval);
    case "weekdays":
      return advanceWeekdays(startDate, count, interval);
    case "weekly":
      return addDaysIso(startDate, steps * 7 * interval);
    case "monthly":
      return addMonthsAnchoredIso(startDate, steps * interval);
    case "yearly":
      return addMonthsAnchoredIso(startDate, steps * 12 * interval);
  }
}

function mapRruleFrequency(
  freq: string,
  byDayRaw: string | undefined,
  warnings: string[],
): DocumentCalendarRecurrence | null {
  switch (freq) {
    case "DAILY":
      return "daily";
    case "WEEKLY": {
      if (!byDayRaw) return "weekly";
      const days = byDayRaw
        .split(",")
        .map((token) => token.trim().toUpperCase())
        .filter((token) => token.length > 0);
      if (
        days.length === 5 &&
        days.every((day) => WEEKDAYS_SET.has(day)) &&
        new Set(days).size === 5
      ) {
        return "weekdays";
      }
      if (days.length > 1) {
        warnings.push(
          `Simplified multi-day weekly recurrence (BYDAY=${byDayRaw}) to weekly.`,
        );
      }
      return "weekly";
    }
    case "MONTHLY":
      return "monthly";
    case "YEARLY":
      return "yearly";
    default:
      warnings.push(`Unsupported recurrence frequency "${freq}" skipped.`);
      return null;
  }
}

function parseRruleSegments(rawRrule: string): Map<string, string> {
  const parts = new Map<string, string>();
  for (const segment of rawRrule.trim().split(";")) {
    const eqIndex = segment.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = segment.slice(0, eqIndex).trim().toUpperCase();
    const val = segment.slice(eqIndex + 1).trim();
    if (key.length > 0 && val.length > 0) parts.set(key, val);
  }
  return parts;
}

function parsePositiveInt(raw: string | undefined, max: number): number | null {
  if (!raw || !/^\d+$/u.test(raw)) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 1 ? Math.min(max, parsed) : null;
}

function resolveRruleUntil(params: {
  readonly eventTimeZone: string;
  readonly parts: ReadonlyMap<string, string>;
  readonly repeat: DocumentCalendarRecurrence;
  readonly repeatInterval: number;
  readonly startDate: string;
  readonly warnings: string[];
}): string {
  const rawUntil = params.parts.get("UNTIL");
  if (rawUntil) {
    const parsedUntil = parseIcsDateOrDateTime(
      rawUntil,
      new Map(),
      params.eventTimeZone,
      params.warnings,
    );
    return parsedUntil && parsedUntil.date >= params.startDate
      ? parsedUntil.date
      : "";
  }
  const count = parsePositiveInt(params.parts.get("COUNT"), 5000);
  return count === null
    ? ""
    : computeUntilFromCount(
        params.repeat,
        params.startDate,
        params.repeatInterval,
        count,
      );
}

export function parseIcsRrule(
  rawRrule: string,
  startDate: string,
  eventTimeZone: string,
): ParsedIcsRrule {
  const warnings: string[] = [];
  const parts = parseRruleSegments(rawRrule);
  const repeat = mapRruleFrequency(
    parts.get("FREQ")?.toUpperCase() ?? "",
    parts.get("BYDAY"),
    warnings,
  );
  if (!repeat) {
    return { repeat: "", repeatInterval: 1, repeatUntil: "", warnings };
  }
  for (const unsupported of UNSUPPORTED_RRULE_PARTS) {
    if (parts.has(unsupported)) {
      warnings.push(
        `Simplified recurrence rule with ${unsupported} to ${repeat}.`,
      );
    }
  }
  const repeatInterval =
    parsePositiveInt(parts.get("INTERVAL"), MAX_REPEAT_INTERVAL) ?? 1;
  const repeatUntil = resolveRruleUntil({
    eventTimeZone,
    parts,
    repeat,
    repeatInterval,
    startDate,
    warnings,
  });
  return { repeat, repeatInterval, repeatUntil, warnings };
}
