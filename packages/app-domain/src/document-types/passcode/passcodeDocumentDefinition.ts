import type { StoredDocumentKind } from "@tearleads/client-sdk";
import {
  extractDocumentCalendarWithRust,
  extractDocumentSearchWithRust,
  projectDocumentWithRust,
  readProjectedFieldsWithRust,
} from "../../utils/rustDocumentProjector";
import type { AppDocumentProjectorDefinition } from "../types";

/**
 * A password-manager entry, shaped after KeePass: the five standard fields,
 * an expiry, tags, a TOTP link, and any number of named extra attributes,
 * each optionally protected (masked). Nothing here is KeePass-specific, so
 * other password managers' exports map onto it too.
 */
export const PASSCODE_DOCUMENT_KIND = "passcode" satisfies StoredDocumentKind;

export const PASSCODE_FIELD_KEYS = [
  "title",
  "username",
  "password",
  "url",
  "notes",
  "otp",
  "tags",
  "expirationDate",
  // Where an imported passcode came from: the source entry's identifier and
  // its own creation and modification times (ISO 8601). Blank when typed in.
  "sourceId",
  "sourceCreatedAt",
  "sourceModifiedAt",
] as const;

export type PasscodeFieldKey = (typeof PASSCODE_FIELD_KEYS)[number];
export type PasscodeDocumentFields = Record<PasscodeFieldKey, string>;

/** One extra attribute row: KeePass's "Additional attributes". */
export const PASSCODE_ATTRIBUTE_NAME_FIELD = "name";
export const PASSCODE_ATTRIBUTE_VALUE_FIELD = "value";
/** "true" when the value is masked until revealed; blank otherwise. */
export const PASSCODE_ATTRIBUTE_PROTECTED_FIELD = "protected";
export const PASSCODE_ATTRIBUTE_PROTECTED = "true";

const untitledTitle = "Untitled passcode";

export function readPasscodeFieldValues(
  source: Readonly<Record<string, unknown>>,
): PasscodeDocumentFields {
  return readProjectedFieldsWithRust(PASSCODE_DOCUMENT_KIND, source, (get) => ({
    expirationDate: get("expirationDate"),
    notes: get("notes"),
    otp: get("otp"),
    password: get("password"),
    sourceCreatedAt: get("sourceCreatedAt"),
    sourceId: get("sourceId"),
    sourceModifiedAt: get("sourceModifiedAt"),
    tags: get("tags"),
    title: get("title"),
    url: get("url"),
    username: get("username"),
  })).fields;
}

export const passcodeDocumentProjectorDefinition = {
  createLabel: "Passcode",
  extractCalendarItems: extractDocumentCalendarWithRust,
  extractSearchText: extractDocumentSearchWithRust,
  kind: PASSCODE_DOCUMENT_KIND,
  label: "passcode",
  project: projectDocumentWithRust,
  searchAliases: ["passcodes"],
  untitledTitle,
} satisfies AppDocumentProjectorDefinition;
