import type { DocumentCalendarRecurrence } from "@tearleads/client-sdk";
import {
  addDaysClamped,
  addMonthsClamped,
  isoWeekdayFromDate,
  parseIcsDateOrDateTime,
} from "./calendarIcsDateTime";
import { addDaysIso } from "./calendarRecurrence";

export interface ParsedIcsRrule {
  readonly repeat: DocumentCalendarRecurrence;
  readonly repeatInterval: number;
  readonly repeatUntil: string;
  readonly warnings: ReadonlyArray<string>;
}

const WEEKDAYS_SET = new Set(["MO", "TU", "WE", "TH", "FR"]);
const VALID_WEEKDAY_SET = new Set(["SU", "MO", "TU", "WE", "TH", "FR", "SA"]);
const ICAL_WEEKDAY_BY_UTC_DAY = [
  "SU",
  "MO",
  "TU",
  "WE",
  "TH",
  "FR",
  "SA",
] as const;
const UNSUPPORTED_RRULE_PARTS = [
  "BYMONTH",
  "BYMONTHDAY",
  "BYSETPOS",
  "BYWEEKNO",
  "BYYEARDAY",
] as const;
const MAX_REPEAT_INTERVAL = 999;
const MAX_RRULE_COUNT = 5000;

function parseBoundedRruleInt(
  raw: string | undefined,
  max: number,
  label: string,
  warnings: string[],
): number | null {
  if (!raw || !/^\d+$/u.test(raw)) return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) return null;
  if (parsed > max) {
    warnings.push(`Clamped RRULE ${label}=${raw} to ${max}.`);
    return max;
  }
  return parsed;
}

/**
 * Computes the N-th weekday occurrence in O(1) arithmetic (clamped to
 * `MAX_CALENDAR_ISO_DATE`) so adversarial `COUNT`/`INTERVAL` inputs cannot
 * stall the UI thread.
 */
function advanceWeekdaysClamped(
  startDate: string,
  count: number,
  interval: number,
): string {
  const dow = isoWeekdayFromDate(startDate);
  const leadDays = dow === 6 ? 2 : dow === 0 ? 1 : 0;
  const firstDow = leadDays > 0 ? 0 : dow - 1;
  const weekdaySteps = (count - 1) * interval;
  const totalFromMonday = firstDow + weekdaySteps;
  const fullWeeks = Math.floor(totalFromMonday / 5);
  const dayInWeek = totalFromMonday % 5;
  const totalDays = leadDays + fullWeeks * 7 + dayInWeek - firstDow;
  return addDaysClamped(startDate, totalDays);
}

function computeUntilFromCount(
  repeat: DocumentCalendarRecurrence,
  startDate: string,
  interval: number,
  count: number,
  weeklyByDayCount: number,
): string {
  if (count <= 1) return startDate;
  const effectiveCount =
    repeat === "weekly" && weeklyByDayCount > 1
      ? Math.ceil(count / weeklyByDayCount)
      : count;
  const steps = Math.max(0, effectiveCount - 1);
  switch (repeat) {
    case "":
      return "";
    case "daily":
      return addDaysClamped(startDate, steps * interval);
    case "weekdays":
      return advanceWeekdaysClamped(startDate, count, interval);
    case "weekly":
      return addDaysClamped(startDate, steps * 7 * interval);
    case "monthly":
      return addMonthsClamped(startDate, steps * interval);
    case "yearly":
      return addMonthsClamped(startDate, steps * 12 * interval);
  }
}

function isExactWeekdaysList(days: ReadonlyArray<string>): boolean {
  return (
    days.length === 5 &&
    days.every((day) => WEEKDAYS_SET.has(day)) &&
    new Set(days).size === 5
  );
}

function parseByDayTokens(byDayRaw: string | undefined): string[] {
  if (!byDayRaw) return [];
  return byDayRaw
    .split(",")
    .map((token) => token.trim().toUpperCase())
    .filter((token) => token.length > 0);
}

interface RruleMapParams {
  readonly byDayRaw: string | undefined;
  readonly freq: string;
  readonly interval: number;
  readonly startDate: string;
  readonly tearleadsWeekdayInterval: number | null;
  readonly warnings: string[];
}

interface MappedRrule {
  readonly interval: number;
  readonly repeat: DocumentCalendarRecurrence;
  readonly weeklyByDayCount: number;
}

