import { ensureDocumentsSchema } from "./internal/ensureDocumentsSchema";
import { documentRowQueryPersistence } from "./internal/rowQueryPersistence";
import type { DocumentsPersistence } from "./types";

export type DocumentReadPersistence = Pick<
  DocumentsPersistence,
  "ensureSchema" | "findLocalIdByDocumentId" | "loadDocument"
>;

/**
 * Zero-Loro read-only document row and schema persistence helpers.
 */
export const documentReadPersistence: DocumentReadPersistence = {
  ensureSchema: ensureDocumentsSchema,
  findLocalIdByDocumentId: documentRowQueryPersistence.findLocalIdByDocumentId,
  loadDocument: documentRowQueryPersistence.loadDocument,
};
