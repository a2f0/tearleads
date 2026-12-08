import {
  type DocumentFieldValidationIssue,
  type DocumentProjection,
  type DocumentProjectorInput,
  readStringDocumentField,
  type ValidatedDocumentFields,
} from "@tearleads/client-sdk";

import {
  AVATAR_PHOTO_FIELD,
  type DocumentPhotoSlotCapability,
} from "./documentPhotos";

/**
 * The projector every string-structured document kind shares: validate the
 * stored fields, echo them back, and derive the title from the typed view.
 */
export function structuredFieldsProjector<
  Fields extends Record<string, string>,
>(
  readFields: (
    source: Readonly<Record<string, unknown>>,
  ) => ValidatedDocumentFields<Fields>,
  deriveTitle: (fields: Fields) => string,
  photos?: DocumentPhotoSlotCapability,
): (input: DocumentProjectorInput) => DocumentProjection {
  return ({ structuredFields }) => {
    const validated = readFields(structuredFields);
    const fields: Record<string, string> = { ...validated.fields };
    if (photos && structuredFields[AVATAR_PHOTO_FIELD] !== undefined) {
      fields[AVATAR_PHOTO_FIELD] = readStringDocumentField(
        structuredFields,
        AVATAR_PHOTO_FIELD,
        validated.issues,
      );
    }
    return {
      fieldValidationIssues: validated.issues,
      structuredFields: fields,
      title: deriveTitle(validated.fields),
    };
  };
}

export function addFormatIssue(
  issues: DocumentFieldValidationIssue[],
  field: string,
  value: string,
  message: string,
): void {
  if (value.length === 0) {
    return;
  }

  issues.push({
    field,
    message,
    value,
  });
}

const DATE_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function getDaysInMonth(year: number, month: number): number {
  if (month === 2) {
    return isLeapYear(year) ? 29 : 28;
  }

  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

// Strict YYYY-MM-DD calendar-date check — rejects impossible dates like
// 2024-02-30 rather than letting Date() roll them over.
export function isValidDateOnly(value: string): boolean {
  if (!DATE_ONLY_PATTERN.test(value)) {
    return false;
  }

  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }

  return day <= getDaysInMonth(year, month);
}

export function addDateOnlyFormatIssue(
  issues: DocumentFieldValidationIssue[],
  field: string,
  value: string,
): void {
  if (isValidDateOnly(value)) {
    return;
  }

  addFormatIssue(
    issues,
    field,
    value,
    "Expected a calendar date in YYYY-MM-DD format.",
  );
}

/**
 * Flags `endField` when both values are valid YYYY-MM-DD calendar dates and
 * the end date precedes the start date. Matches `addDateOnlyFormatIssue` by
 * checking untrimmed values so padded inputs report only the format error.
 */
export function addDateOrderIssue(
  issues: DocumentFieldValidationIssue[],
  input: {
    readonly endDate: string;
    readonly endField: string;
    readonly message: string;
    readonly startDate: string;
  },
): void {
  if (
    isValidDateOnly(input.startDate) &&
    isValidDateOnly(input.endDate) &&
    input.endDate < input.startDate
  ) {
    addFormatIssue(issues, input.endField, input.endDate, input.message);
  }
}

export function nullableField(value: string): string | null {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isTruthyStructuredField(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true";
}

/**
 * The last four characters of the first identifier long enough to have an
 * ending, whitespace removed, for a title such as "License ending 5678". A
 * title is listed wherever its document is, so an identifier of four
 * characters or fewer, whose ending would be the whole of it, is skipped.
 */
export function identifierEnding(...identifiers: string[]): string {
  for (const identifier of identifiers) {
    const compact = identifier.replaceAll(/\s+/gu, "");
    if (compact.length > 4) {
      return compact.slice(-4);
    }
  }
  return "";
}