function resolveDailyOrWeeklyRepeat(
  params: RruleMapParams & { readonly freq: "DAILY" | "WEEKLY" },
): MappedRrule {
  const days = parseByDayTokens(params.byDayRaw);
  if (params.tearleadsWeekdayInterval !== null && isExactWeekdaysList(days)) {
    return {
      interval: params.tearleadsWeekdayInterval,
      repeat: "weekdays",
      weeklyByDayCount: 1,
    };
  }
  if (days.length === 0) {
    return {
      interval: params.interval,
      repeat: params.freq === "DAILY" ? "daily" : "weekly",
      weeklyByDayCount: 1,
    };
  }
  if (isExactWeekdaysList(days) && params.interval === 1) {
    return { interval: 1, repeat: "weekdays", weeklyByDayCount: 1 };
  }
  if (params.freq === "WEEKLY" && days.length === 1) {
    const startCode =
      ICAL_WEEKDAY_BY_UTC_DAY[isoWeekdayFromDate(params.startDate)];
    if (days[0] !== startCode) {
      params.warnings.push(
        `Simplified weekly recurrence (BYDAY=${params.byDayRaw}) to match start date weekday.`,
      );
    }
    return { interval: params.interval, repeat: "weekly", weeklyByDayCount: 1 };
  }
  const fallback = params.freq === "DAILY" ? "daily" : "weekly";
  const weeklyByDayCount =
    params.freq === "WEEKLY"
      ? Math.max(1, new Set(days.filter((d) => VALID_WEEKDAY_SET.has(d))).size)
      : 1;
  params.warnings.push(
    `Simplified ${fallback} recurrence (BYDAY=${params.byDayRaw}, INTERVAL=${params.interval}) to ${fallback}.`,
  );
  return { interval: params.interval, repeat: fallback, weeklyByDayCount };
}

