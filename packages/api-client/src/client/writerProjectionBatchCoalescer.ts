import { MAX_WRITER_PROJECTION_BATCH_ITEMS } from "@tearleads/validators/request";
import type {
  ContainerWriterProjectionResponse,
  DecodedContainerWriterProjectionBatchItem,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  containerWriterProjection,
  documentWriterProjection,
} from "../routes/writerProjections";
import { retiredRequest } from "../sessionResponse";
import { SharedRequestScope } from "../sharedRequestScope";
import type { RequestResult } from "../types";
import {
  type ContainerBatchTarget,
  citedContainerProjectionBatchRead,
  citedDocumentProjectionBatchRead,
} from "../writerProjectionBatchRequests";
import type { ApiClientContext } from "./apiClientContext";
import {
  type DocumentPullBatchFlushEvent,
  type DocumentPullBatchFlushState,
  transitionDocumentPullBatchFlush,
} from "./documentPullBatchFlushState";

const DOCUMENT_PROJECTION_BATCH_MAX_WAIT_MS = 5;

interface QueuedRead<T> {
  readonly fallbackSingle: () => Promise<RequestResult<T>>;
  readonly id: string;
  readonly resolve: (result: RequestResult<T>) => void;
  readonly singlePath: string;
  readonly stillCurrent: () => boolean;
}

export type ContainerWriterProjectionBatchEntry =
  DecodedContainerWriterProjectionBatchItem & {
    readonly isContainerCurrent?: (() => boolean) | undefined;
    readonly isMetadataCurrent?: (() => boolean) | undefined;
  };

type BatchItem<T> =
  | { readonly projection: T }
  | {
      readonly failure: {
        readonly code?: string | undefined;
        readonly error: string;
        readonly status: number;
      };
    };

export class WriterProjectionBatchCoalescer {
  private containerQueue: QueuedRead<ContainerWriterProjectionResponse>[] = [];
  private containerFlushScheduled = false;
  private documentQueue: QueuedRead<DocumentWriterProjectionResponse>[] = [];
  private documentFlushState: DocumentPullBatchFlushState<
    ReturnType<typeof setTimeout>
  > = { status: "idle" };
  private readonly heldDocumentSlots = new Set<object>();
  private inFlightDocumentBatchedEntries = 0;

  constructor(private readonly context: ApiClientContext) {}

  holdDocumentSlot = (): (() => void) => {
    const token = {};
    this.heldDocumentSlots.add(token);
    return () => {
      if (this.heldDocumentSlots.delete(token)) {
        this.scheduleDocumentFlushIfReady();
      }
    };
  };

  /**
   * Coalesce status-bearing `getContainerWriterProjectionResult` reads (which
   * never carry `listing`; unstored listing-hinted reads go through
   * `queryContainers` or plain `getContainerWriterProjection`).
   */
  readContainer(
    containerId: string,
    stillCurrent: () => boolean,
    fallbackSingle: () => Promise<
      RequestResult<ContainerWriterProjectionResponse>
    >,
  ): Promise<RequestResult<ContainerWriterProjectionResponse>> {
    return new Promise((resolve) => {
      this.containerQueue.push({
        fallbackSingle,
        id: containerId,
        resolve,
        singlePath: containerWriterProjection.path(containerId),
        stillCurrent,
      });
      if (!this.containerFlushScheduled) {
        this.containerFlushScheduled = true;
        queueMicrotask(() => {
          this.containerFlushScheduled = false;
          void this.flushQueue(
            this.containerQueue.splice(0),
            (ids, stillCurrentScope) =>
              citedContainerProjectionBatchRead(
                this.context.runtime,
                this.context.verifiedManifestCitations,
                { targets: ids.map((id) => ({ id })) },
                { reportErrors: false, stillCurrent: stillCurrentScope },
              ),
            (item) => item.containerId,
          );
        });
      }
    });
  }

