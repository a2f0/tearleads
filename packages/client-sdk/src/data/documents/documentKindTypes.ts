import type { DocumentAttachment } from "./documentAttachment";
import type { DocumentRowSummary } from "./documentRowTypes";

export type StoredDocumentKind = string;

export interface DocumentFieldValidationIssue {
  field: string;
  message: string;
  value: unknown;
}

export interface ValidatedDocumentFields<TFields> {
  fields: TFields;
  issues: DocumentFieldValidationIssue[];
}

export interface DocumentProjectorInput {
  documentKind: StoredDocumentKind;
  structuredFields: Readonly<Record<string, unknown>>;
  text: string;
  rows?: ReadonlyArray<DocumentRowSummary> | undefined;
  attachments?: ReadonlyArray<DocumentAttachment> | undefined;
}

export interface DocumentProjection {
  avatarSlotId?: string | null | undefined;
  fieldValidationIssues: ReadonlyArray<DocumentFieldValidationIssue>;
  structuredFields: Readonly<Record<string, string>>;
  title: string;
}

export interface DocumentProjectorDefinition {
  kind: StoredDocumentKind;
  label?: string | undefined;
  searchAliases?: ReadonlyArray<string> | undefined;
  schemaVersion?: number | undefined;
  untitledTitle?: string | undefined;
  hasCalendarItems?: boolean | undefined;
  readsAttachments?: boolean | undefined;
}

export interface DocumentProjectorRegistry {
  getDefinition: (
    kind: StoredDocumentKind,
  ) => DocumentProjectorDefinition | undefined;
  getCalendarDocumentKinds: () => ReadonlyArray<StoredDocumentKind>;
  getStoredDocumentTypeLabel: (kind: StoredDocumentKind) => string;
  getUntitledDocumentTitle: (kind: StoredDocumentKind) => string;
}

export type DocumentProjectorRegistryInput =
  DocumentProjectorRegistry | ReadonlyArray<DocumentProjectorDefinition>;
