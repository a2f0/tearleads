import {
  type DocumentCalendarProjection,
  type DocumentCalendarProjectionInput,
  isValidIsoCalendarDate,
} from "@tearleads/client-sdk";

const YEAR_MONTH_PATTERN = /^(\d{4})-(\d{2})$/u;

/**
 * Convert a valid `YYYY-MM` string (for example a credit card expiration) into
 * the ISO date (`YYYY-MM-DD`) of the last calendar day of that month.
 */
export function yearMonthToLastDayIso(value: string): string | null {
  const match = YEAR_MONTH_PATTERN.exec(value.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    return null;
  }
  const lastDayDate = new Date(0);
  lastDayDate.setUTCFullYear(year, month, 0);
  const day = String(lastDayDate.getUTCDate()).padStart(2, "0");
  return `${match[1]}-${match[2]}-${day}`;
}

function readTrimmedDateField(
  structuredFields: Readonly<Record<string, unknown>>,
  fieldKey: string,
): string {
  const raw = structuredFields[fieldKey];
  return typeof raw === "string" ? raw.trim() : "";
}

export function createExpirationCalendarExtractor(options: {
  readonly fieldKey: string;
  readonly isYearMonth?: boolean | undefined;
  readonly titleSuffix?: string | undefined;
}): (input: DocumentCalendarProjectionInput) => DocumentCalendarProjection {
  const { fieldKey, isYearMonth = false, titleSuffix = " expires" } = options;
  return (input) => {
    const raw = readTrimmedDateField(input.structuredFields, fieldKey);
    const startDate = isYearMonth
      ? yearMonthToLastDayIso(raw)
      : isValidIsoCalendarDate(raw)
        ? raw
        : null;
    if (!startDate) {
      return { items: [] };
    }
    return {
      items: [
        {
          allDay: true,
          category: "expiration",
          itemKey: `field:${fieldKey}`,
          startDate,
          title: `${input.title}${titleSuffix}`,
        },
      ],
    };
  };
}

export function createBirthdayCalendarExtractor(options: {
  readonly fieldKey: string;
  readonly resolveSubject?:
    | ((input: DocumentCalendarProjectionInput) => string)
    | undefined;
}): (input: DocumentCalendarProjectionInput) => DocumentCalendarProjection {
  const { fieldKey, resolveSubject } = options;
  return (input) => {
    const startDate = readTrimmedDateField(input.structuredFields, fieldKey);
    if (!isValidIsoCalendarDate(startDate)) {
      return { items: [] };
    }
    const subject = (resolveSubject?.(input) ?? input.title).trim();
    const title = subject.length > 0 ? `${subject}'s Birthday` : "Birthday";
    return {
      items: [
        {
          allDay: true,
          category: "birthday",
          itemKey: `field:${fieldKey}`,
          repeat: "yearly",
          repeatInterval: 1,
          startDate,
          title,
        },
      ],
    };
  };
}
