import {
  type DocumentCalendarRecurrence,
  type DocumentRowSummary,
  isDocumentCalendarRecurrence,
  isValidCalendarClockTime,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";

export const CALENDAR_EVENT_FIELDS = {
  allDay: "allDay",
  endDate: "endDate",
  endTime: "endTime",
  exdates: "exdates",
  location: "location",
  notes: "notes",
  repeat: "repeat",
  repeatInterval: "repeatInterval",
  repeatUntil: "repeatUntil",
  startDate: "startDate",
  startTime: "startTime",
  timeZone: "timeZone",
  title: "title",
} as const;

export const CALENDAR_REPEAT_OPTIONS: ReadonlyArray<{
  readonly label: string;
  readonly value: DocumentCalendarRecurrence;
}> = [
  { label: "Does not repeat", value: "" },
  { label: "Daily", value: "daily" },
  { label: "Weekdays (Mon–Fri)", value: "weekdays" },
  { label: "Weekly", value: "weekly" },
  { label: "Monthly", value: "monthly" },
  { label: "Yearly", value: "yearly" },
];

export interface CalendarEventDraft {
  readonly allDay: boolean;
  readonly endDate: string;
  readonly endTime: string;
  readonly exdates: ReadonlyArray<string>;
  readonly location: string;
  readonly notes: string;
  readonly repeat: DocumentCalendarRecurrence;
  readonly repeatInterval: number;
  readonly repeatUntil: string;
  readonly startDate: string;
  readonly startTime: string;
  readonly timeZone: string;
  readonly title: string;
}

export interface CalendarEventRecord extends CalendarEventDraft {
  readonly id: string;
}

export function calendarRepeatLabel(
  repeat: DocumentCalendarRecurrence,
  interval = 1,
): string {
  if (repeat === "") return "";
  if (interval <= 1) {
    return (
      CALENDAR_REPEAT_OPTIONS.find((option) => option.value === repeat)
        ?.label ?? repeat
    );
  }
  switch (repeat) {
    case "daily":
      return `Every ${interval} days`;
    case "weekdays":
      return `Every ${interval} weekdays`;
    case "weekly":
      return `Every ${interval} weeks`;
    case "monthly":
      return `Every ${interval} months`;
    case "yearly":
      return `Every ${interval} years`;
  }
}

export function createEmptyCalendarEventDraft(
  startDate: string,
): CalendarEventDraft {
  return {
    allDay: true,
    endDate: startDate,
    endTime: "",
    exdates: [],
    location: "",
    notes: "",
    repeat: "",
    repeatInterval: 1,
    repeatUntil: "",
    startDate,
    startTime: "",
    timeZone: "",
    title: "",
  };
}

function parseRepeatInterval(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/u.test(trimmed)) return 1;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1) return 1;
  return Math.min(999, parsed);
}

function parseExdates(raw: string): string[] {
  if (raw.trim().length === 0) return [];
  return Array.from(
    new Set(
      raw
        .split(",")
        .map((part) => part.trim())
        .filter((part) => isValidIsoCalendarDate(part)),
    ),
  ).sort();
}

export function readCalendarEventFromRow(
  row: DocumentRowSummary,
): CalendarEventRecord {
  const cell = (key: string) => row.fields[key] ?? "";
  const rawRepeat = cell(CALENDAR_EVENT_FIELDS.repeat).trim();
  const repeat: DocumentCalendarRecurrence = isDocumentCalendarRecurrence(
    rawRepeat,
  )
    ? rawRepeat
    : "";
  const startDate = cell(CALENDAR_EVENT_FIELDS.startDate).trim();
  const rawEndDate = cell(CALENDAR_EVENT_FIELDS.endDate).trim();
  const endDate = rawEndDate.length > 0 ? rawEndDate : startDate;
  const rawStartTime = cell(CALENDAR_EVENT_FIELDS.startTime).trim();
  const rawEndTime = cell(CALENDAR_EVENT_FIELDS.endTime).trim();
  const allDay =
    cell(CALENDAR_EVENT_FIELDS.allDay).trim() !== "false" ||
    rawStartTime.length === 0;

  return {
    allDay,
    endDate,
    endTime: allDay ? "" : rawEndTime,
    exdates:
      repeat === "" ? [] : parseExdates(cell(CALENDAR_EVENT_FIELDS.exdates)),
    id: row.id,
    location: cell(CALENDAR_EVENT_FIELDS.location).trim(),
    notes: cell(CALENDAR_EVENT_FIELDS.notes),
    repeat,
    repeatInterval:
      repeat === ""
        ? 1
        : parseRepeatInterval(cell(CALENDAR_EVENT_FIELDS.repeatInterval)),
    repeatUntil:
      repeat === "" ? "" : cell(CALENDAR_EVENT_FIELDS.repeatUntil).trim(),
    startDate,
    startTime: allDay ? "" : rawStartTime,
    timeZone: cell(CALENDAR_EVENT_FIELDS.timeZone).trim(),
    title: cell(CALENDAR_EVENT_FIELDS.title).trim(),
  };
}

