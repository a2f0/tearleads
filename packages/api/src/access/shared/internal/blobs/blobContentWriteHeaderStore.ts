import type { BlobWriteAuthorization } from "@tearleads/api-shared/schema";
import { blobContentWriteHeaders } from "@tearleads/api-shared/schema";
import type { WriteHeader } from "@tearleads/crypto";
import { inArray } from "drizzle-orm";
import {
  commonWriteHeaderValues,
  createContentWriteHeaderStore,
  firstStoredWriteHeader,
  loadStoredWriteHeaderById,
  writeHeaderColumns,
  writeHeaderKindOptions,
} from "../contentWriteHeaderStore";
import {
  BlobContentKeyBundleError,
  ensurePositiveContentKeyEpoch,
} from "./blobContentKeyTargets";

interface StoreBlobContentWriteHeaderInput {
  readonly authorization: BlobWriteAuthorization;
  readonly blobId: string;
  readonly header: WriteHeader;
  readonly headerHash: string;
  readonly recordId: string;
}

export interface BlobContentWriteHeaderRow {
  authorization: BlobWriteAuthorization;
  header: WriteHeader;
  headerHash: string;
  readonly recordId: string;
}

const blobWriteHeaderColumns = writeHeaderColumns(blobContentWriteHeaders);

const store = createContentWriteHeaderStore<
  StoreBlobContentWriteHeaderInput,
  BlobContentWriteHeaderRow
>({
  ...writeHeaderKindOptions(
    "blob",
    (message) => new BlobContentKeyBundleError(message, 409),
  ),
  ensureContentKeyEpoch: ensurePositiveContentKeyEpoch,
  getObjectId: (input) => input.blobId,
  getRecordId: (input) => input.recordId,
  insert: (input, executor) =>
    firstStoredWriteHeader(
      executor
        .insert(blobContentWriteHeaders)
        .values({
          ...commonWriteHeaderValues(input),
          authorization: input.authorization,
          blobId: input.blobId,
          recordId: input.recordId,
        })
        .onConflictDoNothing()
        .returning(blobWriteHeaderColumns),
    ),
  list: (recordIds, executor) =>
    executor
      .select({
        authorization: blobContentWriteHeaders.authorization,
        ...blobWriteHeaderColumns,
        recordId: blobContentWriteHeaders.recordId,
      })
      .from(blobContentWriteHeaders)
      .where(inArray(blobContentWriteHeaders.recordId, recordIds)),
  loadStoredHeader: (recordId, executor) =>
    loadStoredWriteHeaderById(
      {
        recordIdColumn: blobContentWriteHeaders.recordId,
        table: blobContentWriteHeaders,
      },
      recordId,
      executor,
    ),
});

export const storeBlobContentWriteHeader = store.store;
export const listBlobContentWriteHeaders = store.list;

export async function getBlobContentWriteHeader(
  blobId: string,
  executor: Parameters<typeof store.list>[1],
) {
  return (await store.list([blobId], executor)).get(blobId);
}
