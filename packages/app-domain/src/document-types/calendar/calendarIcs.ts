import { isValidIsoCalendarDate } from "@tearleads/client-sdk";
import {
  type CalendarEventDraft,
  validateCalendarEventDraft,
} from "./calendarEventFields";
import {
  applyIcsDuration,
  convertWallClockBetweenTimeZones,
  normalizeIanaTimeZone,
  type ParsedIcsDatePoint,
  parseIcsDateOrDateTime,
  parseIcsDuration,
} from "./calendarIcsDateTime";
import {
  extractRawCalendar,
  type IcsContentLine,
  type RawVevent,
} from "./calendarIcsLines";
import { parseIcsRrule } from "./calendarIcsRrule";
import {
  buildCalendarIcsFilename,
  type SerializeCalendarToIcsInput,
  type SerializedIcsCalendar,
  serializeCalendarToIcs,
  serializeCalendarToIcsWithWarnings,
} from "./calendarIcsSerialize";
import { addDaysIso } from "./calendarRecurrence";

export {
  buildCalendarIcsFilename,
  type SerializeCalendarToIcsInput,
  type SerializedIcsCalendar,
  serializeCalendarToIcs,
  serializeCalendarToIcsWithWarnings,
};

export const ICS_MIME_TYPE = "text/calendar;charset=utf-8";

export interface ParsedIcsCalendar {
  readonly calendarName: string;
  readonly description: string;
  readonly events: ReadonlyArray<CalendarEventDraft>;
  readonly skippedCount: number;
  readonly timeZone: string;
  readonly warnings: ReadonlyArray<string>;
}

export interface ParseIcsOptions {
  readonly defaultTimeZone?: string | undefined;
}

function maxIsoDate(left: string, right: string): string {
  if (left >= right) return left;
  return right;
}

function resolveDateInTargetZone(
  parsed: ParsedIcsDatePoint,
  targetTimeZone: string,
): string {
  if (
    !parsed.allDay &&
    targetTimeZone.length > 0 &&
    parsed.timeZone.length > 0 &&
    parsed.timeZone !== targetTimeZone
  ) {
    const converted = convertWallClockBetweenTimeZones(
      parsed.date,
      parsed.time,
      parsed.timeZone,
      targetTimeZone,
    );
    if (converted) return converted.date;
  }
  return parsed.date;
}

function parseExdateLines(
  exdateLines: ReadonlyArray<IcsContentLine>,
  eventTimeZone: string,
  warnings: string[],
): string[] {
  const dates = new Set<string>();
  for (const line of exdateLines) {
    for (const token of line.value.split(",")) {
      const trimmed = token.trim();
      if (trimmed.length === 0) continue;
      const parsed = parseIcsDateOrDateTime(
        trimmed,
        line.params,
        eventTimeZone,
        warnings,
      );
      if (!parsed) continue;
      const date = resolveDateInTargetZone(parsed, eventTimeZone);
      if (isValidIsoCalendarDate(date)) dates.add(date);
    }
  }
  return Array.from(dates).sort();
}

function resolveDtEndRange(
  dtEnd: IcsContentLine,
  start: ParsedIcsDatePoint,
  fallbackTimeZone: string,
  warnings: string[],
): { readonly endDate: string; readonly endTime: string } {
  const end = parseIcsDateOrDateTime(
    dtEnd.value,
    dtEnd.params,
    start.timeZone || fallbackTimeZone,
    warnings,
  );
  if (!end) return { endDate: start.date, endTime: "" };
  if (start.allDay) {
    return {
      endDate: maxIsoDate(addDaysIso(end.date, -1), start.date),
      endTime: "",
    };
  }
  let resolvedEndDate = end.date;
  let resolvedEndTime = end.allDay ? "" : end.time;
  if (
    !end.allDay &&
    start.timeZone.length > 0 &&
    end.timeZone.length > 0 &&
    end.timeZone !== start.timeZone
  ) {
    const converted = convertWallClockBetweenTimeZones(
      end.date,
      end.time,
      end.timeZone,
      start.timeZone,
    );
    if (converted) {
      resolvedEndDate = converted.date;
      resolvedEndTime = converted.time;
    } else {
      warnings.push(
        `Could not convert end time zone "${end.timeZone}" to "${start.timeZone}".`,
      );
    }
  }
  const endDate = maxIsoDate(resolvedEndDate, start.date);
  const endTime =
    endDate === start.date &&
    resolvedEndTime.length > 0 &&
    resolvedEndTime < start.time
      ? ""
      : resolvedEndTime;
  return { endDate, endTime };
}

function resolveEndDateAndTime(
  raw: RawVevent,
  start: ParsedIcsDatePoint,
  fallbackTimeZone: string,
  warnings: string[],
): { readonly endDate: string; readonly endTime: string } {
  if (raw.dtEnd) {
    return resolveDtEndRange(raw.dtEnd, start, fallbackTimeZone, warnings);
  }
  if (raw.duration) {
    const parsedDuration = parseIcsDuration(raw.duration);
    if (parsedDuration) return applyIcsDuration(start, parsedDuration);
  }
  return { endDate: start.date, endTime: "" };
}

