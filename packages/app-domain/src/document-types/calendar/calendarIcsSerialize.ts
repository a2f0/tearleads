import { isValidIsoCalendarDate } from "@tearleads/client-sdk";
import {
  type CalendarEventRecord,
  compareCalendarEvents,
} from "./calendarEventFields";
import {
  formatLocalEndOfDayAsUtcUntil,
  normalizeIanaTimeZone,
} from "./calendarIcsDateTime";
import { addDaysIso } from "./calendarRecurrence";

const ICS_FOLD_LIMIT_OCTETS = 75;
const UTF8_ENCODER = new TextEncoder();

export interface SerializeCalendarToIcsInput {
  readonly calendarName?: string | undefined;
  readonly description?: string | undefined;
  readonly dtStamp?: Date | undefined;
  readonly events: ReadonlyArray<CalendarEventRecord>;
  readonly timeZone?: string | undefined;
  readonly uidDomain?: string | undefined;
}

export interface SerializedIcsCalendar {
  readonly icsText: string;
  readonly warnings: ReadonlyArray<string>;
}

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/gu, "\\\\")
    .replace(/\r\n/gu, "\n")
    .replace(/\r/gu, "\n")
    .replace(/\n/gu, "\\n")
    .replace(/;/gu, "\\;")
    .replace(/,/gu, "\\,");
}

