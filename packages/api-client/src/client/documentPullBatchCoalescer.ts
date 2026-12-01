import {
  documentSyncOperation,
  operationRequestPath,
  queryDocumentPullsOperation,
} from "@tearleads/validators/operation";
import {
  type DocumentPullQueryItem,
  type DocumentSyncRequest,
  MAX_DOCUMENT_PULL_BATCH_ITEMS,
} from "@tearleads/validators/request";
import type {
  DocumentPullBatchResultItem,
  DocumentSyncResponse,
} from "@tearleads/validators/response";
import { MAX_DOCUMENT_SYNC_REQUEST_BYTES } from "@tearleads/validators/util";
import { describeErrorResponse } from "../requestInternals";
import {
  type ResourceRequestActivity,
  resourceRequestActivity,
} from "../resourceRequestActivity";
import { retiredRequest } from "../sessionResponse";
import { SharedRequestScope } from "../sharedRequestScope";
import {
  privateRead,
  type RequestResult,
  type RequestResultOptions,
} from "../types";
import type { ApiClientContext } from "./apiClientContext";
import {
  type DocumentPullBatchFlushEvent,
  type DocumentPullBatchFlushState,
  transitionDocumentPullBatchFlush,
} from "./documentPullBatchFlushState";

const BATCH_PLANNER_MAX_WAIT_MS = 10;
const BATCH_BODY_OVERHEAD_BYTES = 64;
const FALLBACK_SINGLE_CONCURRENCY = 4;

const HTTP_STATUS_TEXT: Readonly<Record<number, string>> = {
  400: "Bad Request",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  409: "Conflict",
};

interface QueuedDocumentPull {
  readonly documentId: string;
  readonly fallbackSingle: () => Promise<RequestResult<DocumentSyncResponse>>;
  readonly item: DocumentPullQueryItem;
  readonly itemBytes: number;
  readonly options: RequestResultOptions;
  readonly resolve: (result: RequestResult<DocumentSyncResponse>) => void;
  readonly singlePath: string;
  readonly stillCurrent: () => boolean;
}

export function toCoalesceableDocumentPullItem(
  documentId: string,
  input: DocumentSyncRequest,
  options: RequestResultOptions,
): DocumentPullQueryItem | null {
  if (
    input.outgoingUpdates.length > 0 ||
    input.supportsPullPagination !== true ||
    input.authorizingContainerPathRefs !== undefined ||
    input.baselineStageId !== undefined ||
    input.containerRekeys !== undefined ||
    input.contentKeyBundle !== undefined ||
    input.inlineRekeyCommitId !== undefined ||
    options.headers !== undefined ||
    options.signal !== undefined ||
    options.onSessionRenewed !== undefined ||
    options.retryOnSessionExpired !== undefined
  ) {
    return null;
  }
  return {
    contentKeyEpoch: input.contentKeyEpoch,
    documentId,
    expectedLinkSetManifestHash: input.expectedLinkSetManifestHash,
    expectedTargetHash: input.expectedTargetHash,
    ...(input.historyMode === undefined
      ? {}
      : { historyMode: input.historyMode }),
    localVersionVector: input.localVersionVector,
    ...(input.maxPageUpdates === undefined
      ? {}
      : { maxPageUpdates: input.maxPageUpdates }),
    ...(input.minLsn === undefined ? {} : { minLsn: input.minLsn }),
    ...(input.processedThroughUpdateId === undefined
      ? {}
      : { processedThroughUpdateId: input.processedThroughUpdateId }),
    ...(input.pullCursor === undefined ? {} : { pullCursor: input.pullCursor }),
    supportsPullPagination: true,
  };
}

function packUniquePullChunks(
  entries: readonly QueuedDocumentPull[],
): QueuedDocumentPull[][] {
  const chunks: Array<{
    bytes: number;
    entries: QueuedDocumentPull[];
    ids: Set<string>;
  }> = [];
  const maxChunkBytes =
    MAX_DOCUMENT_SYNC_REQUEST_BYTES - BATCH_BODY_OVERHEAD_BYTES;
  for (const entry of entries) {
    const target = chunks.find(
      (chunk) =>
        chunk.entries.length < MAX_DOCUMENT_PULL_BATCH_ITEMS &&
        !chunk.ids.has(entry.documentId) &&
        (chunk.entries.length === 0 ||
          chunk.bytes + 1 + entry.itemBytes <= maxChunkBytes),
    );
    if (target) {
      target.bytes += (target.entries.length === 0 ? 0 : 1) + entry.itemBytes;
      target.entries.push(entry);
      target.ids.add(entry.documentId);
    } else {
      chunks.push({
        bytes: entry.itemBytes,
        entries: [entry],
        ids: new Set([entry.documentId]),
      });
    }
  }
  return chunks.map((chunk) => chunk.entries);
}

function createBatchResourceActivity(
  chunk: readonly QueuedDocumentPull[],
): ResourceRequestActivity {
  return {
    finish() {
      for (const entry of chunk) {
        entry.options[resourceRequestActivity]?.finish();
      }
    },
    start(metrics, identity) {
      for (const entry of chunk) {
        entry.options[resourceRequestActivity]?.start(
          metrics,
          identity,
          documentSyncOperation,
        );
      }
    },
  };
}