export function calendarEventDraftToRowFields(
  draft: CalendarEventDraft,
): Record<string, string> {
  const startDate = draft.startDate.trim();
  const endDate = draft.endDate.trim() || startDate;
  const allDay = draft.allDay;
  const repeat = draft.repeat;
  const interval =
    repeat === ""
      ? 1
      : Math.min(999, Math.max(1, Math.floor(draft.repeatInterval)));

  return {
    [CALENDAR_EVENT_FIELDS.allDay]: allDay ? "true" : "false",
    [CALENDAR_EVENT_FIELDS.endDate]: endDate,
    [CALENDAR_EVENT_FIELDS.endTime]: allDay ? "" : draft.endTime.trim(),
    [CALENDAR_EVENT_FIELDS.exdates]:
      repeat === "" ? "" : draft.exdates.join(","),
    [CALENDAR_EVENT_FIELDS.location]: draft.location.trim(),
    [CALENDAR_EVENT_FIELDS.notes]: draft.notes.trim(),
    [CALENDAR_EVENT_FIELDS.repeat]: repeat,
    [CALENDAR_EVENT_FIELDS.repeatInterval]:
      repeat === "" ? "" : String(interval),
    [CALENDAR_EVENT_FIELDS.repeatUntil]:
      repeat === "" ? "" : draft.repeatUntil.trim(),
    [CALENDAR_EVENT_FIELDS.startDate]: startDate,
    [CALENDAR_EVENT_FIELDS.startTime]: allDay ? "" : draft.startTime.trim(),
    [CALENDAR_EVENT_FIELDS.timeZone]: draft.timeZone.trim(),
    [CALENDAR_EVENT_FIELDS.title]: draft.title.trim(),
  };
}

/**
 * Compute only the cells that changed between `previous` and `next` so saving
 * an event edit preserves concurrent peer edits to untouched fields.
 */
export function diffCalendarEventRowFields(
  previous: CalendarEventDraft,
  next: CalendarEventDraft,
): Record<string, string> {
  const before = calendarEventDraftToRowFields(previous);
  const after = calendarEventDraftToRowFields(next);
  const patch: Record<string, string> = {};
  for (const [key, value] of Object.entries(after)) {
    if (before[key] !== value) {
      patch[key] = value;
    }
  }
  return patch;
}

function validateTimedRange(
  draft: CalendarEventDraft,
  startDate: string,
  endDate: string,
): string | null {
  if (draft.allDay) return null;
  const startTime = draft.startTime.trim();
  const endTime = draft.endTime.trim();
  if (!isValidCalendarClockTime(startTime)) {
    return "Choose a valid start time.";
  }
  if (endTime.length > 0 && !isValidCalendarClockTime(endTime)) {
    return "Choose a valid end time.";
  }
  if (endDate === startDate && endTime.length > 0 && endTime < startTime) {
    return "End time must be on or after the start time.";
  }
  return null;
}

function validateRepeatFields(
  draft: CalendarEventDraft,
  startDate: string,
): string | null {
  if (draft.repeat === "") return null;
  if (
    !Number.isInteger(draft.repeatInterval) ||
    draft.repeatInterval < 1 ||
    draft.repeatInterval > 999
  ) {
    return "Repeat interval must be a whole number between 1 and 999.";
  }
  const until = draft.repeatUntil.trim();
  if (until.length === 0) return null;
  if (!isValidIsoCalendarDate(until)) {
    return "Choose a valid repeat-until date.";
  }
  return until < startDate
    ? "Repeat-until date must be on or after the start date."
    : null;
}

export function validateCalendarEventDraft(
  draft: CalendarEventDraft,
): string | null {
  if (draft.title.trim().length === 0) {
    return "Enter an event title.";
  }
  const startDate = draft.startDate.trim();
  if (!isValidIsoCalendarDate(startDate)) {
    return "Choose a valid start date.";
  }
  const endDate = draft.endDate.trim() || startDate;
  if (!isValidIsoCalendarDate(endDate)) {
    return "Choose a valid end date.";
  }
  if (endDate < startDate) {
    return "End date must be on or after the start date.";
  }
  return (
    validateTimedRange(draft, startDate, endDate) ??
    validateRepeatFields(draft, startDate)
  );
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareStartDate(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return 1;
  if (b.length === 0) return -1;
  return compareLex(a, b);
}

export function compareCalendarEvents(
  a: CalendarEventRecord,
  b: CalendarEventRecord,
): number {
  return (
    compareStartDate(a.startDate, b.startDate) ||
    Number(b.allDay) - Number(a.allDay) ||
    compareLex(a.startTime, b.startTime) ||
    compareLex(a.title.toLowerCase(), b.title.toLowerCase()) ||
    compareLex(a.title, b.title) ||
    compareLex(a.id, b.id)
  );
}