function mapRruleFrequencyAndInterval(
  params: RruleMapParams,
): MappedRrule | null {
  if (params.freq === "DAILY" || params.freq === "WEEKLY") {
    return resolveDailyOrWeeklyRepeat({ ...params, freq: params.freq });
  }
  if (params.freq === "MONTHLY" || params.freq === "YEARLY") {
    const repeat = params.freq === "MONTHLY" ? "monthly" : "yearly";
    if (params.byDayRaw) {
      params.warnings.push(
        `Simplified recurrence rule with BYDAY=${params.byDayRaw} to ${repeat}.`,
      );
    }
    return { interval: params.interval, repeat, weeklyByDayCount: 1 };
  }
  params.warnings.push(
    `Unsupported recurrence frequency "${params.freq}" skipped.`,
  );
  return null;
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

function resolveExplicitUntilDate(params: {
  readonly eventTimeZone: string;
  readonly rawUntil: string;
  readonly startAllDay: boolean;
  readonly startDate: string;
  readonly startTime: string;
  readonly startUtcTime: string | undefined;
  readonly warnings: string[];
}): string {
  const compareInUtc =
    !params.startAllDay &&
    params.startUtcTime !== undefined &&
    params.rawUntil.trim().endsWith("Z");
  const untilTz =
    params.startAllDay || compareInUtc ? "UTC" : params.eventTimeZone;
  const parsedUntil = parseIcsDateOrDateTime(
    params.rawUntil,
    new Map(),
    untilTz,
    params.warnings,
    compareInUtc || untilTz.length === 0 ? "preserve-utc" : "convert",
  );
  if (!parsedUntil) {
    params.warnings.push(
      `Clamped invalid RRULE UNTIL "${params.rawUntil}" to start date (${params.startDate}).`,
    );
    return params.startDate;
  }
  let effectiveDate = parsedUntil.date;
  const referenceStartTime = compareInUtc
    ? (params.startUtcTime ?? "")
    : params.startTime;
  if (
    !params.startAllDay &&
    !parsedUntil.allDay &&
    referenceStartTime.length > 0 &&
    parsedUntil.time < referenceStartTime
  ) {
    effectiveDate = addDaysIso(effectiveDate, -1);
  }
  if (effectiveDate < params.startDate) {
    params.warnings.push(
      `Clamped RRULE UNTIL (${parsedUntil.date}) to start date (${params.startDate}).`,
    );
    return params.startDate;
  }
  return effectiveDate;
}

function resolveRruleUntil(params: {
  readonly eventTimeZone: string;
  readonly parts: ReadonlyMap<string, string>;
  readonly repeat: DocumentCalendarRecurrence;
  readonly repeatInterval: number;
  readonly startAllDay: boolean;
  readonly startDate: string;
  readonly startTime: string;
  readonly startUtcTime: string | undefined;
  readonly warnings: string[];
  readonly weeklyByDayCount: number;
}): string {
  const rawUntil = params.parts.get("UNTIL");
  if (rawUntil) {
    return resolveExplicitUntilDate({
      eventTimeZone: params.eventTimeZone,
      rawUntil,
      startAllDay: params.startAllDay,
      startDate: params.startDate,
      startTime: params.startTime,
      startUtcTime: params.startUtcTime,
      warnings: params.warnings,
    });
  }
  const count = parseBoundedRruleInt(
    params.parts.get("COUNT"),
    MAX_RRULE_COUNT,
    "COUNT",
    params.warnings,
  );
  return count === null
    ? ""
    : computeUntilFromCount(
        params.repeat,
        params.startDate,
        params.repeatInterval,
        count,
        params.weeklyByDayCount,
      );
}

function isRedundantRrulePart(
  part: (typeof UNSUPPORTED_RRULE_PARTS)[number],
  parts: ReadonlyMap<string, string>,
  repeat: DocumentCalendarRecurrence,
  startDate: string,
): boolean {
  const value = parts.get(part);
  if (!value || !/^\d+$/u.test(value)) return false;
  const num = Number(value);
  if (part === "BYMONTH" && repeat === "yearly") {
    return num === Number(startDate.slice(5, 7));
  }
  if (part === "BYMONTHDAY") {
    const startDay = Number(startDate.slice(8, 10));
    if (repeat === "monthly") return num === startDay;
    if (repeat === "yearly") {
      const byMonth = parts.get("BYMONTH");
      return (
        num === startDay &&
        byMonth !== undefined &&
        /^\d+$/u.test(byMonth) &&
        Number(byMonth) === Number(startDate.slice(5, 7))
      );
    }
  }
  return false;
}

function warnOnClampedAnchorDate(
  repeat: DocumentCalendarRecurrence,
  startDate: string,
  warnings: string[],
): void {
  if (repeat === "monthly") {
    const startDay = Number(startDate.slice(8, 10));
    if (startDay >= 29) {
      warnings.push(
        `Monthly recurrence starting on day ${startDay} will clamp to the last day of shorter months instead of skipping them.`,
      );
    }
  } else if (repeat === "yearly" && startDate.slice(5, 10) === "02-29") {
    warnings.push(
      "Yearly recurrence starting on Feb 29 will clamp to Feb 28 in non-leap years instead of skipping them.",
    );
  }
}

export function parseIcsRrule(params: {
  readonly eventTimeZone: string;
  readonly rawRrule: string;
  readonly startAllDay: boolean;
  readonly startDate: string;
  readonly startTime?: string | undefined;
  readonly startUtcTime?: string | undefined;
  readonly tearleadsWeekdayInterval?: number | null | undefined;
}): ParsedIcsRrule {
  const warnings: string[] = [];
  const parts = parseRruleSegments(params.rawRrule);
  const rawInterval =
    parseBoundedRruleInt(
      parts.get("INTERVAL"),
      MAX_REPEAT_INTERVAL,
      "INTERVAL",
      warnings,
    ) ?? 1;
  const mapped = mapRruleFrequencyAndInterval({
    byDayRaw: parts.get("BYDAY"),
    freq: parts.get("FREQ")?.toUpperCase() ?? "",
    interval: rawInterval,
    startDate: params.startDate,
    tearleadsWeekdayInterval: params.tearleadsWeekdayInterval ?? null,
    warnings,
  });
  if (!mapped) {
    return { repeat: "", repeatInterval: 1, repeatUntil: "", warnings };
  }
  warnOnClampedAnchorDate(mapped.repeat, params.startDate, warnings);
  for (const unsupported of UNSUPPORTED_RRULE_PARTS) {
    if (
      parts.has(unsupported) &&
      !isRedundantRrulePart(unsupported, parts, mapped.repeat, params.startDate)
    ) {
      warnings.push(
        `Simplified recurrence rule with ${unsupported} to ${mapped.repeat}.`,
      );
    }
  }
  const repeatUntil = resolveRruleUntil({
    eventTimeZone: params.eventTimeZone,
    parts,
    repeat: mapped.repeat,
    repeatInterval: mapped.interval,
    startAllDay: params.startAllDay,
    startDate: params.startDate,
    startTime: params.startTime ?? "",
    startUtcTime: params.startUtcTime,
    warnings,
    weeklyByDayCount: mapped.weeklyByDayCount,
  });
  return {
    repeat: mapped.repeat,
    repeatInterval: mapped.interval,
    repeatUntil,
    warnings,
  };
}