async function runBoundedFallbacks(
  entries: readonly QueuedDocumentPull[],
): Promise<void> {
  const pending = [...entries];
  const worker = async (): Promise<void> => {
    for (
      let entry = pending.shift();
      entry !== undefined;
      entry = pending.shift()
    ) {
      entry.resolve(
        entry.stillCurrent()
          ? await entry.fallbackSingle()
          : retiredRequest("POST", entry.singlePath),
      );
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(FALLBACK_SINGLE_CONCURRENCY, pending.length) },
      worker,
    ),
  );
}

function partitionBatchResults(
  chunk: readonly QueuedDocumentPull[],
  results: readonly DocumentPullBatchResultItem[],
) {
  const byId = new Map(results.map((item) => [item.documentId, item]));
  const deferredEntries: QueuedDocumentPull[] = [];
  const immediateEntries: Array<{
    readonly entry: QueuedDocumentPull;
    readonly item: Exclude<
      DocumentPullBatchResultItem,
      { readonly deferred: true }
    >;
  }> = [];
  for (const entry of chunk) {
    const item = byId.get(entry.documentId);
    if (!item || "deferred" in item) {
      deferredEntries.push(entry);
    } else {
      immediateEntries.push({ entry, item });
    }
  }
  return { deferredEntries, immediateEntries };
}

export class DocumentPullBatchCoalescer {
  private queue: QueuedDocumentPull[] = [];
  private flushState: DocumentPullBatchFlushState<
    ReturnType<typeof setTimeout>
  > = { status: "idle" };
  private readonly heldSlots = new Set<object>();
  private inFlightBatchedEntries = 0;
  private inFlightSingularSyncs = 0;

  constructor(private readonly context: ApiClientContext) {}

  holdSlot = (): (() => void) => {
    const token = {};
    this.heldSlots.add(token);
    return () => {
      if (this.heldSlots.delete(token)) {
        this.scheduleFlushIfReady();
      }
    };
  };

