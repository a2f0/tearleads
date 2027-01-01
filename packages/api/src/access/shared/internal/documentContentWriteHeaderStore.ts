import { documentContentWriteHeaders } from "@tearleads/api-shared/schema";
import type { DocumentContentKeyTarget, WriteHeader } from "@tearleads/crypto";
import { inArray } from "drizzle-orm";
import {
  commonWriteHeaderValues,
  createContentWriteHeaderStore,
  firstStoredWriteHeader,
  loadStoredWriteHeaderById,
  writeHeaderColumns,
  writeHeaderKindOptions,
} from "./contentWriteHeaderStore";
import { DocumentContentKeyBundleError } from "./documentContentKeyTargets";

interface StoreDocumentContentWriteHeaderInput {
  readonly authorizationTargets: readonly DocumentContentKeyTarget[];
  readonly documentId: string;
  readonly header: WriteHeader;
  readonly headerHash: string;
  readonly updateId: string;
}

export interface DocumentContentWriteHeaderRow {
  authorizationTargets: DocumentContentKeyTarget[];
  header: WriteHeader;
  headerHash: string;
  readonly recordId: string;
}

const documentWriteHeaderColumns = writeHeaderColumns(
  documentContentWriteHeaders,
);

const documentContentWriteHeaderStore = createContentWriteHeaderStore<
  StoreDocumentContentWriteHeaderInput,
  DocumentContentWriteHeaderRow
>({
  ...writeHeaderKindOptions(
    "document",
    (message) => new DocumentContentKeyBundleError(message, 409),
  ),
  getObjectId: (input) => input.documentId,
  getRecordId: (input) => input.updateId,
  insert: (input, executor) =>
    firstStoredWriteHeader(
      executor
        .insert(documentContentWriteHeaders)
        .values({
          ...commonWriteHeaderValues(input),
          authorizationTargets: [...input.authorizationTargets],
          documentId: input.documentId,
          updateId: input.updateId,
        })
        .onConflictDoNothing()
        .returning(documentWriteHeaderColumns),
    ),
  list: (updateIds, executor) =>
    executor
      .select({
        recordId: documentContentWriteHeaders.updateId,
        authorizationTargets: documentContentWriteHeaders.authorizationTargets,
        ...documentWriteHeaderColumns,
      })
      .from(documentContentWriteHeaders)
      .where(inArray(documentContentWriteHeaders.updateId, updateIds)),
  loadStoredHeader: (updateId, executor) =>
    loadStoredWriteHeaderById(
      {
        recordIdColumn: documentContentWriteHeaders.updateId,
        table: documentContentWriteHeaders,
      },
      updateId,
      executor,
    ),
});

export const storeDocumentContentWriteHeader =
  documentContentWriteHeaderStore.store;
export const listDocumentContentWriteHeaders =
  documentContentWriteHeaderStore.list;
