import { getRustPersistenceClient } from "../shared/rustClient";
import type { DocumentRowSummary } from "./documentRowList";

export const DOCUMENT_CALENDAR_INDEX_VERSION = 1;

export const DOCUMENT_CALENDAR_CATEGORIES = [
  "event",
  "expiration",
  "birthday",
  "todo_due",
] as const;

export type DocumentCalendarCategory =
  (typeof DOCUMENT_CALENDAR_CATEGORIES)[number];

export const DOCUMENT_CALENDAR_RECURRENCES = [
  "",
  "daily",
  "weekdays",
  "weekly",
  "monthly",
  "yearly",
] as const;

export type DocumentCalendarRecurrence =
  (typeof DOCUMENT_CALENDAR_RECURRENCES)[number];

export interface DocumentCalendarSourceMetadata {
  readonly color?: string | null | undefined;
  readonly description?: string | null | undefined;
  readonly timeZone?: string | null | undefined;
}

export interface DocumentCalendarItemInput {
  readonly allDay?: boolean | undefined;
  readonly category: DocumentCalendarCategory;
  readonly endDate?: string | null | undefined;
  readonly endTime?: string | null | undefined;
  readonly exdates?: ReadonlyArray<string> | undefined;
  readonly itemKey: string;
  readonly location?: string | undefined;
  readonly notes?: string | undefined;
  readonly repeat?: DocumentCalendarRecurrence | undefined;
  readonly repeatInterval?: number | undefined;
  readonly repeatUntil?: string | null | undefined;
  readonly rowId?: string | null | undefined;
  readonly startDate: string;
  readonly startTime?: string | null | undefined;
  readonly timeZone?: string | null | undefined;
  readonly title: string;
}

export interface DocumentCalendarProjectionInput {
  readonly documentKind: string;
  readonly rows?: ReadonlyArray<DocumentRowSummary> | undefined;
  readonly structuredFields: Readonly<Record<string, unknown>>;
  readonly title: string;
}

export interface DocumentCalendarProjection {
  readonly items: ReadonlyArray<DocumentCalendarItemInput>;
  readonly source?: DocumentCalendarSourceMetadata | null | undefined;
}

export interface NormalizedDocumentCalendarSourceMetadata {
  readonly color: string | null;
  readonly description: string | null;
  readonly timeZone: string | null;
}

export interface NormalizedDocumentCalendarItem {
  readonly allDay: boolean;
  readonly category: DocumentCalendarCategory;
  readonly endDate: string;
  readonly endTime: string | null;
  readonly exdates: ReadonlyArray<string>;
  readonly itemKey: string;
  readonly location: string;
  readonly notes: string;
  readonly repeat: DocumentCalendarRecurrence;
  readonly repeatInterval: number;
  readonly repeatUntil: string | null;
  readonly rowId: string | null;
  readonly startDate: string;
  readonly startTime: string | null;
  readonly timeZone: string | null;
  readonly title: string;
}

export interface NormalizedDocumentCalendarProjection {
  readonly items: ReadonlyArray<NormalizedDocumentCalendarItem>;
  readonly source: NormalizedDocumentCalendarSourceMetadata | null;
}

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const CLOCK_TIME_PATTERN = /^(\d{2}):(\d{2})$/;
const CATEGORY_SET: ReadonlySet<string> = new Set(DOCUMENT_CALENDAR_CATEGORIES);
const RECURRENCE_SET: ReadonlySet<string> = new Set(
  DOCUMENT_CALENDAR_RECURRENCES,
);

function parseCategory(value: string): DocumentCalendarCategory {
  for (const category of DOCUMENT_CALENDAR_CATEGORIES) {
    if (category === value) return category;
  }
  throw new Error(
    `@tearleads/core returned unknown calendar category: ${value}`,
  );
}

function parseRecurrence(value: string): DocumentCalendarRecurrence {
  for (const recurrence of DOCUMENT_CALENDAR_RECURRENCES) {
    if (recurrence === value) return recurrence;
  }
  throw new Error(
    `@tearleads/core returned unknown calendar recurrence: ${value}`,
  );
}

export function isValidIsoCalendarDate(value: string): boolean {
  const match = ISO_DATE_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function isValidCalendarClockTime(value: string): boolean {
  const match = CLOCK_TIME_PATTERN.exec(value);
  if (!match) {
    return false;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59;
}

export function isDocumentCalendarCategory(
  value: string,
): value is DocumentCalendarCategory {
  return CATEGORY_SET.has(value);
}

export function isDocumentCalendarRecurrence(
  value: string,
): value is DocumentCalendarRecurrence {
  return RECURRENCE_SET.has(value);
}

export function serializeCalendarExdates(
  exdates: ReadonlyArray<string>,
): string {
  return getRustPersistenceClient()
    .normalizeCalendarExdates({ exdates: [...exdates] })
    .exdates.join(",");
}

export function parseCalendarExdates(serialized: string): string[] {
  if (serialized.trim().length === 0) {
    return [];
  }
  return [
    ...getRustPersistenceClient().normalizeCalendarExdates({
      exdates: serialized.split(","),
    }).exdates,
  ];
}

function optString(value: string | null | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function encodeCalendarItem(item: DocumentCalendarItemInput) {
  return {
    allDay: item.allDay,
    category: item.category,
    endDate: optString(item.endDate),
    endTime: optString(item.endTime),
    exdates: [...(item.exdates ?? [])],
    itemKey: item.itemKey,
    location: optString(item.location),
    notes: optString(item.notes),
    repeat: optString(item.repeat),
    repeatInterval:
      typeof item.repeatInterval === "number" ? item.repeatInterval : undefined,
    repeatUntil: optString(item.repeatUntil),
    rowId: optString(item.rowId),
    startDate: item.startDate,
    startTime: optString(item.startTime),
    timeZone: optString(item.timeZone),
    title: item.title,
  };
}

function encodeCalendarSource(
  source: DocumentCalendarSourceMetadata | null | undefined,
) {
  if (!source) return undefined;
  return {
    color: optString(source.color),
    description: optString(source.description),
    timeZone: optString(source.timeZone),
  };
}

export function normalizeDocumentCalendarProjection(
  projection: DocumentCalendarProjection,
): NormalizedDocumentCalendarProjection {
  const response =
    getRustPersistenceClient().normalizeDocumentCalendarProjection({
      items: projection.items.map(encodeCalendarItem),
      source: encodeCalendarSource(projection.source),
    });

  return {
    items: response.items.map((item) => ({
      allDay: item.allDay,
      category: parseCategory(item.category),
      endDate: item.endDate,
      endTime: item.endTime ?? null,
      exdates: [...item.exdates],
      itemKey: item.itemKey,
      location: item.location,
      notes: item.notes,
      repeat: parseRecurrence(item.repeat),
      repeatInterval: item.repeatInterval,
      repeatUntil: item.repeatUntil ?? null,
      rowId: item.rowId ?? null,
      startDate: item.startDate,
      startTime: item.startTime ?? null,
      timeZone: item.timeZone ?? null,
      title: item.title,
    })),
    source: response.source
      ? {
          color: response.source.color ?? null,
          description: response.source.description ?? null,
          timeZone: response.source.timeZone ?? null,
        }
      : null,
  };
}
