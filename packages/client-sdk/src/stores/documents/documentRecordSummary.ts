import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import {
  type DocumentProjectorRegistry,
  projectStoredDocumentState,
} from "../../data/documents/documentKinds";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import { normalizeEffectiveAccessLevel } from "../../data/keying/accessLevel";
import type { DocumentRecord } from "../../workflows/documents";

/** The title Explorer lists for a stored record. */
export function documentTitleFromRecord(
  record: DocumentRecord,
  documentProjectors: DocumentProjectorRegistry,
): string {
  return (
    record.title ??
    projectStoredDocumentState(
      {
        documentKind: record.documentKind ?? DEFAULT_DOCUMENT_KIND,
        structuredFields: {},
        text: record.text,
      },
      documentProjectors,
    ).title
  );
}

export function documentSummaryFromRecord(
  record: DocumentRecord,
  updatedAt: string,
  documentProjectors: DocumentProjectorRegistry,
): DocumentSummary {
  return {
    accessStateHash: record.accessStateHash ?? null,
    effectiveAccessLevel: normalizeEffectiveAccessLevel(
      record.effectiveAccessLevel,
    ),
    icon: record.icon && record.icon.length > 0 ? record.icon : null,
    id: record.id,
    containerId: record.containerId,
    documentKind: record.documentKind ?? DEFAULT_DOCUMENT_KIND,
    documentId: record.documentId,
    title: documentTitleFromRecord(record, documentProjectors),
    updatedAt,
  };
}
