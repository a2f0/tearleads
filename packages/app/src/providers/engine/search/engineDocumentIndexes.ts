import type {
  DocumentIndexes,
  DocumentIndexesSnapshot,
  DocumentIndexSnapshot,
  EngineClient,
} from "@tearleads/client-sdk";
import { unknownErrorMessage } from "../../../utils/unknownErrorMessage";
import { subscribeEngineDocumentListChanges } from "../useEngineSlice";

const BACKFILL_BATCH_LIMIT = 32;
const MAX_BACKFILL_BATCHES = 512;
const BACKFILL_CONTINUATION_DELAY_MS = 20;
const CHANGE_REFRESH_COALESCE_MS = 200;

const INITIAL_INDEX_SNAPSHOT: DocumentIndexSnapshot = {
  revision: 0,
  state: { status: "idle" },
};

type BackfillPassState =
  | { readonly status: "idle" }
  | {
      readonly cursor: string | undefined;
      readonly processedTotal: number;
      readonly rerunRequested: boolean;
      readonly status: "running";
      readonly token: symbol;
    }
  | {
      readonly cursor: string | undefined;
      readonly processedTotal: number;
      readonly status: "yielded";
      readonly timer: ReturnType<typeof setTimeout>;
    };

class EngineDocumentIndexes implements DocumentIndexes {
  private readonly listeners = new Set<() => void>();
  private retainCount = 0;
  private passState: BackfillPassState = { status: "idle" };
  private changeRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeChanges: (() => void) | null = null;
  private snapshot: DocumentIndexesSnapshot = {
    calendar: INITIAL_INDEX_SNAPSHOT,
    search: INITIAL_INDEX_SNAPSHOT,
  };

  constructor(
    private readonly client: EngineClient,
    private logError: (message: string, error: unknown) => void,
    private maxBatches: number = MAX_BACKFILL_BATCHES,
  ) {}

  setLogError(logError: (message: string, error: unknown) => void): void {
    this.logError = logError;
  }

