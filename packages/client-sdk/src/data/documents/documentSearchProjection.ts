import { getRustPersistenceClient } from "../shared/rustClient";
import type { DocumentRowSummary } from "./documentRowList";

export const DOCUMENT_SEARCH_INDEX_VERSION = 2;
export const DOCUMENT_SEARCH_MAX_BODY_CHARS = 65_536;
export const DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS = 32_768;
export const DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS = 8_192;
export const DOCUMENT_SEARCH_MAX_TITLE_CHARS = 1_024;
export const DOCUMENT_SEARCH_MAX_TYPE_CHARS = 256;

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

export interface DocumentSearchContentProjection {
  readonly attachmentText: string;
  readonly bodyText: string;
  readonly structuredText: string;
  readonly title: string;
}

export interface DocumentSearchProjection
  extends DocumentSearchContentProjection {
  readonly typeText: string;
}

const MAX_INT32 = 0x7fff_ffff;

/**
 * Collapse control characters and whitespace and cap to `maxChars` UTF-16 code
 * units without splitting surrogate pairs (`tearleads-client`).
 */
export function normalizeDocumentSearchText(
  value: string,
  maxChars: number,
): string {
  if (Number.isNaN(maxChars) || maxChars <= 0 || value.length === 0) {
    return "";
  }
  const boundedMaxChars =
    !Number.isFinite(maxChars) || maxChars > MAX_INT32
      ? MAX_INT32
      : Math.trunc(maxChars);
  return getRustPersistenceClient().normalizeDocumentSearchText({
    maxChars: boundedMaxChars,
    value,
  }).text;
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
    typeText: normalizeDocumentSearchText(
      projection.typeText,
      DOCUMENT_SEARCH_MAX_TYPE_CHARS,
    ),
  };
}

export function extractDefaultDocumentSearchProjection(
  input: DocumentSearchProjectionInput,
): DocumentSearchContentProjection {
  const structuredFields: Array<{ key: string; value: string }> = [];
  for (const [key, value] of Object.entries(input.structuredFields)) {
    if (typeof value === "string") {
      structuredFields.push({ key, value });
    }
  }
  const rows = (input.rows ?? []).map((row) => ({
    fields: Object.entries(row.fields).map(([key, value]) => ({ key, value })),
  }));
  const response =
    getRustPersistenceClient().extractDefaultDocumentSearchProjection({
      attachmentNames: input.attachments.map((attachment) => attachment.name),
      documentKind: input.documentKind,
      rows,
      structuredFields,
      text: input.text,
      title: input.title,
    });
  return {
    attachmentText: response.attachmentText,
    bodyText: response.bodyText,
    structuredText: response.structuredText,
    title: response.title,
  };
}