  noteSingularSyncStart(): () => void {
    this.inFlightSingularSyncs += 1;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.inFlightSingularSyncs -= 1;
      this.scheduleFlushIfReady();
    };
  }

  enqueue(input: {
    readonly documentId: string;
    readonly fallbackSingle: () => Promise<RequestResult<DocumentSyncResponse>>;
    readonly item: DocumentPullQueryItem;
    readonly options: RequestResultOptions;
  }): Promise<RequestResult<DocumentSyncResponse>> {
    const singlePath = operationRequestPath(documentSyncOperation, {
      documentId: input.documentId,
    });
    const session = this.context.runtime.responseRequest.sessionSignal?.();
    const stillCurrent = () =>
      session?.aborted !== true && input.options.stillCurrent?.() !== false;
    const itemBytes = new TextEncoder().encode(
      JSON.stringify(input.item),
    ).byteLength;
    return new Promise((resolve) => {
      this.queue.push({
        documentId: input.documentId,
        fallbackSingle: input.fallbackSingle,
        item: input.item,
        itemBytes,
        options: input.options,
        resolve,
        singlePath,
        stillCurrent,
      });
      this.scheduleFlushIfReady();
    });
  }

  private applyFlushEvent(
    event: DocumentPullBatchFlushEvent<ReturnType<typeof setTimeout>>,
  ): void {
    const { effect, nextState } = transitionDocumentPullBatchFlush(
      this.flushState,
      event,
    );
    this.flushState = nextState;
    switch (effect.kind) {
      case "none":
        return;
      case "cancel-timer":
        clearTimeout(effect.timer);
        return;
      case "cancel-timer-and-queue-microtask":
        clearTimeout(effect.timer);
        this.enqueueFlushMicrotask();
        return;
      case "queue-microtask":
        this.enqueueFlushMicrotask();
        return;
      case "arm-timer": {
        const timer = setTimeout(() => {
          this.applyFlushEvent({ type: "timer-fired" });
          if (this.queue.length > 0) {
            void this.flushDrained(this.queue.splice(0));
          }
        }, BATCH_PLANNER_MAX_WAIT_MS);
        this.applyFlushEvent({ timer, type: "timer-armed" });
      }
    }
  }

  private enqueueFlushMicrotask(): void {
    queueMicrotask(() => {
      this.applyFlushEvent({ type: "microtask-fired" });
      if (this.queue.length > 0) {
        void this.flushDrained(this.queue.splice(0));
      }
    });
  }

  private scheduleFlushIfReady(): void {
    const allSlotsAccountedFor =
      this.queue.length >= MAX_DOCUMENT_PULL_BATCH_ITEMS ||
      this.queue.length +
        this.inFlightBatchedEntries +
        this.inFlightSingularSyncs >=
        this.heldSlots.size;
    this.applyFlushEvent({
      allSlotsAccountedFor,
      queueLength: this.queue.length,
      type: "reconcile",
    });
  }

  private async flushDrained(
    drained: readonly QueuedDocumentPull[],
  ): Promise<void> {
    const active: QueuedDocumentPull[] = [];
    for (const entry of drained) {
      if (!entry.stillCurrent()) {
        entry.resolve(retiredRequest("POST", entry.singlePath));
      } else {
        active.push(entry);
      }
    }
    if (active.length === 0) return;
    const chunks = packUniquePullChunks(active);
    await Promise.all(chunks.map((chunk) => this.dispatchChunk(chunk)));
  }

  private async dispatchChunk(
    chunk: readonly QueuedDocumentPull[],
  ): Promise<void> {
    const [first, ...rest] = chunk;
    if (!first) return;
    if (chunk.length === 1) {
      first.resolve(
        first.stillCurrent()
          ? await first.fallbackSingle()
          : retiredRequest("POST", first.singlePath),
      );
      return;
    }
    this.inFlightBatchedEntries += chunk.length;
    try {
      await this.dispatchMultiEntryChunk(chunk, first, rest);
    } finally {
      this.inFlightBatchedEntries -= chunk.length;
      this.scheduleFlushIfReady();
    }
  }

  private async dispatchMultiEntryChunk(
    chunk: readonly QueuedDocumentPull[],
    first: QueuedDocumentPull,
    rest: readonly QueuedDocumentPull[],
  ): Promise<void> {
    const scope = new SharedRequestScope(first.stillCurrent);
    for (const entry of rest) scope.join(entry.stillCurrent);
    const batchResult = await this.context.transport.requestResult(
      queryDocumentPullsOperation,
      { body: { items: chunk.map((entry) => entry.item) }, params: {} },
      {
        [resourceRequestActivity]: createBatchResourceActivity(chunk),
        reportErrors: false,
        stillCurrent: scope.current,
      },
    );
    if (!batchResult.ok) {
      if (
        batchResult.kind === "shape" ||
        batchResult.status === 404 ||
        batchResult.status === 405
      ) {
        await runBoundedFallbacks(chunk);
        return;
      }
      for (const entry of chunk) {
        entry.resolve(this.entryFailureFromBatch(entry, batchResult));
      }
      return;
    }
    const { deferredEntries, immediateEntries } = partitionBatchResults(
      chunk,
      batchResult.data.results,
    );
    await Promise.all([
      ...immediateEntries.map(({ entry, item }) =>
        this.settleImmediateEntry(entry, item),
      ),
      runBoundedFallbacks(deferredEntries),
    ]);
  }

  private entryFailureFromBatch(
    entry: QueuedDocumentPull,
    batchResult: Extract<RequestResult<never>, { readonly ok: false }>,
  ): RequestResult<DocumentSyncResponse> {
    if (!entry.stillCurrent() || batchResult.kind === "cancelled") {
      return retiredRequest("POST", entry.singlePath);
    }
    const batchPrefix = `POST ${queryDocumentPullsOperation.path}: `;
    const detail = batchResult.message.startsWith(batchPrefix)
      ? batchResult.message.slice(batchPrefix.length)
      : batchResult.message;
    return this.context.runtime.responseRequest.reportFailure({
      ...(batchResult.code === undefined ? {} : { code: batchResult.code }),
      kind: batchResult.kind,
      message: `POST ${entry.singlePath}: ${detail}`,
      method: "POST",
      options: entry.options,
      path: entry.singlePath,
      status: batchResult.status,
      statusText: batchResult.statusText,
      suppressNetworkNotification: true,
    });
  }

  private async settleImmediateEntry(
    entry: QueuedDocumentPull,
    item: Exclude<DocumentPullBatchResultItem, { readonly deferred: true }>,
  ): Promise<void> {
    if (!entry.stillCurrent()) {
      entry.resolve(retiredRequest("POST", entry.singlePath));
      return;
    }
    if ("sync" in item) {
      if (!entry.options[privateRead]) {
        this.context.runtime.responseRequest.clearFailure?.({
          method: "POST",
          path: entry.singlePath,
        });
      }
      entry.resolve({ data: item.sync, ok: true });
      return;
    }
    const statusText = HTTP_STATUS_TEXT[item.failure.status] ?? "";
    const syntheticResponse = new Response(JSON.stringify(item.failure.body), {
      headers: { "Content-Type": "application/json" },
      status: item.failure.status,
      statusText,
    });
    const desc = await describeErrorResponse(
      syntheticResponse,
      documentSyncOperation,
      entry.options.expectedPaymentRequiredOrganizationId,
    );
    if (!entry.stillCurrent()) {
      entry.resolve(retiredRequest("POST", entry.singlePath));
      return;
    }
    entry.resolve(
      this.context.runtime.responseRequest.reportFailure({
        ...(desc.code === null ? {} : { code: desc.code }),
        hints: desc,
        kind: "http",
        message: `POST ${entry.singlePath}: ${item.failure.status} ${statusText}${desc.detail}`,
        method: "POST",
        options: entry.options,
        path: entry.singlePath,
        paymentRequiredOrganizationId: desc.paymentRequiredOrganizationId,
        status: item.failure.status,
        statusText,
      }),
    );
  }
}
