import { Buffer } from "node:buffer";
import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  DocumentPullQueryItem,
  DocumentSyncRequest,
  QueryDocumentPullsRequest,
} from "@tearleads/validators/request";
import type {
  DocumentPullBatchFailure,
  DocumentPullBatchResultItem,
  DocumentSyncResponse,
  QueryDocumentPullsResponse,
} from "@tearleads/validators/response";
import {
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES,
  MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
  MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES,
} from "@tearleads/validators/util";
import {
  documentContentKeyBundleCacheKey,
  getDocumentContentKeyBundle,
  getDocumentContentKeyBundles,
  type StoredDocumentContentKeyBundle,
} from "../../../access/read/documentContentKeyStore";
import { readCommitCheckpoint } from "../../../documents/commitLsn";
import {
  resolveBaselineRedirectAfterSequence,
  selectServedSyncUpdates,
} from "../../../documents/documentSyncBaselineRedirect";
import {
  type BatchMissingUpdatePageResult,
  listDocumentsWithStoredBaselines,
  listMissingDocumentUpdatePagesBatch,
  readDocumentUpdateUpperBounds,
  readProcessedThroughSequences,
} from "../../../documents/documentUpdateBatchReads";
import { countDocumentUpdatesThrough } from "../../../documents/documentUpdateCount";
import {
  type DocumentUpdateCursorPosition,
  type MissingDocumentUpdatePage,
  resolveDocumentUpdateCursorBounds,
} from "../../../documents/documentUpdateStore";
import { isCanonicalLowercaseUuid } from "../../../utils/postgresSql";
import {
  DocumentMutationError,
  documentSyncStateStale,
  toMutationError,
} from "./errors";
import {
  type AuthorizedPullItem,
  lockAndAuthorizeDocumentPullBatch,
  requireDocumentPullBatchFailure,
} from "./queryDocumentPullsAuth";
import { resolveSyncContentKeyBundle } from "./syncContentKeyBundle";
import {
  resolveSyncPullPagePlan,
  type SyncPullPagePlan,
} from "./syncPullPagination";
import { buildPaginatedSyncPullResponse } from "./syncPullResponse";
import { materializeMissingSyncUpdatePageEntries } from "./syncResponseUpdates";

const BATCH_RESPONSE_WRAPPER_OVERHEAD_BYTES = 64;
const PER_ITEM_RESULT_WRAPPER_BYTES = 96;
const MAX_COMMIT_LSN = "FFFFFFFF/FFFFFFFF";

export interface QueryDocumentPullsBudget {
  readonly maxBatchResponseBytes?: number | undefined;
  readonly maxBatchUpdateBytes?: number | undefined;
}

export interface QueryDocumentPullsInput {
  readonly budget?: QueryDocumentPullsBudget | undefined;
  readonly fingerprint: string;
  readonly request: QueryDocumentPullsRequest;
  readonly userId: string;
}

type SyncResponseWithoutCommit = Omit<
  DocumentSyncResponse,
  "commitLsn" | "commitLsnMode"
>;

interface PlannedPullItem {
  readonly contentKeyBundle: StoredDocumentContentKeyBundle;
  readonly documentId: string;
  readonly effectivePlan: SyncPullPagePlan;
  readonly item: DocumentPullQueryItem;
  readonly pullIdentity: {
    readonly contentKeyEpoch: number;
    readonly documentId: string;
    readonly linkSetManifestHash: string;
    readonly targetHash: string;
  };
  readonly pullPagePlan: SyncPullPagePlan;
}

function toReadOnlySyncRequest(
  item: DocumentPullQueryItem,
): DocumentSyncRequest {
  const { documentId: _documentId, ...fields } = item;
  return { ...fields, outgoingUpdates: [] };
}

function isPageByteCeilingError(error: unknown): boolean {
  return (
    error instanceof DocumentMutationError &&
    error.status === 409 &&
    error.message.includes("exceed") &&
    error.message.includes("pull page byte ceiling")
  );
}

