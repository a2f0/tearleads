import type { StoredDocumentKind } from "@tearleads/client-sdk";
import { DocumentValueKind } from "@tearleads/core";
import {
  extractDocumentCalendarWithRust,
  extractDocumentSearchWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
  validateDocumentValueWithRust,
} from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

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
  return validateDocumentValueWithRust(DocumentValueKind.IANA_TIME_ZONE, value)
    .valid;
}

export function readCalendarFieldValues(
  source: Readonly<Record<string, unknown>>,
): CalendarDocumentFields {
  return readProjectedFieldsWithRust(CALENDAR_DOCUMENT_KIND, source, (get) => ({
    calendarName: get("calendarName"),
    color: get("color"),
    description: get("description"),
    timeZone: get("timeZone"),
  })).fields;
}

export const calendarDocumentProjectorDefinition = {
  createLabel: "Calendar",
  extractCalendarItems: extractDocumentCalendarWithRust,
  extractSearchText: extractDocumentSearchWithRust,
  kind: CALENDAR_DOCUMENT_KIND,
  label: "calendar",
  project: projectDocumentWithRust,
  searchAliases: ["calendars"],
  untitledTitle,
} satisfies AppDocumentProjectorDefinition;