  setMaxBatches(maxBatches: number): void {
    this.maxBatches = maxBatches;
  }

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
      this.unsubscribeChanges = subscribeEngineDocumentListChanges(
        this.client,
        () => {
          if (this.retainCount === 0 || this.changeRefreshTimer !== null) {
            return;
          }
          this.changeRefreshTimer = setTimeout(() => {
            this.changeRefreshTimer = null;
            if (this.retainCount === 0) return;
            this.publishSearch({
              revision: this.snapshot.search.revision + 1,
              state: this.snapshot.search.state,
            });
          }, CHANGE_REFRESH_COALESCE_MS);
        },
      );
      this.scheduleRun(undefined, 0);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.retainCount = Math.max(0, this.retainCount - 1);
      if (this.retainCount === 0) {
        this.transitionToIdle();
      }
    };
  };

  readonly requestRefresh = (): void => {
    if (this.retainCount === 0) return;
    if (this.passState.status === "yielded") {
      clearTimeout(this.passState.timer);
      this.passState = { status: "idle" };
    }
    this.scheduleRun(undefined, 0);
  };

  private transitionToIdle(): void {
    this.unsubscribeChanges?.();
    this.unsubscribeChanges = null;
    if (this.changeRefreshTimer !== null) {
      clearTimeout(this.changeRefreshTimer);
      this.changeRefreshTimer = null;
    }
    if (this.passState.status === "yielded") {
      clearTimeout(this.passState.timer);
    }
    this.passState = { status: "idle" };
    if (this.snapshot.search.state.status === "indexing") {
      this.publish({
        revision: this.snapshot.search.revision,
        state: { status: "idle" },
      });
    }
  }

  private notifyListeners(): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        // Subscriber errors must not starve sibling listeners.
      }
    }
  }

  private publish(next: DocumentIndexSnapshot): void {
    this.snapshot = { calendar: next, search: next };
    this.notifyListeners();
  }

  private publishSearch(next: DocumentIndexSnapshot): void {
    this.snapshot = { ...this.snapshot, search: next };
    this.notifyListeners();
  }

  private scheduleRun(
    cursor: string | undefined,
    processedTotal: number,
  ): void {
    if (this.passState.status === "running") {
      this.passState = { ...this.passState, rerunRequested: true };
      return;
    }
    if (this.passState.status === "yielded") {
      clearTimeout(this.passState.timer);
    }
    const token = Symbol("engine-index-backfill");
    this.passState = {
      cursor,
      processedTotal,
      rerunRequested: false,
      status: "running",
      token,
    };
    void this.runBackfillPass(token, cursor, processedTotal);
  }

  private publishReady(indexedCount: number, totalCount: number): void {
    this.publish({
      revision: this.snapshot.search.revision + 1,
      state: { indexedCount, status: "ready", totalCount },
    });
  }

  private isPassCancelled(token: symbol): boolean {
    return (
      this.retainCount === 0 ||
      this.passState.status !== "running" ||
      this.passState.token !== token
    );
  }

  private async runOneBackfillBatch(
    token: symbol,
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
    if (result.done || nextCursor === undefined || nextCursor === cursor) {
      this.publishReady(nextProcessed, totalCount);
      return { done: true };
    }
    this.publish({
      revision: this.snapshot.search.revision,
      state: { indexedCount: nextProcessed, status: "indexing", totalCount },
    });
    return { done: false, nextCursor, processedTotal: nextProcessed };
  }

  private async runBackfillBatches(
    token: symbol,
    initialCursor: string | undefined,
    initialProcessedTotal: number,
  ): Promise<
    | { readonly yielded: false }
    | {
        readonly cursor: string | undefined;
        readonly processedTotal: number;
        readonly yielded: true;
      }
  > {
    let processedTotal = initialProcessedTotal;
    let cursor = initialCursor;
    for (let batch = 0; batch < this.maxBatches; batch += 1) {
      const step = await this.runOneBackfillBatch(
        token,
        cursor,
        processedTotal,
      );
      if (step.done) return { yielded: false };
      processedTotal = step.processedTotal;
      cursor = step.nextCursor;
    }
    return { cursor, processedTotal, yielded: true };
  }

  private async runBackfillPass(
    token: symbol,
    initialCursor: string | undefined,
    initialProcessedTotal: number,
  ): Promise<void> {
    let outcome: Awaited<
      ReturnType<EngineDocumentIndexes["runBackfillBatches"]>
    > = { yielded: false };
    try {
      outcome = await this.runBackfillBatches(
        token,
        initialCursor,
        initialProcessedTotal,
      );
    } catch (error: unknown) {
      if (this.isPassCancelled(token)) return;
      this.logError("Search: engine index backfill failed.", error);
      this.publish({
        revision: this.snapshot.search.revision,
        state: { message: unknownErrorMessage(error), status: "error" },
      });
    } finally {
      if (
        this.passState.status === "running" &&
        this.passState.token === token
      ) {
        const shouldRerun =
          this.passState.rerunRequested && this.retainCount > 0;
        if (shouldRerun) {
          this.passState = { status: "idle" };
          this.scheduleRun(undefined, 0);
        } else if (outcome.yielded && this.retainCount > 0) {
          const { cursor, processedTotal } = outcome;
          const timer = setTimeout(() => {
            if (this.passState.status === "yielded" && this.retainCount > 0) {
              this.passState = { status: "idle" };
              this.scheduleRun(cursor, processedTotal);
            }
          }, BACKFILL_CONTINUATION_DELAY_MS);
          this.passState = { cursor, processedTotal, status: "yielded", timer };
        } else {
          this.passState = { status: "idle" };
        }
      }
    }
  }
}

const indexesByClient = new WeakMap<EngineClient, EngineDocumentIndexes>();

export function getOrCreateEngineDocumentIndexes(
  client: EngineClient,
  logError: (message: string, error: unknown) => void,
  maxBatches: number = MAX_BACKFILL_BATCHES,
): DocumentIndexes {
  let existing = indexesByClient.get(client);
  if (!existing) {
    existing = new EngineDocumentIndexes(client, logError, maxBatches);
    indexesByClient.set(client, existing);
  } else {
    existing.setLogError(logError);
    existing.setMaxBatches(maxBatches);
  }
  return existing;
}