async function planAuthorizedPullItem(input: {
  readonly cursorHmacKey: string;
  readonly docsWithBaselines: ReadonlySet<string>;
  readonly entry: AuthorizedPullItem;
  readonly preloadedBundle: StoredDocumentContentKeyBundle | undefined;
  readonly processedThroughSequence: number;
  readonly tx: DatabaseTransaction;
  readonly upperBound: DocumentUpdateCursorPosition | null;
}): Promise<PlannedPullItem> {
  const { documentId, item, lockedTargets } = input.entry;
  const syncRequest = toReadOnlySyncRequest(item);
  const { contentKeyBundle } = await resolveSyncContentKeyBundle({
    createdBundle: input.preloadedBundle,
    documentId,
    executor: input.tx,
    lockedTargets,
    persistMetadataRefresh: false,
    request: syncRequest,
  });
  const pullIdentity = {
    contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
    documentId,
    linkSetManifestHash: contentKeyBundle.linkSetManifestHash,
    targetHash: contentKeyBundle.targetHash,
  };
  const pullPagePlan = await resolveSyncPullPagePlan({
    countUpdatesThrough: (sequence) =>
      countDocumentUpdatesThrough(input.tx, { documentId, sequence }),
    cursorHmacKey: input.cursorHmacKey,
    identity: pullIdentity,
    processedThroughSequence: input.processedThroughSequence,
    request: syncRequest,
    resolveCursorBounds: (cursor) =>
      resolveDocumentUpdateCursorBounds(input.tx, { ...cursor, documentId }),
    upperBound: input.upperBound,
  });
  const afterSequence =
    item.historyMode === "raw" || !input.docsWithBaselines.has(documentId)
      ? pullPagePlan.afterSequence
      : await resolveBaselineRedirectAfterSequence({
          afterSequence: pullPagePlan.afterSequence,
          contentKeyEpoch: contentKeyBundle.contentKeyEpoch,
          documentId,
          executor: input.tx,
          firstPage: item.pullCursor === undefined,
          localVersionVector: item.localVersionVector,
          upperBoundSequence: pullPagePlan.upperBoundSequence,
        });
  return {
    contentKeyBundle,
    documentId,
    effectivePlan: { ...pullPagePlan, afterSequence },
    item,
    pullIdentity,
    pullPagePlan,
  };
}

async function buildItemPullResponseWithoutCommit(input: {
  readonly cursorHmacKey: string;
  readonly maxBytes: number;
  readonly planned: PlannedPullItem;
  readonly rawPage: MissingDocumentUpdatePage;
  readonly tx: DatabaseTransaction;
}): Promise<SyncResponseWithoutCommit> {
  const { contentKeyBundle, documentId, item, pullIdentity, pullPagePlan } =
    input.planned;
  const materialized = await materializeMissingSyncUpdatePageEntries(
    input.rawPage,
    item.expectedTargetHash,
  );
  if (
    materialized.entries.some(
      (entry) =>
        entry.writeHeader.contentKeyEpoch > contentKeyBundle.contentKeyEpoch,
    )
  ) {
    throw documentSyncStateStale(
      "Document content key changed while building sync response",
    );
  }
  const entries =
    item.historyMode === "raw"
      ? selectServedSyncUpdates({
          baselineCoverage: null,
          currentContentKeyEpoch: contentKeyBundle.contentKeyEpoch,
          entries: materialized.entries,
          historyMode: "raw",
        })
      : materialized.entries;
  return buildPaginatedSyncPullResponse({
    base: { acceptedOutgoingUpdateIds: [], documentId },
    cursorHmacKey: input.cursorHmacKey,
    entries,
    historyMode: item.historyMode,
    identity: pullIdentity,
    loadContentKeyBundle: (epoch) =>
      getDocumentContentKeyBundle(documentId, epoch, input.tx),
    maxBytes: input.maxBytes,
    page: materialized.page,
    plan: pullPagePlan,
  });
}

