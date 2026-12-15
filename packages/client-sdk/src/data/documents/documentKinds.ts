import { DEFAULT_DOCUMENT_KIND } from "./documentConstants";
import { getDocumentAttachments } from "./documentContent";
import {
  defaultDocumentProjectorRegistry,
  getFieldsMap,
  getMetadataMap,
  isStoredDocumentKind,
  isStructuredDocumentKind,
  resolveDocumentProjectorRegistry,
} from "./documentKindRegistry";
import type {
  DocumentClientProjectionDefinition,
  DocumentClientProjectionDeleteInput,
  DocumentClientProjectionSaveInput,
  DocumentFieldValidationIssue,
  DocumentProjection,
  DocumentProjectorDefinition,
  DocumentProjectorInput,
  DocumentProjectorRegistry,
  DocumentProjectorRegistryInput,
  StoredDocumentKind,
  StoredDocumentState,
  StructuredDocumentMap,
  StructuredDocumentShape,
  StructuredDocumentText,
  ValidatedDocumentFields,
} from "./documentKindTypes";
import { listDocumentRows } from "./documentRowList";

export {
  createDocumentProjectorRegistry,
  DOCUMENT_FIELDS_MAP_KEY,
  defaultDocumentProjectorRegistry,
  deriveStoredDocumentTitle,
  getStoredDocumentTypeLabel,
  getUntitledDocumentTitle,
  projectStoredDocumentState,
  readStringDocumentField,
  resolveDocumentProjectorRegistry,
} from "./documentKindRegistry";
export type {
  DocumentClientProjectionDefinition,
  DocumentClientProjectionDeleteInput,
  DocumentClientProjectionSaveInput,
  DocumentFieldValidationIssue,
  DocumentProjection,
  DocumentProjectorDefinition,
  DocumentProjectorInput,
  DocumentProjectorRegistry,
  DocumentProjectorRegistryInput,
  StoredDocumentKind,
  StoredDocumentState,
  StructuredDocumentMap,
  StructuredDocumentShape,
  StructuredDocumentText,
  ValidatedDocumentFields,
};

const DOCUMENT_KIND_KEY = "kind";

function getDocumentText(doc: StructuredDocumentShape): string {
  return doc.getText("text").toString();
}

function readDocumentKind(doc: StructuredDocumentShape): StoredDocumentKind {
  const kind = getMetadataMap(doc).get(DOCUMENT_KIND_KEY);
  return isStoredDocumentKind(kind) ? kind : DEFAULT_DOCUMENT_KIND;
}

function readStructuredFields(
  doc: StructuredDocumentShape,
): Record<string, unknown> {
  return Object.fromEntries(getFieldsMap(doc).entries());
}

export function readStoredDocumentState(
  doc: StructuredDocumentShape,
  registry: DocumentProjectorRegistryInput = defaultDocumentProjectorRegistry,
): StoredDocumentState {
  const resolvedRegistry = resolveDocumentProjectorRegistry(registry);
  const documentKind = readDocumentKind(doc);
  const text = getDocumentText(doc);
  const structuredFields = isStructuredDocumentKind(documentKind)
    ? readStructuredFields(doc)
    : {};
  const rows = isStructuredDocumentKind(documentKind)
    ? listDocumentRows(doc).map((row) => ({ id: row.id, fields: row.fields }))
    : [];

  const readsAttachments =
    resolvedRegistry.getDefinition(documentKind)?.readsAttachments === true;
  return resolvedRegistry.projectStoredDocumentState({
    attachments: readsAttachments ? getDocumentAttachments(doc) : undefined,
    documentKind,
    structuredFields,
    text,
    rows,
  });
}

export function initializeStoredDocumentKind(
  doc: StructuredDocumentShape,
  kind: StoredDocumentKind,
  registry: DocumentProjectorRegistryInput = defaultDocumentProjectorRegistry,
): void {
  resolveDocumentProjectorRegistry(registry).initializeStoredDocumentKind(
    doc,
    kind,
  );
}

export function writeStoredDocumentFields(
  doc: StructuredDocumentShape,
  kind: Exclude<StoredDocumentKind, "note">,
  patch: Readonly<Record<string, string | number | undefined>>,
  registry: DocumentProjectorRegistryInput = defaultDocumentProjectorRegistry,
): void {
  resolveDocumentProjectorRegistry(registry).initializeStoredDocumentKind(
    doc,
    kind,
  );
  const fields = getFieldsMap(doc);

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      fields.delete(key);
      continue;
    }

    fields.set(key, value);
  }
}