function foldIcsLine(line: string): string {
  if (UTF8_ENCODER.encode(line).length <= ICS_FOLD_LIMIT_OCTETS) {
    return line;
  }
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = ICS_FOLD_LIMIT_OCTETS;
  for (const ch of line) {
    const chBytes = UTF8_ENCODER.encode(ch).length;
    if (current.length > 0 && currentBytes + chBytes > limit) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
      limit = ICS_FOLD_LIMIT_OCTETS - 1;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks.join("\r\n ");
}

function formatIcsDateCompact(dateIso: string): string {
  return dateIso.replace(/-/gu, "");
}

function formatIcsTimeCompact(clockTime: string): string {
  return `${clockTime.replace(":", "")}00`;
}

function formatDtStampUtc(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/**
 * Formats a timed DTSTART/DTEND property. Non-UTC IANA zones use `TZID=`
 * without synthetic `VTIMEZONE` tables (standard across modern IANA-aware
 * clients such as Apple Calendar, Google Calendar, Fastmail, and Thunderbird).
 */
function formatTimedProperty(
  name: string,
  dateIso: string,
  clockTime: string,
  timeZone: string,
): string {
  const compact = `${formatIcsDateCompact(dateIso)}T${formatIcsTimeCompact(clockTime)}`;
  if (timeZone === "UTC") return `${name}:${compact}Z`;
  if (timeZone.length > 0) return `${name};TZID=${timeZone}:${compact}`;
  return `${name}:${compact}`;
}

function formatEventRrule(
  event: CalendarEventRecord,
  timeZone: string,
  warnings: string[],
): string[] {
  if (event.repeat === "") return [];
  const parts: string[] = [];
  const extraLines: string[] = [];
  switch (event.repeat) {
    case "daily":
      parts.push("FREQ=DAILY");
      break;
    case "weekdays":
      if (event.repeatInterval > 1) {
        parts.push("FREQ=DAILY", "BYDAY=MO,TU,WE,TH,FR");
        extraLines.push(`X-TEARLEADS-WEEKDAY-INTERVAL:${event.repeatInterval}`);
        warnings.push(
          `Event "${event.title || "Untitled event"}" repeats every ${event.repeatInterval} weekdays; third-party calendar apps may approximate this schedule.`,
        );
      } else {
        parts.push("FREQ=WEEKLY", "BYDAY=MO,TU,WE,TH,FR");
      }
      break;
    case "weekly":
      parts.push("FREQ=WEEKLY");
      break;
    case "monthly": {
      parts.push("FREQ=MONTHLY");
      const startDay = Number(event.startDate.slice(8, 10));
      if (startDay >= 29) {
        warnings.push(
          `Event "${event.title || "Untitled event"}" repeats monthly on day ${startDay}; other calendar apps may skip shorter months instead of clamping to the last day.`,
        );
      }
      break;
    }
    case "yearly":
      parts.push("FREQ=YEARLY");
      if (event.startDate.slice(5, 10) === "02-29") {
        warnings.push(
          `Event "${event.title || "Untitled event"}" repeats yearly on Feb 29; other calendar apps may skip non-leap years instead of clamping to Feb 28.`,
        );
      }
      break;
  }
  if (event.repeatInterval > 1) {
    parts.push(`INTERVAL=${event.repeatInterval}`);
  }
  if (
    event.repeatUntil.length > 0 &&
    isValidIsoCalendarDate(event.repeatUntil)
  ) {
    const compactUntil = formatIcsDateCompact(event.repeatUntil);
    parts.push(
      event.allDay
        ? `UNTIL=${compactUntil}`
        : `UNTIL=${formatLocalEndOfDayAsUtcUntil(event.repeatUntil, timeZone)}`,
    );
  }
  return [`RRULE:${parts.join(";")}`, ...extraLines];
}

function formatEventExdate(
  event: CalendarEventRecord,
  timeZone: string,
): string | null {
  const validDates = event.exdates.filter((d) => isValidIsoCalendarDate(d));
  if (validDates.length === 0) return null;
  if (event.allDay) {
    return `EXDATE;VALUE=DATE:${validDates.map(formatIcsDateCompact).join(",")}`;
  }
  const timePart = formatIcsTimeCompact(event.startTime || "00:00");
  if (timeZone === "UTC") {
    return `EXDATE:${validDates.map((d) => `${formatIcsDateCompact(d)}T${timePart}Z`).join(",")}`;
  }
  if (timeZone.length > 0) {
    return `EXDATE;TZID=${timeZone}:${validDates.map((d) => `${formatIcsDateCompact(d)}T${timePart}`).join(",")}`;
  }
  return `EXDATE:${validDates.map((d) => `${formatIcsDateCompact(d)}T${timePart}`).join(",")}`;
}

function appendEventDateLines(
  lines: string[],
  event: CalendarEventRecord,
  endDate: string,
  eventTz: string,
  warnings: string[],
): void {
  if (event.allDay) {
    lines.push(`DTSTART;VALUE=DATE:${formatIcsDateCompact(event.startDate)}`);
    lines.push(
      `DTEND;VALUE=DATE:${formatIcsDateCompact(addDaysIso(endDate, 1))}`,
    );
    return;
  }
  lines.push(
    formatTimedProperty("DTSTART", event.startDate, event.startTime, eventTz),
  );
  if (event.endTime.length > 0) {
    lines.push(formatTimedProperty("DTEND", endDate, event.endTime, eventTz));
  } else if (endDate > event.startDate) {
    lines.push(formatTimedProperty("DTEND", endDate, "23:59", eventTz));
    warnings.push(
      `Event "${event.title || "Untitled event"}" spans multiple days without an end time; exported DTEND as 23:59 on ${endDate}.`,
    );
  }
}

function appendVeventLines(
  lines: string[],
  event: CalendarEventRecord,
  calendarTz: string,
  dtStamp: string,
  uidDomain: string,
  warnings: string[],
): void {
  if (!isValidIsoCalendarDate(event.startDate)) return;
  const endDate =
    event.endDate.length > 0 && event.endDate >= event.startDate
      ? event.endDate
      : event.startDate;
  const eventTz = normalizeIanaTimeZone(event.timeZone) || calendarTz;

  lines.push(
    "BEGIN:VEVENT",
    `UID:${event.id}@${uidDomain}`,
    `DTSTAMP:${dtStamp}`,
  );
  appendEventDateLines(lines, event, endDate, eventTz, warnings);
  lines.push(`SUMMARY:${escapeIcsText(event.title || "Untitled event")}`);
  if (event.location.trim().length > 0) {
    lines.push(`LOCATION:${escapeIcsText(event.location.trim())}`);
  }
  if (event.notes.trim().length > 0) {
    lines.push(`DESCRIPTION:${escapeIcsText(event.notes.trim())}`);
  }
  lines.push(...formatEventRrule(event, eventTz, warnings));
  const exdate = formatEventExdate(event, eventTz);
  if (exdate) lines.push(exdate);
  lines.push("END:VEVENT");
}

export function serializeCalendarToIcsWithWarnings(
  input: SerializeCalendarToIcsInput,
): SerializedIcsCalendar {
  const calendarTz = normalizeIanaTimeZone(input.timeZone);
  const dtStamp = formatDtStampUtc(input.dtStamp ?? new Date());
  const uidDomain = input.uidDomain ?? "tearleads.local";
  const warnings: string[] = [];
  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Tearleads//Calendar//EN",
    "CALSCALE:GREGORIAN",
  ];

  const trimmedName = input.calendarName?.trim() ?? "";
  if (trimmedName.length > 0) {
    lines.push(`X-WR-CALNAME:${escapeIcsText(trimmedName)}`);
  }
  const trimmedDesc = input.description?.trim() ?? "";
  if (trimmedDesc.length > 0) {
    lines.push(`X-WR-CALDESC:${escapeIcsText(trimmedDesc)}`);
  }
  if (calendarTz.length > 0) {
    lines.push(`X-WR-TIMEZONE:${calendarTz}`);
  }

  for (const event of [...input.events].sort(compareCalendarEvents)) {
    appendVeventLines(lines, event, calendarTz, dtStamp, uidDomain, warnings);
  }
  lines.push("END:VCALENDAR");
  return {
    icsText: `${lines.map(foldIcsLine).join("\r\n")}\r\n`,
    warnings: Array.from(new Set(warnings)),
  };
}

export function serializeCalendarToIcs(
  input: SerializeCalendarToIcsInput,
): string {
  return serializeCalendarToIcsWithWarnings(input).icsText;
}

export function buildCalendarIcsFilename(calendarName: string): string {
  const slug = calendarName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return `${slug.length > 0 ? slug.slice(0, 64) : "calendar"}.ics`;
}
