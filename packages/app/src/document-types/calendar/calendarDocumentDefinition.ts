import {
  DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
  DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
  type DocumentCalendarItemInput,
  type DocumentCalendarProjection,
  type DocumentCalendarProjectionInput,
  type DocumentFieldValidationIssue,
  type DocumentProjection,
  type DocumentProjectorInput,
  type DocumentRowSummary,
  type DocumentSearchProjection,
  type DocumentSearchProjectionInput,
  isDocumentCalendarRecurrence,
  isValidCalendarClockTime,
  isValidIsoCalendarDate,
  joinDocumentSearchParts,
  readStringDocumentField,
  type StoredDocumentKind,
} from "@tearleads/client-sdk";
import { CalendarIcon } from "../../components/icons/themedIcons";
import {
  addDateOnlyFormatIssue,
  addDateOrderIssue,
  addFormatIssue,
} from "../shared/documentFieldUtils";
import type { AppDocumentProjectorDefinition } from "../types";
import { isCalendarColorId, resolveCalendarColorId } from "./calendarColors";
import {
  CALENDAR_EVENT_FIELDS,
  readCalendarEventFromRow,
} from "./calendarEventFields";

export const CALENDAR_DOCUMENT_KIND = "calendar" satisfies StoredDocumentKind;

export const CALENDAR_FIELDS = [
  { key: "calendarName", label: "Calendar Name", placeholder: "Family" },
  { key: "description", label: "Description" },
  { key: "color", label: "Color" },
  { key: "timeZone", label: "Time Zone", placeholder: "America/New_York" },
] as const;

type CalendarFieldKey = (typeof CALENDAR_FIELDS)[number]["key"];
export type CalendarDocumentFields = Record<CalendarFieldKey, string>;

const untitledTitle = "Untitled calendar";

export function isValidIanaTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

function readCalendarFields(
  source: Readonly<Record<string, unknown>>,
  issues: DocumentFieldValidationIssue[],
): CalendarDocumentFields {
  const fields: CalendarDocumentFields = {
    calendarName: readStringDocumentField(source, "calendarName", issues),
    color: readStringDocumentField(source, "color", issues),
    description: readStringDocumentField(source, "description", issues),
    timeZone: readStringDocumentField(source, "timeZone", issues),
  };
  const color = fields.color.trim();
  if (color.length > 0 && !isCalendarColorId(color)) {
    addFormatIssue(
      issues,
      "color",
      fields.color,
      "Expected a supported calendar color token.",
    );
  }
  const timeZone = fields.timeZone.trim();
  if (timeZone.length > 0 && !isValidIanaTimeZone(timeZone)) {
    addFormatIssue(
      issues,
      "timeZone",
      fields.timeZone,
      "Expected a valid IANA time zone identifier.",
    );
  }
  return fields;
}

export function readCalendarFieldValues(
  source: Readonly<Record<string, unknown>>,
): CalendarDocumentFields {
  return readCalendarFields(source, []);
}

function addClockTimeIssue(
  issues: DocumentFieldValidationIssue[],
  field: string,
  raw: string,
): void {
  const trimmed = raw.trim();
  if (trimmed.length > 0 && !isValidCalendarClockTime(trimmed)) {
    addFormatIssue(
      issues,
      field,
      raw,
      "Expected a 24-hour time in HH:MM format.",
    );
  }
}

function addRepeatRowIssues(
  issues: DocumentFieldValidationIssue[],
  at: (field: string) => string,
  cell: (field: string) => string,
): void {
  const repeat = cell(CALENDAR_EVENT_FIELDS.repeat);
  const repeatInterval = cell(CALENDAR_EVENT_FIELDS.repeatInterval);
  const repeatUntil = cell(CALENDAR_EVENT_FIELDS.repeatUntil);
  const exdates = cell(CALENDAR_EVENT_FIELDS.exdates);

  if (!isDocumentCalendarRecurrence(repeat.trim())) {
    addFormatIssue(
      issues,
      at(CALENDAR_EVENT_FIELDS.repeat),
      repeat,
      "Expected a repeat of daily, weekdays, weekly, monthly, or yearly.",
    );
  }
  const intervalTrimmed = repeatInterval.trim();
  if (intervalTrimmed.length > 0) {
    const parsed = /^\d+$/u.test(intervalTrimmed)
      ? Number(intervalTrimmed)
      : Number.NaN;
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 999) {
      addFormatIssue(
        issues,
        at(CALENDAR_EVENT_FIELDS.repeatInterval),
        repeatInterval,
        "Expected a whole repeat interval between 1 and 999.",
      );
    }
  }
  addDateOnlyFormatIssue(
    issues,
    at(CALENDAR_EVENT_FIELDS.repeatUntil),
    repeatUntil,
  );
  if (exdates.trim().length > 0) {
    const invalid = exdates
      .split(",")
      .map((part) => part.trim())
      .some((part) => part.length > 0 && !isValidIsoCalendarDate(part));
    if (invalid) {
      addFormatIssue(
        issues,
        at(CALENDAR_EVENT_FIELDS.exdates),
        exdates,
        "Expected comma-separated YYYY-MM-DD dates.",
      );
    }
  }
}

