import type { DocumentRowSummary } from "./documentRowList";
import {
  ENV_FILE_DOCUMENT_KIND,
  ENV_FILE_VARIABLE_VALUE_FIELD,
} from "./envFile";

const DEFAULT_EXCLUDED_STRUCTURED_FIELDS: Readonly<
  Record<string, ReadonlySet<string>>
> = {
  contact: new Set(["encapsulationPublicKey", "isSelf", "userId"]),
  credit_card: new Set(["cardNumber", "cvvCode"]),
  passcode: new Set(["otp", "password"]),
};

export const DOCUMENT_SEARCH_INDEX_VERSION = 1;
export const DOCUMENT_SEARCH_MAX_BODY_CHARS = 65_536;
export const DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS = 32_768;
export const DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS = 8_192;
export const DOCUMENT_SEARCH_MAX_TITLE_CHARS = 1_024;

export interface DocumentSearchAttachmentSummary {
  readonly mimeType: string | null;
  readonly name: string;
}

export interface DocumentSearchProjectionInput {
  readonly attachments: ReadonlyArray<DocumentSearchAttachmentSummary>;
  readonly documentKind: string;
  readonly rows?: ReadonlyArray<DocumentRowSummary> | undefined;
  readonly structuredFields: Readonly<Record<string, unknown>>;
  readonly text: string;
  readonly title: string;
}

export interface DocumentSearchProjection {
  readonly attachmentText: string;
  readonly bodyText: string;
  readonly structuredText: string;
  readonly title: string;
}

const NORMALIZE_SCAN_CHUNK_CHARS = 8_192;
const COLLAPSE_SPACE_PATTERN = /[\p{Cc}\s]+/gu;

function isHighSurrogateCodeUnit(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function sliceWithoutTrailingHighSurrogate(
  text: string,
  maxChars: number,
): string {
  if (text.length <= maxChars) {
    return text;
  }
  const end =
    maxChars > 0 && isHighSurrogateCodeUnit(text.charCodeAt(maxChars - 1))
      ? maxChars - 1
      : maxChars;
  return text.slice(0, end).trimEnd();
}

function nextChunkEnd(
  value: string,
  offset: number,
  chunkSize: number,
): number {
  const end = Math.min(value.length, offset + chunkSize);
  if (
    end < value.length &&
    isHighSurrogateCodeUnit(value.charCodeAt(end - 1))
  ) {
    return end + 1;
  }
  return end;
}

function appendCollapsedChunk(
  state: { output: string; pendingSpace: boolean },
  chunk: string,
): void {
  const collapsed = chunk.replaceAll(COLLAPSE_SPACE_PATTERN, " ");
  const trimmed = collapsed.trim();
  if (trimmed.length === 0) {
    if (state.output.length > 0) {
      state.pendingSpace = true;
    }
    return;
  }
  if (
    state.output.length > 0 &&
    (state.pendingSpace || collapsed.startsWith(" "))
  ) {
    state.output += " ";
  }
  state.output += trimmed;
  state.pendingSpace = collapsed.endsWith(" ");
}

// Collapse control characters and runs of whitespace so indexed fields and
// rendered snippets stay compact and predictable across platforms. Scans in
// bounded chunks so multi-megabyte documents stop as soon as `maxChars` of
// normalized output have been collected.
export function normalizeDocumentSearchText(
  value: string,
  maxChars: number,
): string {
  if (maxChars <= 0 || value.length === 0) {
    return "";
  }
  const chunkSize = Math.max(NORMALIZE_SCAN_CHUNK_CHARS, maxChars);
  if (value.length <= chunkSize) {
    const collapsed = value.replaceAll(COLLAPSE_SPACE_PATTERN, " ").trim();
    return sliceWithoutTrailingHighSurrogate(collapsed, maxChars);
  }

  const state = { output: "", pendingSpace: false };
  let offset = 0;
  while (offset < value.length && state.output.length < maxChars) {
    const end = nextChunkEnd(value, offset, chunkSize);
    appendCollapsedChunk(state, value.slice(offset, end));
    offset = end;
  }

  return sliceWithoutTrailingHighSurrogate(state.output, maxChars);
}

export function joinDocumentSearchParts(
  parts: ReadonlyArray<string | null | undefined>,
  maxChars: number,
): string {
  const nonEmpty: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") {
      continue;
    }
    const trimmed = part.trim();
    if (trimmed.length > 0) {
      nonEmpty.push(trimmed);
    }
  }
  return normalizeDocumentSearchText(nonEmpty.join(" "), maxChars);
}

export function capDocumentSearchProjection(
  projection: DocumentSearchProjection,
): DocumentSearchProjection {
  return {
    attachmentText: normalizeDocumentSearchText(
      projection.attachmentText,
      DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
    ),
    bodyText: normalizeDocumentSearchText(
      projection.bodyText,
      DOCUMENT_SEARCH_MAX_BODY_CHARS,
    ),
    structuredText: normalizeDocumentSearchText(
      projection.structuredText,
      DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    ),
    title: normalizeDocumentSearchText(
      projection.title,
      DOCUMENT_SEARCH_MAX_TITLE_CHARS,
    ),
  };
}

const PASSCODE_PROTECTED_FIELD_KEY = "protected";

function shouldSkipDefaultRowField(
  documentKind: string,
  row: DocumentRowSummary,
  key: string,
): boolean {
  if (key === "recordType") {
    return true;
  }
  if (
    documentKind === ENV_FILE_DOCUMENT_KIND &&
    key === ENV_FILE_VARIABLE_VALUE_FIELD
  ) {
    return true;
  }
  if (
    documentKind === "passcode" &&
    (key === PASSCODE_PROTECTED_FIELD_KEY ||
      (key === "value" && row.fields[PASSCODE_PROTECTED_FIELD_KEY] === "true"))
  ) {
    return true;
  }
  return false;
}

export function extractDefaultDocumentSearchProjection(
  input: DocumentSearchProjectionInput,
): DocumentSearchProjection {
  const excludedFields = DEFAULT_EXCLUDED_STRUCTURED_FIELDS[input.documentKind];
  const structuredParts: string[] = [];
  for (const [key, value] of Object.entries(input.structuredFields)) {
    if (excludedFields?.has(key)) {
      continue;
    }
    if (typeof value === "string" && value.trim().length > 0) {
      structuredParts.push(value);
    }
  }
  for (const row of input.rows ?? []) {
    for (const [key, value] of Object.entries(row.fields)) {
      if (
        shouldSkipDefaultRowField(input.documentKind, row, key) ||
        value.trim().length === 0
      ) {
        continue;
      }
      structuredParts.push(value);
    }
  }

  return capDocumentSearchProjection({
    attachmentText: joinDocumentSearchParts(
      input.attachments.map((attachment) => attachment.name),
      DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
    ),
    bodyText: input.documentKind === ENV_FILE_DOCUMENT_KIND ? "" : input.text,
    structuredText: joinDocumentSearchParts(
      structuredParts,
      DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    ),
    title: input.title,
  });
}
