import type { DocumentRowSummary } from "./documentRowList";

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

// Collapse control characters and runs of whitespace so indexed fields and
// rendered snippets stay compact and predictable across platforms.
export function normalizeDocumentSearchText(
  value: string,
  maxChars: number,
): string {
  const collapsed = value
    .replaceAll(/\p{Cc}+/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }

  return collapsed.slice(0, maxChars).trimEnd();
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

export function extractDefaultDocumentSearchProjection(
  input: DocumentSearchProjectionInput,
): DocumentSearchProjection {
  const structuredParts: string[] = [];
  for (const value of Object.values(input.structuredFields)) {
    if (typeof value === "string" && value.trim().length > 0) {
      structuredParts.push(value);
    }
  }
  for (const row of input.rows ?? []) {
    for (const [key, value] of Object.entries(row.fields)) {
      if (key === "recordType" || value.trim().length === 0) {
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
    bodyText: input.text,
    structuredText: joinDocumentSearchParts(
      structuredParts,
      DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    ),
    title: input.title,
  });
}
