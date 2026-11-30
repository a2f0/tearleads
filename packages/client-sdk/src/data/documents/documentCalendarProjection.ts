import { compareCanonicalStrings } from "@tearleads/crypto";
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

const DOCUMENT_CALENDAR_MAX_ITEM_KEY_CHARS = 256;
const DOCUMENT_CALENDAR_MAX_TITLE_CHARS = 512;
const DOCUMENT_CALENDAR_MAX_LOCATION_CHARS = 512;
const DOCUMENT_CALENDAR_MAX_NOTES_CHARS = 4_096;
const DOCUMENT_CALENDAR_MAX_COLOR_CHARS = 64;
const DOCUMENT_CALENDAR_MAX_DESCRIPTION_CHARS = 1_024;
const DOCUMENT_CALENDAR_MAX_TIME_ZONE_CHARS = 128;
const DOCUMENT_CALENDAR_MAX_REPEAT_INTERVAL = 999;
const DOCUMENT_CALENDAR_MAX_ITEMS_PER_DOCUMENT = 5_000;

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
const INLINE_WHITESPACE_PATTERN = /[\p{Cc}\s]+/gu;
const CONTROL_CHAR_PATTERN = /\p{Cc}/gu;

const CATEGORY_SET: ReadonlySet<string> = new Set(DOCUMENT_CALENDAR_CATEGORIES);
const RECURRENCE_SET: ReadonlySet<string> = new Set(
  DOCUMENT_CALENDAR_RECURRENCES,
);

