import type { NormalizedDocumentCalendarProjection } from "./documentCalendarProjection";
import { DEFAULT_DOCUMENT_KIND } from "./documentConstants";
import {
  type DocumentProjectorRegistryInput,
  defaultDocumentProjectorRegistry,
  readStoredDocumentState,
  resolveDocumentProjectorRegistry,
  type StoredDocumentKind,
  type StructuredDocumentShape,
} from "./documentKinds";
import { listDocumentRows } from "./documentRowList";
import { HIDDEN_DOCUMENT_SUMMARY_KINDS } from "./documentSummary";

const hiddenCalendarKinds: ReadonlySet<string> = new Set(
  HIDDEN_DOCUMENT_SUMMARY_KINDS,
);

function isCalendarIndexableDocumentKind(
  documentKind: StoredDocumentKind,
): boolean {
  return !hiddenCalendarKinds.has(documentKind);
}

/**
 * Extract the normalized calendar projection for a live Loro document, or
 * `null` when its document kind is hidden or does not declare a calendar
 * extractor in the active projector registry.
 */
export function extractStoredDocumentCalendarProjection(
  doc: StructuredDocumentShape,
  registry: DocumentProjectorRegistryInput = defaultDocumentProjectorRegistry,
): NormalizedDocumentCalendarProjection | null {
  const resolvedRegistry = resolveDocumentProjectorRegistry(registry);
  const state = readStoredDocumentState(doc, resolvedRegistry);
  if (!isCalendarIndexableDocumentKind(state.documentKind)) {
    return null;
  }

  const rows =
    state.documentKind === DEFAULT_DOCUMENT_KIND
      ? []
      : listDocumentRows(doc).map((row) => ({
          fields: row.fields,
          id: row.id,
        }));

  return resolvedRegistry.extractStoredDocumentCalendarProjection({
    documentKind: state.documentKind,
    rows,
    structuredFields: state.structuredFields,
    title: state.title,
  });
}
