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
import {
  DEFAULT_CALENDAR_COLOR,
  isCalendarColorId,
  resolveCalendarColorId,
} from "./calendarColors";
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
  return fields;
}

export function readCalendarFieldValues(
  source: Readonly<Record<string, unknown>>,
): CalendarDocumentFields {
  return readCalendarFields(source, []);
}

function addEventRowIssues(
  rows: ReadonlyArray<DocumentRowSummary> | undefined,
  issues: DocumentFieldValidationIssue[],
): void {
  (rows ?? []).forEach((row, index) => {
    const cell = (field: string) => row.fields[field] ?? "";
    const at = (field: string) => `rows[${index}].${field}`;
    const startDate = cell(CALENDAR_EVENT_FIELDS.startDate);
    const endDate = cell(CALENDAR_EVENT_FIELDS.endDate);
    const startTime = cell(CALENDAR_EVENT_FIELDS.startTime);
    const endTime = cell(CALENDAR_EVENT_FIELDS.endTime);
    const repeat = cell(CALENDAR_EVENT_FIELDS.repeat);
    const repeatUntil = cell(CALENDAR_EVENT_FIELDS.repeatUntil);

    addDateOnlyFormatIssue(
      issues,
      at(CALENDAR_EVENT_FIELDS.startDate),
      startDate,
    );
    addDateOnlyFormatIssue(issues, at(CALENDAR_EVENT_FIELDS.endDate), endDate);
    addDateOrderIssue(issues, {
      endDate,
      endField: at(CALENDAR_EVENT_FIELDS.endDate),
      message: "Expected an end date on or after the start date.",
      startDate,
    });
    if (
      startTime.trim().length > 0 &&
      !isValidCalendarClockTime(startTime.trim())
    ) {
      addFormatIssue(
        issues,
        at(CALENDAR_EVENT_FIELDS.startTime),
        startTime,
        "Expected a 24-hour time in HH:MM format.",
      );
    }
    if (
      endTime.trim().length > 0 &&
      !isValidCalendarClockTime(endTime.trim())
    ) {
      addFormatIssue(
        issues,
        at(CALENDAR_EVENT_FIELDS.endTime),
        endTime,
        "Expected a 24-hour time in HH:MM format.",
      );
    }
    if (!isDocumentCalendarRecurrence(repeat.trim())) {
      addFormatIssue(
        issues,
        at(CALENDAR_EVENT_FIELDS.repeat),
        repeat,
        "Expected a repeat of daily, weekdays, weekly, monthly, or yearly.",
      );
    }
    addDateOnlyFormatIssue(
      issues,
      at(CALENDAR_EVENT_FIELDS.repeatUntil),
      repeatUntil,
    );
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
    timeZone: event.timeZone || fallbackTimeZone,
    title: event.title || "Untitled event",
  };
}

function extractCalendarDocumentItems(
  input: DocumentCalendarProjectionInput,
): DocumentCalendarProjection {
  const fields = readCalendarFields(input.structuredFields, []);
  const color = resolveCalendarColorId(fields.color || DEFAULT_CALENDAR_COLOR);
  const fallbackTimeZone = fields.timeZone.trim() || null;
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
