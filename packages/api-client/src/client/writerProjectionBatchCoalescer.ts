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

interface QueuedRead<T> {
  readonly fallbackSingle: () => Promise<RequestResult<T>>;
  readonly id: string;
  readonly resolve: (result: RequestResult<T>) => void;
  readonly singlePath: string;
  readonly stillCurrent: () => boolean;
}

export class WriterProjectionBatchCoalescer {
  private containerQueue: QueuedRead<ContainerWriterProjectionResponse>[] = [];
  private containerFlushScheduled = false;
  private documentQueue: QueuedRead<DocumentWriterProjectionResponse>[] = [];
  private documentFlushScheduled = false;

  constructor(private readonly context: ApiClientContext) {}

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
          void this.flushContainers();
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
      if (!this.documentFlushScheduled) {
        this.documentFlushScheduled = true;
        queueMicrotask(() => {
          this.documentFlushScheduled = false;
          void this.flushDocuments();
        });
      }
    });
  }

  async queryContainers(
    targets: readonly ContainerBatchTarget[],
    options: {
      readonly includeMetadataDocument?: boolean | undefined;
      readonly reportErrors?: boolean | undefined;
      readonly stillCurrent?: (() => boolean) | undefined;
    } = {},
  ): Promise<ReadonlyMap<string, DecodedContainerWriterProjectionBatchItem>> {
    const out = new Map<string, DecodedContainerWriterProjectionBatchItem>();
    const cache = this.context.containerWriterProjectionRequestsByContainerId;
    for (
      let start = 0;
      start < targets.length;
      start += MAX_WRITER_PROJECTION_BATCH_ITEMS
    ) {
      if (options.stillCurrent?.() === false) break;
      const slice = targets.slice(
        start,
        start + MAX_WRITER_PROJECTION_BATCH_ITEMS,
      );
      const stamps = new Map(
        slice.map((t) => [t.id, cache.invalidationStamp(t.id)]),
      );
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
      if (!result.ok || options.stillCurrent?.() === false) continue;
      for (const item of result.data) {
        out.set(item.containerId, item);
        if (
          "projection" in item &&
          cache.get(item.containerId) === undefined &&
          cache.invalidationStamp(item.containerId) ===
            stamps.get(item.containerId)
        ) {
          cache.set(item.containerId, Promise.resolve(item.projection));
        }
      }
    }
    return out;
  }

  private async flushContainers(): Promise<void> {
    const drained = this.containerQueue.splice(0);
    const active: QueuedRead<ContainerWriterProjectionResponse>[] = [];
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
    for (
      let start = 0;
      start < active.length;
      start += MAX_WRITER_PROJECTION_BATCH_ITEMS
    ) {
      const chunk = active.slice(
        start,
        start + MAX_WRITER_PROJECTION_BATCH_ITEMS,
      );
      await this.dispatchContainerChunk(chunk);
    }
  }

  private reportBatchItemFailure(
    singlePath: string,
    failure: {
      readonly code?: string | undefined;
      readonly error: string;
      readonly status: number;
    },
  ) {
    return this.context.runtime.responseRequest.reportFailure({
      ...(failure.code === undefined ? {} : { code: failure.code }),
      kind: "http",
      message: `GET ${singlePath}: ${failure.status} (${failure.error})`,
      method: "GET",
      options: { reportErrors: false },
      path: singlePath,
      status: failure.status,
      statusText: "",
    });
  }

  private async settleQueuedEntry<T>(
    entry: QueuedRead<T>,
    item:
      | { readonly projection: T }
      | {
          readonly failure: {
            readonly code?: string | undefined;
            readonly error: string;
            readonly status: number;
          };
        }
      | undefined,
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
        : this.reportBatchItemFailure(entry.singlePath, item.failure),
    );
  }

  private async dispatchContainerChunk(
    chunk: readonly QueuedRead<ContainerWriterProjectionResponse>[],
  ): Promise<void> {
    const [first, ...rest] = chunk;
    if (!first) return;
    const scope = new SharedRequestScope(first.stillCurrent);
    for (const item of rest) scope.join(item.stillCurrent);
    const batchResult = await citedContainerProjectionBatchRead(
      this.context.runtime,
      this.context.verifiedManifestCitations,
      { targets: chunk.map((entry) => ({ id: entry.id })) },
      { reportErrors: false, stillCurrent: scope.current },
    );
    if (!batchResult.ok) {
      for (const entry of chunk) {
        entry.resolve(
          entry.stillCurrent()
            ? batchResult
            : retiredRequest("GET", entry.singlePath),
        );
      }
      return;
    }
    const byId = new Map(
      batchResult.data.map((item) => [item.containerId, item]),
    );
    for (const entry of chunk) {
      await this.settleQueuedEntry(entry, byId.get(entry.id));
    }
  }

  private async flushDocuments(): Promise<void> {
    const drained = this.documentQueue.splice(0);
    const active: QueuedRead<DocumentWriterProjectionResponse>[] = [];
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
    for (
      let start = 0;
      start < active.length;
      start += MAX_WRITER_PROJECTION_BATCH_ITEMS
    ) {
      const chunk = active.slice(
        start,
        start + MAX_WRITER_PROJECTION_BATCH_ITEMS,
      );
      await this.dispatchDocumentChunk(chunk);
    }
  }

  private async dispatchDocumentChunk(
    chunk: readonly QueuedRead<DocumentWriterProjectionResponse>[],
  ): Promise<void> {
    const [first, ...rest] = chunk;
    if (!first) return;
    const scope = new SharedRequestScope(first.stillCurrent);
    for (const item of rest) scope.join(item.stillCurrent);
    const batchResult = await citedDocumentProjectionBatchRead(
      this.context.runtime,
      this.context.verifiedManifestCitations,
      chunk.map((entry) => entry.id),
      { reportErrors: false, stillCurrent: scope.current },
    );
    if (!batchResult.ok) {
      for (const entry of chunk) {
        entry.resolve(
          entry.stillCurrent()
            ? batchResult
            : retiredRequest("GET", entry.singlePath),
        );
      }
      return;
    }
    const byId = new Map(
      batchResult.data.map((item) => [item.documentId, item]),
    );
    for (const entry of chunk) {
      await this.settleQueuedEntry(entry, byId.get(entry.id));
    }
  }
}