  readDocument(
    documentId: string,
    stillCurrent: () => boolean,
    fallbackSingle: () => Promise<
      RequestResult<DocumentWriterProjectionResponse>
    >,
  ): Promise<RequestResult<DocumentWriterProjectionResponse>> {
    return new Promise((resolve) => {
      this.documentQueue.push({
        fallbackSingle,
        id: documentId,
        resolve,
        singlePath: documentWriterProjection.path(documentId),
        stillCurrent,
      });
      this.scheduleDocumentFlushIfReady();
    });
  }

  private scheduleDocumentFlushIfReady(): void {
    const allSlotsAccountedFor =
      this.documentQueue.length >= MAX_WRITER_PROJECTION_BATCH_ITEMS ||
      this.documentQueue.length + this.inFlightDocumentBatchedEntries >=
        this.heldDocumentSlots.size;
    this.applyDocumentFlushEvent({
      allSlotsAccountedFor,
      queueLength: this.documentQueue.length,
      type: "reconcile",
    });
  }

  private applyDocumentFlushEvent(
    event: DocumentPullBatchFlushEvent<ReturnType<typeof setTimeout>>,
  ): void {
    const { effect, nextState } = transitionDocumentPullBatchFlush(
      this.documentFlushState,
      event,
    );
    this.documentFlushState = nextState;
    switch (effect.kind) {
      case "none":
        return;
      case "cancel-timer":
        clearTimeout(effect.timer);
        return;
      case "cancel-timer-and-queue-microtask":
        clearTimeout(effect.timer);
        this.enqueueDocumentFlushMicrotask();
        return;
      case "queue-microtask":
        this.enqueueDocumentFlushMicrotask();
        return;
      case "arm-timer": {
        const timer = setTimeout(() => {
          this.applyDocumentFlushEvent({ type: "timer-fired" });
          this.drainAndFlushDocuments();
        }, DOCUMENT_PROJECTION_BATCH_MAX_WAIT_MS);
        this.applyDocumentFlushEvent({ timer, type: "timer-armed" });
      }
    }
  }

  private enqueueDocumentFlushMicrotask(): void {
    queueMicrotask(() => {
      this.applyDocumentFlushEvent({ type: "microtask-fired" });
      this.drainAndFlushDocuments();
    });
  }

  private drainAndFlushDocuments(): void {
    if (this.documentQueue.length === 0) return;
    const drained = this.documentQueue.splice(0);
    void this.flushQueue(
      drained,
      (ids, stillCurrentScope) =>
        citedDocumentProjectionBatchRead(
          this.context.runtime,
          this.context.verifiedManifestCitations,
          ids,
          { reportErrors: false, stillCurrent: stillCurrentScope },
        ),
      (item) => item.documentId,
      true,
    );
  }

  async queryContainers(
    targets: readonly ContainerBatchTarget[],
    options: {
      readonly includeMetadataDocument?: boolean | undefined;
      readonly reportErrors?: boolean | undefined;
      readonly stillCurrent?: (() => boolean) | undefined;
    } = {},
    fallbackSingle?: (
      target: ContainerBatchTarget,
    ) => Promise<ContainerWriterProjectionResponse | null>,
  ): Promise<ReadonlyMap<string, ContainerWriterProjectionBatchEntry>> {
    const out = new Map<string, ContainerWriterProjectionBatchEntry>();
    const cache = this.context.containerWriterProjectionRequestsByContainerId;
    const docCache = this.context.documentWriterProjectionRequestsByDocumentId;
    const session = this.context.runtime.responseRequest.sessionSignal?.();
    const isRetired = () =>
      session?.aborted === true || options.stillCurrent?.() === false;
    const slices: Array<readonly ContainerBatchTarget[]> = [];
    for (
      let start = 0;
      start < targets.length;
      start += MAX_WRITER_PROJECTION_BATCH_ITEMS
    ) {
      slices.push(
        targets.slice(start, start + MAX_WRITER_PROJECTION_BATCH_ITEMS),
      );
    }
    await Promise.all(
      slices.map(async (slice) => {
        if (isRetired()) return;
        const stamps = new Map(
          slice.map((t) => [t.id, cache.invalidationStamp(t.id)]),
        );
        const docTickBefore = docCache.currentInvalidationTick;
        const result = await citedContainerProjectionBatchRead(
          this.context.runtime,
          this.context.verifiedManifestCitations,
          {
            includeMetadataDocument: options.includeMetadataDocument,
            targets: slice,
          },
          {
            reportErrors: options.reportErrors ?? false,
            stillCurrent: options.stillCurrent,
          },
        );
        if (isRetired()) return;
        if (!result.ok) {
          await this.fallbackContainerSlice(
            slice,
            result,
            fallbackSingle,
            isRetired,
            out,
          );
          return;
        }
        this.publishContainerSlice(result.data, stamps, docTickBefore, out);
      }),
    );
    return out;
  }