function resolveEventRecurrence(
  raw: RawVevent,
  start: ParsedIcsDatePoint,
  fallbackTimeZone: string,
  extraExdates: ReadonlyArray<string>,
  warnings: string[],
) {
  if (raw.hasRdate) {
    warnings.push(
      `Simplified event "${raw.summary || raw.uid || "Untitled"}": RDATE recurrence dates are not supported.`,
    );
  }
  const tz = start.timeZone || fallbackTimeZone;
  const rrule = raw.rrule
    ? parseIcsRrule({
        eventTimeZone: tz,
        rawRrule: raw.rrule,
        startAllDay: start.allDay,
        startDate: start.date,
        startTime: start.time,
        tearleadsWeekdayInterval: raw.tearleadsWeekdayInterval,
      })
    : null;
  if (rrule) warnings.push(...rrule.warnings);
  const repeat = rrule?.repeat ?? "";
  const exdates =
    repeat === ""
      ? []
      : Array.from(
          new Set([
            ...parseExdateLines(raw.exdates, tz, warnings),
            ...extraExdates,
          ]),
        ).sort();
  return {
    exdates,
    repeat,
    repeatInterval: rrule?.repeatInterval ?? 1,
    repeatUntil: rrule?.repeatUntil ?? "",
  };
}

function convertRawVevent(
  raw: RawVevent,
  fallbackTimeZone: string,
  extraExdates: ReadonlyArray<string>,
  warnings: string[],
): CalendarEventDraft | null {
  const label = raw.summary || raw.uid || "Untitled";
  if (!raw.dtStart) {
    warnings.push(`Skipped event "${label}" with missing DTSTART.`);
    return null;
  }
  const start = parseIcsDateOrDateTime(
    raw.dtStart.value,
    raw.dtStart.params,
    fallbackTimeZone,
    warnings,
    Boolean(raw.rrule),
  );
  if (!start) {
    warnings.push(`Skipped event "${label}" with invalid DTSTART.`);
    return null;
  }

  const { endDate, endTime } = resolveEndDateAndTime(
    raw,
    start,
    fallbackTimeZone,
    warnings,
  );
  const recurrence = resolveEventRecurrence(
    raw,
    start,
    fallbackTimeZone,
    extraExdates,
    warnings,
  );
  const draft: CalendarEventDraft = {
    allDay: start.allDay,
    endDate,
    endTime: start.allDay ? "" : endTime,
    ...recurrence,
    location: raw.location,
    notes: raw.description.trim(),
    startDate: start.date,
    startTime: start.allDay ? "" : start.time,
    timeZone: start.allDay ? "" : start.timeZone,
    title: raw.summary.length > 0 ? raw.summary : "Untitled event",
  };
  const validationError = validateCalendarEventDraft(draft);
  if (validationError !== null) {
    warnings.push(`Skipped event "${draft.title}": ${validationError}`);
    return null;
  }
  return draft;
}

function collectMasterTimeZonesByUid(
  rawEvents: ReadonlyArray<RawVevent>,
): Map<string, string> {
  const masterTzByUid = new Map<string, string>();
  for (const raw of rawEvents) {
    if (raw.recurrenceId || raw.uid.length === 0 || !raw.dtStart) continue;
    const tz =
      raw.rrule && raw.dtStart.value.trim().endsWith("Z")
        ? "UTC"
        : normalizeIanaTimeZone(raw.dtStart.params.get("TZID"));
    if (tz.length > 0 && !masterTzByUid.has(raw.uid)) {
      masterTzByUid.set(raw.uid, tz);
    }
  }
  return masterTzByUid;
}

function collectOverrideDatesByUid(
  rawEvents: ReadonlyArray<RawVevent>,
  fallbackTimeZone: string,
  warnings: string[],
): Map<string, string[]> {
  const masterTzByUid = collectMasterTimeZonesByUid(rawEvents);
  const overrides = new Map<string, string[]>();
  for (const raw of rawEvents) {
    if (!raw.recurrenceId || raw.uid.length === 0) continue;
    const masterTz = masterTzByUid.get(raw.uid) ?? fallbackTimeZone;
    const parsed = parseIcsDateOrDateTime(
      raw.recurrenceId.value,
      raw.recurrenceId.params,
      masterTz,
      warnings,
    );
    if (!parsed) continue;
    const date = resolveDateInTargetZone(parsed, masterTz);
    const list = overrides.get(raw.uid) ?? [];
    list.push(date);
    overrides.set(raw.uid, list);
  }
  return overrides;
}

export function parseIcsCalendar(
  icsText: string,
  options: ParseIcsOptions = {},
): ParsedIcsCalendar {
  const extracted = extractRawCalendar(icsText);
  const warnings: string[] = [];
  if (!extracted.sawCalendar) {
    warnings.push("File does not contain a VCALENDAR header.");
  }
  const fallbackTimeZone =
    extracted.timeZone || normalizeIanaTimeZone(options.defaultTimeZone);
  const overrides = collectOverrideDatesByUid(
    extracted.rawEvents,
    fallbackTimeZone,
    warnings,
  );

  const events: CalendarEventDraft[] = [];
  let skippedCount = 0;
  for (const raw of extracted.rawEvents) {
    if (raw.status === "CANCELLED") {
      skippedCount += 1;
      continue;
    }
    const extraExdates =
      !raw.recurrenceId && raw.uid.length > 0
        ? (overrides.get(raw.uid) ?? [])
        : [];
    const converted = convertRawVevent(
      raw,
      fallbackTimeZone,
      extraExdates,
      warnings,
    );
    if (converted) events.push(converted);
    else skippedCount += 1;
  }

  return {
    calendarName: extracted.calendarName,
    description: extracted.description,
    events,
    skippedCount,
    timeZone: extracted.timeZone,
    warnings: Array.from(new Set(warnings)),
  };
}
