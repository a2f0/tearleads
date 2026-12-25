import type {
  DocumentAttachment,
  DocumentFieldValidationIssue,
  DocumentRowSummary,
  StoredDocumentKind,
  ValidatedDocumentFields,
} from "@tearleads/client-sdk";
import {
  DocumentProjectionMode,
  type DocumentValueKind,
  ProjectorRawFieldKind,
} from "@tearleads/core";
import { getRustDocumentProjectorClient } from "./rustViewModels";

const AVATAR_PHOTO_FIELD = "avatarPhotoSlotId";
const MAX_VALUE_VALIDATION_CACHE_ENTRIES = 2048;
const MAX_CACHED_VALUE_LENGTH = 128;

type CachedValueValidationResult = {
  readonly normalizedValue: string | null;
  readonly valid: boolean;
};

// `ValidateDocumentValue` is a pure deterministic function of `(kind, value)`.
// A bounded LRU keeps sorting (`compareOrderKeys`) and per-render form
// validation fast without duplicating Rust validation rules in TypeScript.
const valueValidationCache = new Map<string, CachedValueValidationResult>();

function encodeRawFields(
  source: Readonly<Record<string, unknown>>,
  skipAvatarPhotoField = false,
): Array<{ key: string; kind: ProjectorRawFieldKind; value: string }> {
  const entries: Array<{
    key: string;
    kind: ProjectorRawFieldKind;
    value: string;
  }> = [];
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (skipAvatarPhotoField && key === AVATAR_PHOTO_FIELD) continue;
    if (value === null) {
      entries.push({ key, kind: ProjectorRawFieldKind.NULL, value: "" });
    } else if (typeof value === "string") {
      entries.push({ key, kind: ProjectorRawFieldKind.STRING, value });
    } else {
      entries.push({
        key,
        kind: ProjectorRawFieldKind.NON_STRING,
        value: typeof value === "object" ? "[object]" : String(value),
      });
    }
  }
  return entries;
}

export function encodeDocumentRows(
  rows: ReadonlyArray<DocumentRowSummary> | undefined,
): Array<{ id: string; fields: Array<{ key: string; value: string }> }> {
  return (rows ?? []).map((row) => ({
    fields: Object.entries(row.fields).map(([key, value]) => ({ key, value })),
    id: row.id,
  }));
}

// A null MIME type crosses as an absent optional field.
function encodeAttachments(
  attachments: ReadonlyArray<DocumentAttachment> | undefined,
): Array<{
  contentSha256: string;
  mimeType?: string;
  name: string;
  slotId: string;
}> {
  return (attachments ?? []).map(({ contentSha256, mimeType, name, slotId }) =>
    mimeType === null
      ? { contentSha256, name, slotId }
      : { contentSha256, mimeType, name, slotId },
  );
}

function mapValidationIssues(
  issues: ReadonlyArray<{
    readonly field: string;
    readonly isNonStringValue: boolean;
    readonly message: string;
    readonly value: string;
  }>,
  rawSource: Readonly<Record<string, unknown>>,
): DocumentFieldValidationIssue[] {
  return issues.map((issue) => {
    const rawValue =
      issue.isNonStringValue &&
      Object.hasOwn(rawSource, issue.field) &&
      typeof rawSource[issue.field] !== "string"
        ? rawSource[issue.field]
        : issue.value;
    return {
      field: issue.field,
      message: issue.message,
      value: rawValue,
    };
  });
}

export function projectRawDocumentState(
  documentKind: StoredDocumentKind,
  text: string,
  source: Readonly<Record<string, unknown>>,
  rows: ReadonlyArray<DocumentRowSummary> | undefined,
  skipAvatarPhotoField: boolean,
  attachments?: ReadonlyArray<DocumentAttachment> | undefined,
): {
  readonly avatarSlotId: string | null | undefined;
  readonly fieldValidationIssues: DocumentFieldValidationIssue[];
  readonly structuredFields: Record<string, string>;
  readonly title: string;
} {
  const response = getRustDocumentProjectorClient().projectDocument({
    attachments: encodeAttachments(attachments),
    documentKind,
    mode: DocumentProjectionMode.STATE,
    rawFields: encodeRawFields(source, skipAvatarPhotoField),
    rows: encodeDocumentRows(rows),
    text,
  });
  const structuredFields: Record<string, string> = {};
  for (const entry of response.structuredFields) {
    structuredFields[entry.key] = entry.value;
  }
  return {
    // Absent for a kind without a photo gallery; empty for no avatar.
    avatarSlotId:
      response.avatarSlotId === undefined
        ? undefined
        : response.avatarSlotId || null,
    fieldValidationIssues: mapValidationIssues(
      response.fieldValidationIssues,
      source,
    ),
    structuredFields,
    title: response.title,
  };
}

/**
 * Reads plain string field values from a structured-fields record without
 * crossing into WASM. Intended for render-time UI selectors that only need
 * string defaults (`""` for missing or non-string entries) and do not need
 * title derivation or validation issues.
 */
export function readStringFieldValues<TFields>(
  source: Readonly<Record<string, unknown>>,
  mapFields: (get: (key: string) => string) => TFields,
): TFields {
  const get = (key: string) => {
    const raw = source[key];
    return typeof raw === "string" ? raw : "";
  };
  return mapFields(get);
}

/**
 * Validates and projects structured fields for `kind` via Rust without
 * attaching row validation or optional avatar-slot passthrough, then maps the
 * projected string fields into a strongly-typed record without type assertions.
 */
export function readProjectedFieldsWithRust<TFields>(
  kind: StoredDocumentKind,
  source: Readonly<Record<string, unknown>>,
  mapFields: (
    get: (key: string) => string,
    fields: Record<string, string>,
  ) => TFields,
  options?: { readonly stripAvatarPhotoField?: boolean | undefined },
): ValidatedDocumentFields<TFields> {
  const projected = projectRawDocumentState(
    kind,
    "",
    source,
    undefined,
    options?.stripAvatarPhotoField ?? false,
  );
  const get = (key: string) => projected.structuredFields[key] ?? "";
  return {
    fields: mapFields(get, projected.structuredFields),
    issues: projected.fieldValidationIssues,
  };
}

/**
 * Validates (and optionally normalizes) a single document value via Rust.
 */
export function validateDocumentValueWithRust(
  kind: DocumentValueKind,
  value: string,
): CachedValueValidationResult {
  const cacheable = value.length <= MAX_CACHED_VALUE_LENGTH;
  const cacheKey = cacheable ? `${kind}\0${value}` : "";
  if (cacheable) {
    const cached = valueValidationCache.get(cacheKey);
    if (cached !== undefined) {
      valueValidationCache.delete(cacheKey);
      valueValidationCache.set(cacheKey, cached);
      return cached;
    }
  }
  const response = getRustDocumentProjectorClient().validateDocumentValue({
    kind,
    value,
  });
  const result: CachedValueValidationResult = {
    normalizedValue: response.normalizedValue ?? null,
    valid: response.valid,
  };
  if (cacheable) {
    if (valueValidationCache.size >= MAX_VALUE_VALIDATION_CACHE_ENTRIES) {
      const oldestKey = valueValidationCache.keys().next().value;
      if (oldestKey !== undefined) {
        valueValidationCache.delete(oldestKey);
      }
    }
    valueValidationCache.set(cacheKey, result);
  }
  return result;
}
