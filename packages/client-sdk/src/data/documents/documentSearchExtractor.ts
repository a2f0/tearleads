import { DEFAULT_DOCUMENT_KIND } from "./documentConstants";
import { getDocumentAttachments } from "./documentContent";
import {
  type DocumentProjectorRegistryInput,
  defaultDocumentProjectorRegistry,
  readStoredDocumentState,
  resolveDocumentProjectorRegistry,
  type StoredDocumentKind,
  type StructuredDocumentShape,
} from "./documentKinds";
import { listDocumentRows } from "./documentRowList";
import type { DocumentSearchProjection } from "./documentSearchProjection";
import { HIDDEN_DOCUMENT_SUMMARY_KINDS } from "./documentSummary";

const hiddenSearchKinds: ReadonlySet<string> = new Set(
  HIDDEN_DOCUMENT_SUMMARY_KINDS,
);

export function isSearchIndexableDocumentKind(
  documentKind: StoredDocumentKind,
): boolean {
  return !hiddenSearchKinds.has(documentKind);
}

/**
 * Extract the normalized, secret-filtered search projection for a live Loro
 * document, or `null` when its document kind is hidden from user listings.
 */
export function extractStoredDocumentSearchProjection(
  doc: StructuredDocumentShape,
  registry: DocumentProjectorRegistryInput = defaultDocumentProjectorRegistry,
): DocumentSearchProjection | null {
  const resolvedRegistry = resolveDocumentProjectorRegistry(registry);
  const state = readStoredDocumentState(doc, resolvedRegistry);
  if (!isSearchIndexableDocumentKind(state.documentKind)) {
    return null;
  }

  const rows =
    state.documentKind === DEFAULT_DOCUMENT_KIND
      ? []
      : listDocumentRows(doc).map((row) => ({
          id: row.id,
          fields: row.fields,
        }));
  const attachments = getDocumentAttachments(doc).map(({ mimeType, name }) => ({
    mimeType,
    name,
  }));

  return resolvedRegistry.extractStoredDocumentSearchProjection({
    attachments,
    documentKind: state.documentKind,
    rows,
    structuredFields: state.structuredFields,
    text: state.text,
    title: state.title,
  });
}
