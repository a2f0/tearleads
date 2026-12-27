import { normalizeIanaTimeZone, parsePositiveInt } from "./calendarIcsDateTime";

export interface IcsContentLine {
  readonly name: string;
  readonly params: ReadonlyMap<string, string>;
  readonly value: string;
}

export interface RawVevent {
  readonly description: string;
  readonly dtEnd?: IcsContentLine | undefined;
  readonly dtStart?: IcsContentLine | undefined;
  readonly duration?: string | undefined;
  readonly exdates: IcsContentLine[];
  readonly hasRdate: boolean;
  readonly location: string;
  readonly recurrenceId?: IcsContentLine | undefined;
  readonly rrule?: string | undefined;
  readonly status: string;
  readonly summary: string;
  readonly tearleadsWeekdayInterval?: number | null | undefined;
  readonly uid: string;
}

export interface ExtractedRawCalendar {
  readonly calendarName: string;
  readonly description: string;
  readonly rawEvents: RawVevent[];
  readonly sawCalendar: boolean;
  readonly timeZone: string;
}

function unfoldIcsLines(rawText: string): string[] {
  const withoutBom = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const normalized = withoutBom.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  const unfolded: string[] = [];
  for (const line of normalized.split("\n")) {
    if (
      (line.startsWith(" ") || line.startsWith("\t")) &&
      unfolded.length > 0
    ) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else if (line.length > 0) {
      unfolded.push(line);
    }
  }
  return unfolded;
}

function findUnquotedColon(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '"') inQuotes = !inQuotes;
    else if (line[i] === ":" && !inQuotes) return i;
  }
  return -1;
}

function splitUnquotedSemicolons(header: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < header.length; i += 1) {
    if (header[i] === '"') inQuotes = !inQuotes;
    else if (header[i] === ";" && !inQuotes) {
      segments.push(header.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(header.slice(start));
  return segments;
}

function stripOptionalQuotes(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

function parseContentLine(line: string): IcsContentLine | null {
  const colonIndex = findUnquotedColon(line);
  if (colonIndex <= 0) return null;

  const segments = splitUnquotedSemicolons(line.slice(0, colonIndex));
  const name = (segments[0] ?? "").trim().toUpperCase();
  if (name.length === 0) return null;

  const params = new Map<string, string>();
  for (let i = 1; i < segments.length; i += 1) {
    const segment = segments[i] ?? "";
    const eqIndex = segment.indexOf("=");
    if (eqIndex <= 0) continue;
    const paramName = segment.slice(0, eqIndex).trim().toUpperCase();
    const paramValue = stripOptionalQuotes(segment.slice(eqIndex + 1).trim());
    if (paramName.length > 0) params.set(paramName, paramValue);
  }
  return { name, params, value: line.slice(colonIndex + 1) };
}

function unescapeIcsText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "n" || next === "N") {
        out += "\n";
        i += 1;
        continue;
      }
      if (next === "\\" || next === "," || next === ";") {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function createEmptyRawVevent(): RawVevent {
  return {
    description: "",
    exdates: [],
    hasRdate: false,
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
    case "RDATE":
      return { ...event, hasRdate: true };
    case "RECURRENCE-ID":
      return { ...event, recurrenceId: line };
    case "EXDATE":
      // Mutate in place to avoid O(N^2) copying on files with many EXDATE lines.
      event.exdates.push(line);
      return event;
    case "X-TEARLEADS-WEEKDAY-INTERVAL":
      return {
        ...event,
        tearleadsWeekdayInterval: parsePositiveInt(line.value.trim(), 999),
      };
    default:
      return event;
  }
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

export function extractRawCalendar(icsText: string): ExtractedRawCalendar {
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