function addSingleEventRowIssues(
  row: DocumentRowSummary,
  index: number,
  issues: DocumentFieldValidationIssue[],
): void {
  const cell = (field: string) => row.fields[field] ?? "";
  const at = (field: string) => `rows[${index}].${field}`;
  const startDate = cell(CALENDAR_EVENT_FIELDS.startDate);
  const endDate = cell(CALENDAR_EVENT_FIELDS.endDate);

  if (startDate.trim().length === 0) {
    issues.push({
      field: at(CALENDAR_EVENT_FIELDS.startDate),
      message: "Expected a start date in YYYY-MM-DD format.",
      value: startDate,
    });
  } else {
    addDateOnlyFormatIssue(
      issues,
      at(CALENDAR_EVENT_FIELDS.startDate),
      startDate,
    );
  }
  addDateOnlyFormatIssue(issues, at(CALENDAR_EVENT_FIELDS.endDate), endDate);
  addDateOrderIssue(issues, {
    endDate,
    endField: at(CALENDAR_EVENT_FIELDS.endDate),
    message: "Expected an end date on or after the start date.",
    startDate,
  });
  addClockTimeIssue(
    issues,
    at(CALENDAR_EVENT_FIELDS.startTime),
    cell(CALENDAR_EVENT_FIELDS.startTime),
  );
  addClockTimeIssue(
    issues,
    at(CALENDAR_EVENT_FIELDS.endTime),
    cell(CALENDAR_EVENT_FIELDS.endTime),
  );
  addRepeatRowIssues(issues, at, cell);
}

function addEventRowIssues(
  rows: ReadonlyArray<DocumentRowSummary> | undefined,
  issues: DocumentFieldValidationIssue[],
): void {
  (rows ?? []).forEach((row, index) => {
    addSingleEventRowIssues(row, index, issues);
  });
}

function projectCalendar(input: DocumentProjectorInput): DocumentProjection {
  const issues: DocumentFieldValidationIssue[] = [];
  const fields = readCalendarFields(input.structuredFields, issues);
  addEventRowIssues(input.rows, issues);
  const name = fields.calendarName.trim();
  return {
    fieldValidationIssues: issues,
    structuredFields: fields,
    title: name.length > 0 ? name : untitledTitle,
  };
}

function extractCalendarSearchText(
  input: DocumentSearchProjectionInput,
): DocumentSearchProjection {
  const fields = readCalendarFields(input.structuredFields, []);
  const eventParts = (input.rows ?? []).flatMap((row) => [
    row.fields[CALENDAR_EVENT_FIELDS.title] ?? "",
    row.fields[CALENDAR_EVENT_FIELDS.location] ?? "",
    row.fields[CALENDAR_EVENT_FIELDS.notes] ?? "",
  ]);
  return {
    attachmentText: joinDocumentSearchParts(
      input.attachments.map((attachment) => attachment.name),
      DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
    ),
    bodyText: "",
    structuredText: joinDocumentSearchParts(
      [fields.calendarName, fields.description, ...eventParts],
      DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    ),
    title: input.title,
  };
}

function normalizeValidTimeZone(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 && isValidIanaTimeZone(trimmed) ? trimmed : null;
}

function toCalendarDocumentItem(
  row: DocumentRowSummary,
  fallbackTimeZone: string | null,
): DocumentCalendarItemInput | null {
  const event = readCalendarEventFromRow(row);
  if (!isValidIsoCalendarDate(event.startDate)) {
    return null;
  }
  return {
    allDay: event.allDay,
    category: "event",
    endDate: event.endDate,
    endTime: event.allDay ? null : event.endTime || null,
    exdates: event.exdates,
    itemKey: `event:${event.id}`,
    location: event.location,
    notes: event.notes,
    repeat: event.repeat,
    repeatInterval: event.repeatInterval,
    repeatUntil: event.repeatUntil || null,
    rowId: event.id,
    startDate: event.startDate,
    startTime: event.allDay ? null : event.startTime || null,
    timeZone: normalizeValidTimeZone(event.timeZone) ?? fallbackTimeZone,
    title: event.title || "Untitled event",
  };
}

function extractCalendarDocumentItems(
  input: DocumentCalendarProjectionInput,
): DocumentCalendarProjection {
  const fields = readCalendarFields(input.structuredFields, []);
  const color = resolveCalendarColorId(fields.color);
  const fallbackTimeZone = normalizeValidTimeZone(fields.timeZone);
  const items: DocumentCalendarItemInput[] = [];
  for (const row of input.rows ?? []) {
    const item = toCalendarDocumentItem(row, fallbackTimeZone);
    if (item !== null) {
      items.push(item);
    }
  }
  return {
    items,
    source: {
      color,
      description: fields.description.trim() || null,
      timeZone: fallbackTimeZone,
    },
  };
}

export const calendarDocumentProjectorDefinition = {
  createIcon: CalendarIcon,
  createLabel: "Calendar",
  extractCalendarItems: extractCalendarDocumentItems,
  extractSearchText: extractCalendarSearchText,
  kind: CALENDAR_DOCUMENT_KIND,
  label: "calendar",
  project: projectCalendar,
  untitledTitle,
} satisfies AppDocumentProjectorDefinition;