async function planAuthorizedPullBatch(input: {
  readonly authorized: readonly AuthorizedPullItem[];
  readonly cursorHmacKey: string;
  readonly failures: Map<string, DocumentPullBatchFailure>;
  readonly tx: DatabaseTransaction;
}): Promise<PlannedPullItem[]> {
  const docIds = input.authorized.map((entry) => entry.documentId);
  const preloadedBundles = await getDocumentContentKeyBundles(
    input.authorized.map((entry) => ({
      contentKeyEpoch: entry.item.contentKeyEpoch,
      documentId: entry.documentId,
    })),
    input.tx,
  );
  const upperBounds = await readDocumentUpdateUpperBounds(input.tx, docIds);
  const docsWithBaselines = await listDocumentsWithStoredBaselines(
    input.tx,
    docIds,
  );
  const processedSequences = await readProcessedThroughSequences(
    input.tx,
    input.authorized.map((entry) => ({
      documentId: entry.documentId,
      processedThroughUpdateId: entry.item.processedThroughUpdateId,
    })),
  );
  const plannedItems: PlannedPullItem[] = [];
  for (const entry of input.authorized) {
    try {
      plannedItems.push(
        await planAuthorizedPullItem({
          cursorHmacKey: input.cursorHmacKey,
          docsWithBaselines,
          entry,
          preloadedBundle: preloadedBundles.get(
            documentContentKeyBundleCacheKey(
              entry.documentId,
              entry.item.contentKeyEpoch,
            ),
          ),
          processedThroughSequence:
            processedSequences.get(entry.documentId) ?? 0,
          tx: input.tx,
          upperBound: upperBounds.get(entry.documentId) ?? null,
        }),
      );
    } catch (error) {
      input.failures.set(
        entry.documentId,
        requireDocumentPullBatchFailure(error),
      );
    }
  }
  return plannedItems;
}

async function materializeOnePlannedResponse(input: {
  readonly allowDeferOnOverflow: boolean;
  readonly cursorHmacKey: string;
  readonly pageResult: BatchMissingUpdatePageResult | undefined;
  readonly planned: PlannedPullItem;
  readonly remainingBytes: number;
  readonly tx: DatabaseTransaction;
}): Promise<
  | { readonly kind: "deferred" }
  | { readonly failure: DocumentPullBatchFailure; readonly kind: "failed" }
  | {
      readonly consumedBytes: number;
      readonly kind: "ok";
      readonly response: SyncResponseWithoutCommit;
    }
> {
  if (input.pageResult?.status === "deferred") return { kind: "deferred" };
  if (!input.pageResult || input.pageResult.status === "rejected") {
    return {
      failure: requireDocumentPullBatchFailure(
        input.pageResult?.reason ??
          documentSyncStateStale("Document pull page missing"),
      ),
      kind: "failed",
    };
  }
  const itemMaxBytes = input.remainingBytes - PER_ITEM_RESULT_WRAPPER_BYTES;
  if (input.allowDeferOnOverflow && itemMaxBytes <= 0) {
    return { kind: "deferred" };
  }
  try {
    const response = await buildItemPullResponseWithoutCommit({
      cursorHmacKey: input.cursorHmacKey,
      maxBytes: Math.min(
        MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES,
        Math.max(1, itemMaxBytes),
      ),
      planned: input.planned,
      rawPage: input.pageResult.value,
      tx: input.tx,
    });
    const consumedBytes =
      Buffer.byteLength(
        JSON.stringify({
          ...response,
          commitLsn: MAX_COMMIT_LSN,
          commitLsnMode: "untracked",
        }),
        "utf8",
      ) + PER_ITEM_RESULT_WRAPPER_BYTES;
    return { consumedBytes, kind: "ok", response };
  } catch (error) {
    if (input.allowDeferOnOverflow && isPageByteCeilingError(error)) {
      return { kind: "deferred" };
    }
    return {
      failure: requireDocumentPullBatchFailure(error),
      kind: "failed",
    };
  }
}

async function materializePlannedPullResponses(input: {
  readonly cursorHmacKey: string;
  readonly deferredDocIds: Set<string>;
  readonly failures: Map<string, DocumentPullBatchFailure>;
  readonly maxBatchResponseBytes: number;
  readonly pagesByDocId: ReadonlyMap<string, BatchMissingUpdatePageResult>;
  readonly plannedItems: readonly PlannedPullItem[];
  readonly tx: DatabaseTransaction;
}): Promise<Map<string, SyncResponseWithoutCommit>> {
  const responses = new Map<string, SyncResponseWithoutCommit>();
  let remainingBytes =
    input.maxBatchResponseBytes - BATCH_RESPONSE_WRAPPER_OVERHEAD_BYTES;
  for (const planned of input.plannedItems) {
    const settled = await materializeOnePlannedResponse({
      allowDeferOnOverflow: responses.size > 0,
      cursorHmacKey: input.cursorHmacKey,
      pageResult: input.pagesByDocId.get(planned.documentId),
      planned,
      remainingBytes,
      tx: input.tx,
    });
    if (settled.kind === "deferred") {
      input.deferredDocIds.add(planned.documentId);
    } else if (settled.kind === "failed") {
      input.failures.set(planned.documentId, settled.failure);
    } else {
      remainingBytes -= settled.consumedBytes;
      responses.set(planned.documentId, settled.response);
    }
  }
  return responses;
}

