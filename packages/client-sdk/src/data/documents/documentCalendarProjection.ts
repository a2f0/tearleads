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

export interface DocumentCalendarProjection {
  readonly items: ReadonlyArray<DocumentCalendarItemInput>;
  readonly source?: DocumentCalendarSourceMetadata | null | undefined;
}

const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const CLOCK_TIME_PATTERN = /^(\d{2}):(\d{2})$/;
const RECURRENCE_SET: ReadonlySet<string> = new Set(
  DOCUMENT_CALENDAR_RECURRENCES,
);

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

export function isDocumentCalendarRecurrence(
  value: string,
): value is DocumentCalendarRecurrence {
  return RECURRENCE_SET.has(value);
}
