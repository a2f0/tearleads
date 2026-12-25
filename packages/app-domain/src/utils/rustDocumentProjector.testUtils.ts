import type {
  DocumentCalendarCategory,
  DocumentCalendarProjection,
  DocumentCalendarRecurrence,
  DocumentProjection,
  DocumentProjectorInput,
  DocumentRowSummary,
  DocumentSearchContentProjection,
  DocumentSearchProjectionInput,
} from "@tearleads/client-sdk";
import { DocumentProjectionMode } from "@tearleads/core";
import {
  encodeDocumentRows,
  projectRawDocumentState,
} from "./rustDocumentProjector";
import { getRustDocumentProjectorClient } from "./rustViewModels";

export interface DocumentCalendarProjectionTestInput {
  readonly documentKind: string;
  readonly rows?: ReadonlyArray<DocumentRowSummary> | undefined;
  readonly structuredFields: Readonly<Record<string, unknown>>;
  readonly title: string;
}

const CALENDAR_CATEGORIES: ReadonlyArray<DocumentCalendarCategory> = [
  "event",
  "expiration",
  "birthday",
  "todo_due",
];

const CALENDAR_RECURRENCES: ReadonlyArray<DocumentCalendarRecurrence> = [
  "",
  "daily",
  "weekdays",
  "weekly",
  "monthly",
  "yearly",
];

function parseCalendarCategory(value: string): DocumentCalendarCategory {
  for (const category of CALENDAR_CATEGORIES) {
    if (category === value) return category;
  }
  throw new Error(
    `@tearleads/core returned unknown calendar category: ${value}`,
  );
}

function parseCalendarRecurrence(value: string): DocumentCalendarRecurrence {
  for (const recurrence of CALENDAR_RECURRENCES) {
    if (recurrence === value) return recurrence;
  }
  throw new Error(
    `@tearleads/core returned unknown calendar recurrence: ${value}`,
  );
}

function encodeStringFields(
  source: Readonly<Record<string, unknown>>,
): Array<{ key: string; value: string }> {
  const entries: Array<{ key: string; value: string }> = [];
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === "string") {
      entries.push({ key, value });
    }
  }
  return entries;
}

/**
 * Projects any structured or plain document through the single-source Rust
 * document projector in `tearleads-client` / `tearleads-viewmodels`.
 */
export function projectDocumentWithRust(
  input: DocumentProjectorInput,
): DocumentProjection {
  return projectRawDocumentState(
    input.documentKind,
    input.text,
    input.structuredFields,
    input.rows,
    false,
    input.attachments,
  );
}

/** Projects structured fields with empty text and rows for unit tests. */
export function projectFieldsWithRust(
  documentKind: string,
  structuredFields: Readonly<Record<string, unknown>>,
): DocumentProjection {
  return projectRawDocumentState(documentKind, "", structuredFields, [], false);
}

/**
 * Extracts secret-filtered, capped search text for a document via Rust.
 */
export function extractDocumentSearchWithRust(
  input: DocumentSearchProjectionInput,
): DocumentSearchContentProjection {
  const response = getRustDocumentProjectorClient().projectDocument({
    attachmentNames: input.attachments.map((attachment) => attachment.name),
    documentKind: input.documentKind,
    mode: DocumentProjectionMode.SEARCH,
    rows: encodeDocumentRows(input.rows),
    structuredFields: encodeStringFields(input.structuredFields),
    text: input.text,
    title: input.title,
  });
  return {
    attachmentText: response.attachmentText,
    bodyText: response.bodyText,
    structuredText: response.structuredText,
    title: response.title,
  };
}

/**
 * Extracts normalized calendar items and optional source metadata for a
 * document via Rust.
 */
export function extractDocumentCalendarWithRust(
  input: DocumentCalendarProjectionTestInput,
): DocumentCalendarProjection {
  const response = getRustDocumentProjectorClient().projectDocument({
    documentKind: input.documentKind,
    mode: DocumentProjectionMode.CALENDAR,
    rows: encodeDocumentRows(input.rows),
    structuredFields: encodeStringFields(input.structuredFields),
    title: input.title,
  });
  if (!response.hasCalendarProjection) {
    return { items: [] };
  }
  const items = response.calendarItems.map((item) => ({
    allDay: item.allDay,
    category: parseCalendarCategory(item.category),
    endDate: item.endDate,
    endTime: item.endTime ?? null,
    exdates: [...item.exdates],
    itemKey: item.itemKey,
    location: item.location,
    notes: item.notes,
    repeat: parseCalendarRecurrence(item.repeat),
    repeatInterval: item.repeatInterval,
    repeatUntil: item.repeatUntil ?? null,
    rowId: item.rowId ?? null,
    startDate: item.startDate,
    startTime: item.startTime ?? null,
    timeZone: item.timeZone ?? null,
    title: item.title,
  }));
  if (response.calendarSource !== undefined) {
    return {
      items,
      source: {
        color: response.calendarSource.color ?? null,
        description: response.calendarSource.description ?? null,
        timeZone: response.calendarSource.timeZone ?? null,
      },
    };
  }
  return { items };
}
