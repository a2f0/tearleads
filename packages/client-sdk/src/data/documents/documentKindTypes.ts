import type { LoroList, LoroMap } from "@tearleads/loro";
import type { ExecSql, SqlTableSchema } from "../sqlite/sqlSchema";
import type { DocumentAttachment } from "./documentAttachment";
import type {
  DocumentCalendarProjection,
  DocumentCalendarProjectionInput,
  NormalizedDocumentCalendarProjection,
} from "./documentCalendarProjection";
import type { DocumentRowSummary } from "./documentRowList";
import type {
  DocumentSearchContentProjection,
  DocumentSearchProjection,
  DocumentSearchProjectionInput,
} from "./documentSearchProjection";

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

export interface StoredDocumentState {
  /**
   * The attachment slot a list shows as the document's avatar, or null when
   * it has none. Undefined for a kind whose projector records no avatars, so
   * saving it writes nothing. Stored in `document_avatar_projection`.
   */
  avatarSlotId: string | null | undefined;
  documentKind: StoredDocumentKind;
  fieldValidationIssues: DocumentFieldValidationIssue[];
  structuredFields: Record<string, string>;
  text: string;
  title: string;
}

export interface StructuredDocumentMap {
  delete: (key: string) => void;
  entries: () => Array<[string, unknown]>;
  get: (key: string) => unknown;
  getOrCreateContainer: (
    key: string,
    container: LoroMap<Record<string, unknown>>,
  ) => StructuredDocumentMap;
  set: (key: string, value: string | number) => void;
}

export interface StructuredDocumentText {
  toString: () => string;
}

export interface StructuredDocumentShape {
  getList: (key: string) => LoroList;
  getMap: (key: string) => StructuredDocumentMap;
  getText: (key: string) => StructuredDocumentText;
}

export interface DocumentProjectorInput {
  documentKind: StoredDocumentKind;
  structuredFields: Readonly<Record<string, unknown>>;
  text: string;
  // The document's repeated rows (variables, readings, …), so a projector can
  // derive a count-based title. Absent for kinds that carry no row list.
  rows?: ReadonlyArray<DocumentRowSummary> | undefined;
  // The document's attachments, for a definition that `readsAttachments`.
  attachments?: ReadonlyArray<DocumentAttachment> | undefined;
}

export interface DocumentProjection {
  /**
   * The attachment slot a list shows as the document's avatar, or null for
   * none. Leave it undefined for a kind that has no avatars.
   */
  avatarSlotId?: string | null | undefined;
  fieldValidationIssues: ReadonlyArray<DocumentFieldValidationIssue>;
  structuredFields: Readonly<Record<string, string>>;
  title: string;
}

export interface DocumentClientProjectionSaveInput {
  containerId: string | null;
  documentId: string | null;
  documentKind: StoredDocumentKind;
  execSql: ExecSql;
  localId: string;
  structuredFields: Readonly<Record<string, string>>;
  text: string;
  title: string;
  updatedAt: string;
}

export interface DocumentClientProjectionDeleteInput {
  documentKind: StoredDocumentKind;
  execSql: ExecSql;
  localId: string;
}

export interface DocumentClientProjectionDefinition {
  delete?: (input: DocumentClientProjectionDeleteInput) => Promise<void> | void;
  save: (input: DocumentClientProjectionSaveInput) => Promise<void> | void;
  tables: ReadonlyArray<SqlTableSchema>;
}

export interface DocumentProjectorDefinition {
  kind: StoredDocumentKind;
  label?: string | undefined;
  /** Additional searchable type terms/aliases indexed alongside `label`. */
  searchAliases?: ReadonlyArray<string> | undefined;
  schemaVersion?: number | undefined;
  untitledTitle?: string | undefined;
  clientProjection?: DocumentClientProjectionDefinition | undefined;
  extractCalendarItems?:
    | ((
        input: DocumentCalendarProjectionInput,
      ) => DocumentCalendarProjection | null)
    | undefined;
  extractSearchText?:
    | ((
        input: DocumentSearchProjectionInput,
      ) => DocumentSearchContentProjection)
    | undefined;
  initialize?: ((doc: StructuredDocumentShape) => void) | undefined;
  project?: ((input: DocumentProjectorInput) => DocumentProjection) | undefined;
  /**
   * Whether `project` reads the document's attachments (to resolve its
   * avatar). Only then does a projection read and pass them.
   */
  readsAttachments?: boolean | undefined;
}

export interface DocumentProjectorRegistry {
  getDefinition: (
    kind: StoredDocumentKind,
  ) => DocumentProjectorDefinition | undefined;
  getCalendarDocumentKinds: () => ReadonlyArray<StoredDocumentKind>;
  getStoredDocumentTypeLabel: (kind: StoredDocumentKind) => string;
  getClientProjectionTables: () => ReadonlyArray<SqlTableSchema>;
  getUntitledDocumentTitle: (kind: StoredDocumentKind) => string;
  initializeStoredDocumentKind: (
    doc: StructuredDocumentShape,
    kind: StoredDocumentKind,
  ) => void;
  extractStoredDocumentCalendarProjection: (
    input: DocumentCalendarProjectionInput,
  ) => NormalizedDocumentCalendarProjection | null;
  extractStoredDocumentSearchProjection: (
    input: DocumentSearchProjectionInput,
  ) => DocumentSearchProjection;
  projectStoredDocumentState: (
    input: DocumentProjectorInput,
  ) => StoredDocumentState;
  deleteStoredDocumentClientProjection: (
    input: DocumentClientProjectionDeleteInput,
  ) => Promise<void>;
  saveStoredDocumentClientProjection: (
    input: DocumentClientProjectionSaveInput,
  ) => Promise<void>;
}

export type DocumentProjectorRegistryInput =
  | DocumentProjectorRegistry
  | ReadonlyArray<DocumentProjectorDefinition>;
