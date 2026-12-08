import { CoreSearchMatchField } from "@tearleads/core";
import { getRustPersistenceClient } from "../../../data/shared/rustClient";
import type {
  DocumentSearchMatchField,
  DocumentSearchSnippet,
  DocumentSearchSnippetSegment,
} from "./searchTypes";

function decodeMatchField(
  field: CoreSearchMatchField,
): Exclude<DocumentSearchMatchField, "title"> {
  switch (field) {
    case CoreSearchMatchField.STRUCTURED:
      return "structured";
    case CoreSearchMatchField.ATTACHMENT:
      return "attachment";
    case CoreSearchMatchField.BODY:
      return "body";
    default:
      throw new Error(
        `@tearleads/core returned unexpected search match field: ${String(field)}`,
      );
  }
}

export function foldSearchText(text: string): string {
  return getRustPersistenceClient().foldSearchText({ text }).folded;
}

export function highlightSearchText(
  text: string,
  terms: ReadonlyArray<string>,
): ReadonlyArray<DocumentSearchSnippetSegment> {
  const response = getRustPersistenceClient().highlightSearchText({
    terms: [...terms],
    text,
  });
  return response.segments.map((segment) => ({
    highlighted: segment.highlighted,
    text: segment.text,
  }));
}

/**
 * Build windowed highlight segments for a single free-text field via
 * `tearleads-client`.
 */
export function buildWindowedSearchSegments(
  text: string,
  terms: ReadonlyArray<string>,
  options?: { readonly requireMatch?: boolean | undefined },
): ReadonlyArray<DocumentSearchSnippetSegment> | null {
  const response = getRustPersistenceClient().buildWindowedSearchSegments({
    requireMatch: options?.requireMatch === true,
    terms: [...terms],
    text,
  });
  if (!response.matched) {
    return null;
  }
  return response.segments.map((segment) => ({
    highlighted: segment.highlighted,
    text: segment.text,
  }));
}

/**
 * Pick the most informative secondary snippet (`structured`, `attachment`, or
 * `body`) with safe highlight spans via `tearleads-client`.
 */
export function buildDocumentSearchSnippet(input: {
  readonly attachmentText: string;
  readonly bodyText: string;
  readonly structuredText: string;
  readonly terms: ReadonlyArray<string>;
}): DocumentSearchSnippet | null {
  const response = getRustPersistenceClient().buildDocumentSearchSnippet({
    attachmentText: input.attachmentText,
    bodyText: input.bodyText,
    structuredText: input.structuredText,
    terms: [...input.terms],
  });
  if (!response.hasSnippet) {
    return null;
  }
  return {
    field: decodeMatchField(response.field),
    segments: response.segments.map((segment) => ({
      highlighted: segment.highlighted,
      text: segment.text,
    })),
  };
}