async function executeDocumentPullBatchTransaction(input: {
  readonly budget?: QueryDocumentPullsBudget | undefined;
  readonly cursorHmacKey: string;
  readonly deferredDocIds: Set<string>;
  readonly failures: Map<string, DocumentPullBatchFailure>;
  readonly fingerprint: string;
  readonly items: readonly DocumentPullQueryItem[];
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<Map<string, SyncResponseWithoutCommit>> {
  const authorized = await lockAndAuthorizeDocumentPullBatch(input);
  if (authorized.length === 0) return new Map();

  const plannedItems = await planAuthorizedPullBatch({
    authorized,
    cursorHmacKey: input.cursorHmacKey,
    failures: input.failures,
    tx: input.tx,
  });
  if (plannedItems.length === 0) return new Map();

  const pagesByDocId = await listMissingDocumentUpdatePagesBatch(
    input.tx,
    plannedItems.map((planned) => ({
      afterSequence: planned.effectivePlan.afterSequence,
      documentId: planned.documentId,
      localVersionVector: planned.item.localVersionVector,
      maxSerializedBytes: MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES,
      maxUpdates: Math.min(
        planned.item.maxPageUpdates ?? MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
        MAX_DOCUMENT_SYNC_RESPONSE_PAGE_UPDATES,
      ),
      upperBoundSequence: planned.effectivePlan.upperBoundSequence,
    })),
    input.budget?.maxBatchUpdateBytes ??
      MAX_DOCUMENT_SYNC_RESPONSE_UPDATE_PAGE_BYTES,
  );
  return materializePlannedPullResponses({
    cursorHmacKey: input.cursorHmacKey,
    deferredDocIds: input.deferredDocIds,
    failures: input.failures,
    maxBatchResponseBytes:
      input.budget?.maxBatchResponseBytes ??
      MAX_DOCUMENT_SYNC_RESPONSE_PAGE_BYTES,
    pagesByDocId,
    plannedItems,
    tx: input.tx,
  });
}

export async function runQueryDocumentPullsWorkflow(
  db: ApiDatabase,
  input: QueryDocumentPullsInput,
  cursorHmacKey: string,
): Promise<QueryDocumentPullsResponse> {
  const failures = new Map<string, DocumentPullBatchFailure>();
  const deferredDocIds = new Set<string>();
  const validItems: DocumentPullQueryItem[] = [];
  for (const item of input.request.items) {
    if (!isCanonicalLowercaseUuid(item.documentId)) {
      failures.set(item.documentId, {
        body: { error: "Invalid documentId" },
        status: 400,
      });
      continue;
    }
    validItems.push(item);
  }
  if (validItems.length === 0) {
    return {
      results: input.request.items.map((item) => {
        const failure = failures.get(item.documentId);
        if (!failure) throw new Error("Unsettled invalid documentId item");
        return { documentId: item.documentId, failure };
      }),
    };
  }

  try {
    const responsesWithoutCommit = await db.transaction((tx) =>
      executeDocumentPullBatchTransaction({
        budget: input.budget,
        cursorHmacKey,
        deferredDocIds,
        failures,
        fingerprint: input.fingerprint,
        items: validItems,
        tx,
        userId: input.userId,
      }),
    );
    const checkpoint =
      responsesWithoutCommit.size > 0 ? await readCommitCheckpoint(db) : null;
    const results: DocumentPullBatchResultItem[] = input.request.items.map(
      (item) => {
        const sync = responsesWithoutCommit.get(item.documentId);
        if (sync && checkpoint) {
          return {
            documentId: item.documentId,
            sync: { ...sync, ...checkpoint },
          };
        }
        if (deferredDocIds.has(item.documentId)) {
          return { deferred: true, documentId: item.documentId };
        }
        const failure = failures.get(item.documentId);
        if (!failure) {
          throw new Error(
            `Document pull batch item ${item.documentId} settled without result`,
          );
        }
        return { documentId: item.documentId, failure };
      },
    );
    return { results };
  } catch (error) {
    const mutationError = toMutationError(error);
    if (mutationError) throw mutationError;
    throw error;
  }
}