function isHighSurrogateCodeUnit(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function capString(value: string, maxChars: number): string {
  if (maxChars <= 0 || value.length === 0) {
    return "";
  }
  if (value.length <= maxChars) {
    return value;
  }
  const end = isHighSurrogateCodeUnit(value.charCodeAt(maxChars - 1))
    ? maxChars - 1
    : maxChars;
  return value.slice(0, end).trimEnd();
}

function normalizeInlineText(
  value: string | null | undefined,
  maxChars: number,
): string {
  if (typeof value !== "string" || value.length === 0) {
    return "";
  }
  const collapsed = value.replaceAll(INLINE_WHITESPACE_PATTERN, " ").trim();
  return capString(collapsed, maxChars);
}

function normalizeNullableInlineText(
  value: string | null | undefined,
  maxChars: number,
): string | null {
  const normalized = normalizeInlineText(value, maxChars);
  return normalized.length > 0 ? normalized : null;
}

function normalizeMultilineText(
  value: string | null | undefined,
  maxChars: number,
): string {
  if (typeof value !== "string" || value.length === 0) {
    return "";
  }
  const cleaned = value
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll(CONTROL_CHAR_PATTERN, (char) => (char === "\n" ? "\n" : ""))
    .trim();
  return capString(cleaned, maxChars);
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

function normalizeIsoDate(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return isValidIsoCalendarDate(trimmed) ? trimmed : null;
}

function normalizeClockTime(value: string | null | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return isValidCalendarClockTime(trimmed) ? trimmed : null;
}

function normalizeRepeatInterval(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 1;
  }
  const integer = Math.floor(value);
  if (integer < 1) {
    return 1;
  }
  return Math.min(DOCUMENT_CALENDAR_MAX_REPEAT_INTERVAL, integer);
}

function normalizeExdates(
  exdates: ReadonlyArray<string> | undefined,
): string[] {
  if (!exdates || exdates.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  for (const raw of exdates) {
    const valid = normalizeIsoDate(raw);
    if (valid) {
      unique.add(valid);
    }
  }
  return Array.from(unique).sort(compareCanonicalStrings);
}

export function serializeCalendarExdates(
  exdates: ReadonlyArray<string>,
): string {
  return normalizeExdates(exdates).join(",");
}

export function parseCalendarExdates(serialized: string): string[] {
  if (serialized.trim().length === 0) {
    return [];
  }
  return normalizeExdates(serialized.split(","));
}

function normalizeCalendarSource(
  source: DocumentCalendarSourceMetadata | null | undefined,
): NormalizedDocumentCalendarSourceMetadata | null {
  if (!source) {
    return null;
  }
  return {
    color: normalizeNullableInlineText(
      source.color,
      DOCUMENT_CALENDAR_MAX_COLOR_CHARS,
    ),
    description: normalizeNullableInlineText(
      source.description,
      DOCUMENT_CALENDAR_MAX_DESCRIPTION_CHARS,
    ),
    timeZone: normalizeNullableInlineText(
      source.timeZone,
      DOCUMENT_CALENDAR_MAX_TIME_ZONE_CHARS,
    ),
  };
}

function normalizeRecurrenceFields(
  item: DocumentCalendarItemInput,
  startDate: string,
): Pick<
  NormalizedDocumentCalendarItem,
  "exdates" | "repeat" | "repeatInterval" | "repeatUntil"
> {
  const rawRepeat = item.repeat ?? "";
  const repeat: DocumentCalendarRecurrence = isDocumentCalendarRecurrence(
    rawRepeat,
  )
    ? rawRepeat
    : "";
  if (repeat === "") {
    return { exdates: [], repeat: "", repeatInterval: 1, repeatUntil: null };
  }
  const parsedRepeatUntil = normalizeIsoDate(item.repeatUntil);
  return {
    exdates: normalizeExdates(item.exdates),
    repeat,
    repeatInterval: normalizeRepeatInterval(item.repeatInterval),
    repeatUntil:
      parsedRepeatUntil === null
        ? null
        : parsedRepeatUntil < startDate
          ? startDate
          : parsedRepeatUntil,
  };
}

function normalizeCalendarItem(
  item: DocumentCalendarItemInput,
): NormalizedDocumentCalendarItem | null {
  const itemKey =
    typeof item.itemKey === "string"
      ? item.itemKey.replaceAll(INLINE_WHITESPACE_PATTERN, " ").trim()
      : "";
  const startDate = normalizeIsoDate(item.startDate);
  if (
    itemKey.length === 0 ||
    itemKey.length > DOCUMENT_CALENDAR_MAX_ITEM_KEY_CHARS ||
    !startDate ||
    !isDocumentCalendarCategory(item.category)
  ) {
    return null;
  }

  const parsedEndDate = normalizeIsoDate(item.endDate);
  const endDate =
    parsedEndDate && parsedEndDate >= startDate ? parsedEndDate : startDate;

  const parsedStartTime = normalizeClockTime(item.startTime);
  const parsedEndTime = normalizeClockTime(item.endTime);
  const allDay = item.allDay !== false || parsedStartTime === null;
  const startTime = allDay ? null : parsedStartTime;
  const endTime =
    allDay ||
    parsedEndTime === null ||
    (endDate === startDate && startTime !== null && parsedEndTime < startTime)
      ? null
      : parsedEndTime;

  const recurrence = normalizeRecurrenceFields(item, startDate);

  return {
    allDay,
    category: item.category,
    endDate,
    endTime,
    ...recurrence,
    itemKey,
    location: normalizeInlineText(
      item.location,
      DOCUMENT_CALENDAR_MAX_LOCATION_CHARS,
    ),
    notes: normalizeMultilineText(
      item.notes,
      DOCUMENT_CALENDAR_MAX_NOTES_CHARS,
    ),
    rowId: normalizeNullableInlineText(
      item.rowId,
      DOCUMENT_CALENDAR_MAX_ITEM_KEY_CHARS,
    ),
    startDate,
    startTime,
    timeZone: normalizeNullableInlineText(
      item.timeZone,
      DOCUMENT_CALENDAR_MAX_TIME_ZONE_CHARS,
    ),
    title: normalizeInlineText(item.title, DOCUMENT_CALENDAR_MAX_TITLE_CHARS),
  };
}

export function normalizeDocumentCalendarProjection(
  projection: DocumentCalendarProjection,
): NormalizedDocumentCalendarProjection {
  const deduped = new Map<string, NormalizedDocumentCalendarItem>();
  for (const raw of projection.items) {
    const normalized = normalizeCalendarItem(raw);
    if (!normalized) {
      continue;
    }
    if (
      deduped.size >= DOCUMENT_CALENDAR_MAX_ITEMS_PER_DOCUMENT &&
      !deduped.has(normalized.itemKey)
    ) {
      continue;
    }
    deduped.set(normalized.itemKey, normalized);
  }
  return {
    items: Array.from(deduped.values()),
    source: normalizeCalendarSource(projection.source),
  };
}