  private publishContainerSlice(
    items: readonly DecodedContainerWriterProjectionBatchItem[],
    stamps: ReadonlyMap<string, number>,
    docTickBefore: number,
    out: Map<string, ContainerWriterProjectionBatchEntry>,
  ): void {
    const cache = this.context.containerWriterProjectionRequestsByContainerId;
    const docCache = this.context.documentWriterProjectionRequestsByDocumentId;
    for (const item of items) {
      if (!("projection" in item)) {
        out.set(item.containerId, item);
        continue;
      }
      const isContainerCurrent = () =>
        cache.invalidationStamp(item.containerId) ===
        stamps.get(item.containerId);
      const metaId = item.metadataDocument?.documentId;
      const isMetadataCurrent =
        metaId === undefined
          ? undefined
          : () => docCache.invalidationStamp(metaId) <= docTickBefore;
      const entry: ContainerWriterProjectionBatchEntry = { ...item };
      Object.defineProperties(entry, {
        isContainerCurrent: { value: isContainerCurrent },
        ...(isMetadataCurrent
          ? { isMetadataCurrent: { value: isMetadataCurrent } }
          : {}),
      });
      out.set(item.containerId, entry);
      if (cache.get(item.containerId) === undefined && isContainerCurrent()) {
        cache.set(item.containerId, Promise.resolve(item.projection));
      }
    }
  }

  private async fallbackContainerSlice(
    slice: readonly ContainerBatchTarget[],
    result: {
      readonly kind: string;
      readonly status?: number | null | undefined;
    },
    fallbackSingle:
      | ((
          target: ContainerBatchTarget,
        ) => Promise<ContainerWriterProjectionResponse | null>)
      | undefined,
    isRetired: () => boolean,
    out: Map<string, DecodedContainerWriterProjectionBatchItem>,
  ): Promise<void> {
    if (
      !fallbackSingle ||
      (result.kind !== "shape" &&
        result.status !== 404 &&
        result.status !== 405)
    ) {
      return;
    }
    await Promise.all(
      slice.map(async (target) => {
        if (isRetired()) return;
        const projection = await fallbackSingle(target);
        if (projection && !isRetired()) {
          out.set(target.id, { containerId: target.id, projection });
        }
      }),
    );
  }

  private async flushQueue<T, Item extends BatchItem<T>>(
    drained: readonly QueuedRead<T>[],
    runBatch: (
      ids: readonly string[],
      stillCurrent: () => boolean,
    ) => Promise<RequestResult<readonly Item[]>>,
    getId: (item: Item) => string,
    trackDocumentBatch = false,
  ): Promise<void> {
    const active: QueuedRead<T>[] = [];
    for (const entry of drained) {
      if (!entry.stillCurrent()) {
        entry.resolve(retiredRequest("GET", entry.singlePath));
      } else {
        active.push(entry);
      }
    }
    if (active.length === 0) return;
    if (active.length === 1) {
      const [only] = active;
      if (only) only.resolve(await only.fallbackSingle());
      return;
    }
    const chunks: QueuedRead<T>[][] = [];
    for (
      let start = 0;
      start < active.length;
      start += MAX_WRITER_PROJECTION_BATCH_ITEMS
    ) {
      chunks.push(
        active.slice(start, start + MAX_WRITER_PROJECTION_BATCH_ITEMS),
      );
    }
    await Promise.all(
      chunks.map(async (chunk) => {
        if (trackDocumentBatch) {
          this.inFlightDocumentBatchedEntries += chunk.length;
        }
        try {
          await this.dispatchChunk(chunk, runBatch, getId);
        } finally {
          if (trackDocumentBatch) {
            this.inFlightDocumentBatchedEntries -= chunk.length;
            this.scheduleDocumentFlushIfReady();
          }
        }
      }),
    );
  }

