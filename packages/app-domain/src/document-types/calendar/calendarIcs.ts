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
  parsePositiveInt,
} from "./calendarIcsDateTime";
import {
  type IcsContentLine,
  parseContentLine,
  unescapeIcsText,
  unfoldIcsLines,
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

interface RawVevent {
  readonly description: string;
  readonly dtEnd?: IcsContentLine | undefined;
  readonly dtStart?: IcsContentLine | undefined;
  readonly duration?: string | undefined;
  readonly exdates: IcsContentLine[];
  readonly location: string;
  readonly recurrenceId?: IcsContentLine | undefined;
  readonly rrule?: string | undefined;
  readonly status: string;
  readonly summary: string;
  readonly tearleadsWeekdayInterval?: number | null | undefined;
  readonly uid: string;
}

interface ExtractedRawCalendar {
  readonly calendarName: string;
  readonly description: string;
  readonly rawEvents: RawVevent[];
  readonly sawCalendar: boolean;
  readonly timeZone: string;
}

function maxIsoDate(left: string, right: string): string {
  if (left >= right) return left;
  return right;
}

function createEmptyRawVevent(): RawVevent {
  return {
    description: "",
    exdates: [],
    location: "",
    status: "",
    summary: "",
    uid: "",
  };
}

function applyVeventLine(event: RawVevent, line: IcsContentLine): RawVevent {
  switch (line.name) {
    case "UID":
      return { ...event, uid: line.value.trim() };
    case "SUMMARY":
      return { ...event, summary: unescapeIcsText(line.value).trim() };
    case "DESCRIPTION":
      return { ...event, description: unescapeIcsText(line.value) };
    case "LOCATION":
      return { ...event, location: unescapeIcsText(line.value).trim() };
    case "STATUS":
      return { ...event, status: line.value.trim().toUpperCase() };
    case "DTSTART":
      return { ...event, dtStart: line };
    case "DTEND":
      return { ...event, dtEnd: line };
    case "DURATION":
      return { ...event, duration: line.value.trim() };
    case "RRULE":
      return { ...event, rrule: line.value.trim() };
    case "RECURRENCE-ID":
      return { ...event, recurrenceId: line };
    case "EXDATE":
      return { ...event, exdates: [...event.exdates, line] };
    case "X-TEARLEADS-WEEKDAY-INTERVAL":
      return {
        ...event,
        tearleadsWeekdayInterval: parsePositiveInt(line.value.trim(), 999),
      };
    default:
      return event;
  }
}

function parseExdateLines(
  exdateLines: ReadonlyArray<IcsContentLine>,
  fallbackTimeZone: string,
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
        fallbackTimeZone,
        warnings,
      );
      if (parsed && isValidIsoCalendarDate(parsed.date)) {
        dates.add(parsed.date);
      }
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
  const tz = start.timeZone || fallbackTimeZone;
  const rrule = raw.rrule
    ? parseIcsRrule({
        eventTimeZone: tz,
        rawRrule: raw.rrule,
        startAllDay: start.allDay,
        startDate: start.date,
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

function extractCalendarHeaderProp(
  header: {
    calendarName: string;
    description: string;
    timeZone: string;
  },
  parsed: IcsContentLine,
): void {
  if (parsed.name === "X-WR-CALNAME" && header.calendarName.length === 0) {
    header.calendarName = unescapeIcsText(parsed.value).trim();
  } else if (
    parsed.name === "X-WR-CALDESC" &&
    header.description.length === 0
  ) {
    header.description = unescapeIcsText(parsed.value).trim();
  } else if (parsed.name === "X-WR-TIMEZONE" && header.timeZone.length === 0) {
    header.timeZone = normalizeIanaTimeZone(parsed.value);
  }
}

interface RawCalendarScanState {
  calendarName: string;
  currentEvent: RawVevent | null;
  description: string;
  readonly rawEvents: RawVevent[];
  sawCalendar: boolean;
  readonly stack: string[];
  timeZone: string;
}

function handleBeginComponent(
  state: RawCalendarScanState,
  component: string,
): void {
  state.stack.push(component);
  if (component === "VCALENDAR") state.sawCalendar = true;
  else if (component === "VEVENT" && state.stack.length === 2) {
    state.currentEvent = createEmptyRawVevent();
  }
}

function handleEndComponent(
  state: RawCalendarScanState,
  component: string,
): void {
  if (
    component === "VEVENT" &&
    state.stack.length === 2 &&
    state.currentEvent
  ) {
    state.rawEvents.push(state.currentEvent);
    state.currentEvent = null;
  }
  if (state.stack[state.stack.length - 1] === component) {
    state.stack.pop();
  }
}

function stepRawCalendarLine(
  state: RawCalendarScanState,
  parsed: IcsContentLine,
): void {
  if (parsed.name === "BEGIN") {
    handleBeginComponent(state, parsed.value.trim().toUpperCase());
    return;
  }
  if (parsed.name === "END") {
    handleEndComponent(state, parsed.value.trim().toUpperCase());
    return;
  }
  const top = state.stack[state.stack.length - 1];
  if (top === "VCALENDAR" && state.stack.length === 1) {
    extractCalendarHeaderProp(state, parsed);
  } else if (
    top === "VEVENT" &&
    state.stack.length === 2 &&
    state.currentEvent
  ) {
    state.currentEvent = applyVeventLine(state.currentEvent, parsed);
  }
}

function extractRawCalendar(icsText: string): ExtractedRawCalendar {
  const state: RawCalendarScanState = {
    calendarName: "",
    currentEvent: null,
    description: "",
    rawEvents: [],
    sawCalendar: false,
    stack: [],
    timeZone: "",
  };
  for (const rawLine of unfoldIcsLines(icsText)) {
    const parsed = parseContentLine(rawLine);
    if (parsed) stepRawCalendarLine(state, parsed);
  }
  return {
    calendarName: state.calendarName,
    description: state.description,
    rawEvents: state.rawEvents,
    sawCalendar: state.sawCalendar,
    timeZone: state.timeZone,
  };
}

function collectOverrideDatesByUid(
  rawEvents: ReadonlyArray<RawVevent>,
  fallbackTimeZone: string,
  warnings: string[],
): Map<string, string[]> {
  const masterTzByUid = new Map<string, string>();
  for (const raw of rawEvents) {
    if (raw.recurrenceId || raw.uid.length === 0 || !raw.dtStart) continue;
    const tz = normalizeIanaTimeZone(raw.dtStart.params.get("TZID"));
    if (tz.length > 0 && !masterTzByUid.has(raw.uid)) {
      masterTzByUid.set(raw.uid, tz);
    }
  }
  const overrides = new Map<string, string[]>();
  for (const raw of rawEvents) {
    if (!raw.recurrenceId || raw.uid.length === 0) continue;
    const parsed = parseIcsDateOrDateTime(
      raw.recurrenceId.value,
      raw.recurrenceId.params,
      masterTzByUid.get(raw.uid) ?? fallbackTimeZone,
      warnings,
    );
    if (!parsed) continue;
    const list = overrides.get(raw.uid) ?? [];
    list.push(parsed.date);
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
