import type {
  DocumentIndexes,
  DocumentIndexesSnapshot,
  DocumentIndexSnapshot,
  EngineClient,
} from "@tearleads/client-sdk";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";

const BACKFILL_BATCH_LIMIT = 32;
const MAX_BACKFILL_BATCHES = 512;

const INITIAL_INDEX_SNAPSHOT: DocumentIndexSnapshot = {
  revision: 0,
  state: { status: "idle" },
};

class EngineDocumentIndexes implements DocumentIndexes {
  private readonly listeners = new Set<() => void>();
  private retainCount = 0;
  private running = false;
  private rerunRequested = false;
  private runToken = 0;
  private snapshot: DocumentIndexesSnapshot = {
    calendar: INITIAL_INDEX_SNAPSHOT,
    search: INITIAL_INDEX_SNAPSHOT,
  };

  constructor(
    private readonly client: EngineClient,
    private readonly logError: (message: string, error: unknown) => void,
  ) {}

  readonly getSnapshot = (): DocumentIndexesSnapshot => this.snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly retain = (): (() => void) => {
    this.retainCount += 1;
    if (this.retainCount === 1) {
      this.scheduleRun();
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.retainCount = Math.max(0, this.retainCount - 1);
      if (this.retainCount === 0) {
        this.runToken += 1;
        this.running = false;
        this.rerunRequested = false;
      }
    };
  };

  readonly requestRefresh = (): void => {
    if (this.retainCount === 0) return;
    this.scheduleRun();
  };

  private publish(next: DocumentIndexSnapshot): void {
    this.snapshot = { calendar: next, search: next };
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        // Subscriber errors must not starve sibling listeners.
      }
    }
  }

  private scheduleRun(): void {
    if (this.running) {
      this.rerunRequested = true;
      return;
    }
    void this.runBackfillPass();
  }

  private publishReady(indexedCount: number, totalCount: number): void {
    this.publish({
      revision: this.snapshot.search.revision + 1,
      state: { indexedCount, status: "ready", totalCount },
    });
  }

  private isPassCancelled(token: number): boolean {
    return this.runToken !== token || this.retainCount === 0;
  }

  private async runOneBackfillBatch(
    token: number,
    cursor: string | undefined,
    processedTotal: number,
  ): Promise<
    | { readonly done: true }
    | {
        readonly done: false;
        readonly nextCursor: string | undefined;
        readonly processedTotal: number;
      }
  > {
    if (this.isPassCancelled(token)) return { done: true };
    const response = await this.client.dispatch({
      ...(cursor ? { afterDocumentLocalId: cursor } : {}),
      batchLimit: BACKFILL_BATCH_LIMIT,
      method: "runIndexBackfillBatch",
    });
    if (this.isPassCancelled(token)) return { done: true };
    if (response.kind !== "indexBackfillBatch") {
      this.publishReady(0, 0);
      return { done: true };
    }
    const { result } = response;
    const nextProcessed =
      processedTotal + result.processedDocuments + result.processedContainers;
    const totalCount =
      nextProcessed + result.remainingDocuments + result.remainingContainers;
    const nextCursor = result.nextDocumentCursor ?? undefined;
    if (result.done || (nextCursor !== undefined && nextCursor === cursor)) {
      this.publishReady(nextProcessed, totalCount);
      return { done: true };
    }
    this.publish({
      revision: this.snapshot.search.revision,
      state: { indexedCount: nextProcessed, status: "indexing", totalCount },
    });
    return { done: false, nextCursor, processedTotal: nextProcessed };
  }

  private async runBackfillBatches(token: number): Promise<void> {
    let processedTotal = 0;
    let cursor: string | undefined;
    for (let batch = 0; batch < MAX_BACKFILL_BATCHES; batch += 1) {
      const step = await this.runOneBackfillBatch(
        token,
        cursor,
        processedTotal,
      );
      if (step.done) return;
      processedTotal = step.processedTotal;
      cursor = step.nextCursor;
    }
    if (this.runToken === token) {
      this.publishReady(processedTotal, processedTotal);
    }
  }

  private async runBackfillPass(): Promise<void> {
    this.running = true;
    const token = ++this.runToken;
    try {
      await this.runBackfillBatches(token);
    } catch (error: unknown) {
      if (this.runToken !== token || this.retainCount === 0) return;
      this.logError("Search: engine index backfill failed.", error);
      this.publish({
        revision: this.snapshot.search.revision,
        state: { message: unknownErrorMessage(error), status: "error" },
      });
    } finally {
      if (this.runToken === token) {
        this.running = false;
        if (this.rerunRequested && this.retainCount > 0) {
          this.rerunRequested = false;
          this.scheduleRun();
        }
      }
    }
  }
}

const indexesByClient = new WeakMap<EngineClient, EngineDocumentIndexes>();

export function getOrCreateEngineDocumentIndexes(
  client: EngineClient,
  logError: (message: string, error: unknown) => void,
): DocumentIndexes {
  let existing = indexesByClient.get(client);
  if (!existing) {
    existing = new EngineDocumentIndexes(client, logError);
    indexesByClient.set(client, existing);
  }
  return existing;
}