  private async dispatchChunk<T, Item extends BatchItem<T>>(
    chunk: readonly QueuedRead<T>[],
    runBatch: (
      ids: readonly string[],
      stillCurrent: () => boolean,
    ) => Promise<RequestResult<readonly Item[]>>,
    getId: (item: Item) => string,
  ): Promise<void> {
    const [first, ...rest] = chunk;
    if (!first) return;
    const scope = new SharedRequestScope(first.stillCurrent);
    for (const item of rest) scope.join(item.stillCurrent);
    const batchResult = await runBatch(
      chunk.map((entry) => entry.id),
      scope.current,
    );
    if (!batchResult.ok) {
      // Rolling deploys (404/405 on the batch endpoint) and single-item shape
      // faults fall back per entry so valid siblings isolate cleanly.
      if (
        batchResult.kind === "shape" ||
        batchResult.status === 404 ||
        batchResult.status === 405
      ) {
        await Promise.all(
          chunk.map(async (entry) =>
            entry.resolve(
              entry.stillCurrent()
                ? await entry.fallbackSingle()
                : retiredRequest("GET", entry.singlePath),
            ),
          ),
        );
        return;
      }
      for (const entry of chunk) {
        entry.resolve(this.entryFailureFromBatch(entry, batchResult));
      }
      return;
    }
    const byId = new Map(batchResult.data.map((item) => [getId(item), item]));
    await Promise.all(
      chunk.map((entry) => this.settleQueuedEntry(entry, byId.get(entry.id))),
    );
  }

  private entryFailureFromBatch<T>(
    entry: QueuedRead<T>,
    batchResult: Extract<RequestResult<never>, { readonly ok: false }>,
  ): RequestResult<T> {
    if (!entry.stillCurrent() || batchResult.kind === "cancelled") {
      return retiredRequest("GET", entry.singlePath);
    }
    return this.context.runtime.responseRequest.reportFailure({
      ...(batchResult.code === undefined ? {} : { code: batchResult.code }),
      kind: batchResult.kind,
      message: `GET ${entry.singlePath}: ${batchResult.message}`,
      method: "GET",
      options: { reportErrors: false },
      path: entry.singlePath,
      status: batchResult.status,
      statusText: batchResult.statusText,
      suppressNetworkNotification: true,
    });
  }

  private async settleQueuedEntry<T>(
    entry: QueuedRead<T>,
    item: BatchItem<T> | undefined,
  ): Promise<void> {
    if (!entry.stillCurrent()) {
      entry.resolve(retiredRequest("GET", entry.singlePath));
      return;
    }
    if (!item) {
      entry.resolve(await entry.fallbackSingle());
      return;
    }
    entry.resolve(
      "projection" in item
        ? { data: item.projection, ok: true }
        : this.context.runtime.responseRequest.reportFailure({
            ...(item.failure.code === undefined
              ? {}
              : { code: item.failure.code }),
            kind: "http",
            message: `GET ${entry.singlePath}: ${item.failure.status} (${item.failure.error})`,
            method: "GET",
            options: { reportErrors: false },
            path: entry.singlePath,
            status: item.failure.status,
            statusText: "",
          }),
    );
  }
}
