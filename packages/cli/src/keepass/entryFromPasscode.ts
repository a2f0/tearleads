import { isValidDateOnly } from "@tearleads/app-domain/document-types/shared/documentFieldUtils";
import {
  PASSCODE_ATTRIBUTE_NAME_FIELD,
  PASSCODE_ATTRIBUTE_PROTECTED,
  PASSCODE_ATTRIBUTE_PROTECTED_FIELD,
  PASSCODE_ATTRIBUTE_VALUE_FIELD,
  type PasscodeDocumentFields,
} from "@tearleads/app-domain/passcode";
import type {
  KeepassCustomField,
  KeepassOutputEntry,
} from "@tearleads/keepass";
import { KEEPASS_OTP_FIELD, KEEPASS_SOURCE_PREFIX } from "./passcodeFromEntry";

// KeePassXC separates tags with either.
const TAG_SEPARATOR = /[,;]/u;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * A Tearleads ID (a UUID) as a KeePass UUID (base64), so every export gives a
 * folder or passcode the same one; undefined for an ID that is not a UUID.
 */
export function keepassUuid(id: string | null): string | undefined {
  return id && UUID.test(id)
    ? Buffer.from(id.replaceAll("-", ""), "hex").toString("base64")
    : undefined;
}

/**
 * The KeePass UUID a restored passcode's `sourceId` records, if it is one:
 * canonical base64 of 16 bytes, not all zero.
 */
function restoredKeepassUuid(sourceId: string): string | undefined {
  if (!sourceId.startsWith(KEEPASS_SOURCE_PREFIX)) return undefined;
  const id = sourceId.slice(KEEPASS_SOURCE_PREFIX.length);
  const bytes = Buffer.from(id, "base64");
  const isUuid =
    bytes.length === 16 &&
    bytes.toString("base64") === id &&
    bytes.some((byte) => byte !== 0);
  return isUuid ? id : undefined;
}

/** A passcode's ID, fields, and attribute rows, as its snapshot has them. */
export interface PasscodeDocument {
  readonly documentId: string | null;
  readonly fields: Readonly<Record<string, string>>;
  readonly rows: ReadonlyArray<Readonly<Record<string, string>>>;
}

/** The entry a passcode is written as, or why it cannot be. */
export type PasscodeEntry =
  | { readonly status: "entry"; readonly entry: KeepassOutputEntry }
  | { readonly status: "unwritable"; readonly problem: string };

/**
 * A passcode is good through its expiry date, on the device's own calendar;
 * a KeePass entry expires at an instant. So this is the last second of that
 * date on this machine, which `passcodeFromEntry` reads back as the same
 * date. Undefined for a field the app flags as not a date.
 */
function expiryInstant(date: string): string | null | undefined {
  if (date.length === 0) return null;
  if (!isValidDateOnly(date)) return undefined;
  const [year = 0, month = 1, day = 1] = date.split("-").map(Number);
  const instant = new Date(0);
  // Not `new Date(year, ...)`, which takes a year before 100 as 19xx.
  instant.setFullYear(year, month - 1, day);
  instant.setHours(23, 59, 59, 0);
  return instant.toISOString();
}

/**
 * Why the passcode's attribute rows cannot be written, if they cannot: a
 * protected flag the app flags as invalid is neither protected nor not, so
 * the export refuses it rather than guess and show a secret.
 */
function attributeProblem(rows: PasscodeDocument["rows"]): string | undefined {
  for (const row of rows) {
    const flag = row[PASSCODE_ATTRIBUTE_PROTECTED_FIELD] ?? "";
    if (flag !== "" && flag !== PASSCODE_ATTRIBUTE_PROTECTED) {
      const name = row[PASSCODE_ATTRIBUTE_NAME_FIELD] ?? "";
      return `its attribute "${name}" is marked protected as "${flag}", not "${PASSCODE_ATTRIBUTE_PROTECTED}" or blank`;
    }
  }
  return undefined;
}

/** The passcode's attribute rows, its TOTP link first, as custom fields. */
function customFields(
  otp: string,
  rows: PasscodeDocument["rows"],
): KeepassCustomField[] {
  const attributes = rows
    .map((row) => ({
      name: row[PASSCODE_ATTRIBUTE_NAME_FIELD] ?? "",
      protected:
        row[PASSCODE_ATTRIBUTE_PROTECTED_FIELD] ===
        PASSCODE_ATTRIBUTE_PROTECTED,
      value: row[PASSCODE_ATTRIBUTE_VALUE_FIELD] ?? "",
    }))
    // A blank row, such as one the editor added and left empty.
    .filter((field) => field.name || field.value);
  return otp
    ? [{ name: KEEPASS_OTP_FIELD, protected: true, value: otp }, ...attributes]
    : attributes;
}

/**
 * Maps a passcode onto a KeePass entry, the inverse of `passcodeFromEntry`.
 * A passcode restored from KeePass keeps its entry's UUID and creation time,
 * and any other takes its own ID as its UUID; its modification time is when
 * the export writes it.
 */
export function entryFromPasscode(document: PasscodeDocument): PasscodeEntry {
  const field = (key: keyof PasscodeDocumentFields) =>
    document.fields[key] ?? "";
  const expiresAt = expiryInstant(field("expirationDate"));
  if (expiresAt === undefined) {
    return {
      problem: "its expiry date is not a YYYY-MM-DD date",
      status: "unwritable",
    };
  }
  const problem = attributeProblem(document.rows);
  if (problem) return { problem, status: "unwritable" };
  return {
    entry: {
      createdAt: field("sourceCreatedAt") || null,
      customFields: customFields(field("otp"), document.rows),
      expiresAt,
      id:
        restoredKeepassUuid(field("sourceId")) ??
        keepassUuid(document.documentId),
      notes: field("notes"),
      password: field("password"),
      tags: field("tags")
        .split(TAG_SEPARATOR)
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0),
      title: field("title"),
      url: field("url"),
      username: field("username"),
    },
    status: "entry",
  };
}
