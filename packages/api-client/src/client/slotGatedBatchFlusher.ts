import {
  type DocumentPullBatchFlushEvent,
  type DocumentPullBatchFlushState,
  transitionDocumentPullBatchFlush,
} from "./documentPullBatchFlushState";

/**
 * Shared slot-gated batch scheduler for `DocumentPullBatchCoalescer` and
 * `WriterProjectionBatchCoalescer`. Standalone callers (`heldSlots.size === 0`)
 * flush immediately on `queueMicrotask`; pooled callers (`holdSlot()`) wait
 * until every held slot is accounted for (queued, in-flight batched, or
 * in-flight singular) or `maxWaitMs` elapses.
 */
export class SlotGatedBatchFlusher {
  private flushState: DocumentPullBatchFlushState<
    ReturnType<typeof setTimeout>
  > = { status: "idle" };
  private readonly heldSlots = new Set<object>();
  private inFlightBatchedEntries = 0;
  private inFlightSingularEntries = 0;

  constructor(
    private readonly options: {
      readonly getQueueLength: () => number;
      readonly maxBatchItems: number;
      readonly maxWaitMs: number;
      readonly onFlush: () => void;
    },
  ) {}

  holdSlot = (): (() => void) => {
    const token = {};
    this.heldSlots.add(token);
    return () => {
      if (this.heldSlots.delete(token)) {
        this.scheduleIfReady();
      }
    };
  };

  noteSingularStart(): () => void {
    this.inFlightSingularEntries += 1;
    let finished = false;
    return () => {
      if (finished) return;
      finished = true;
      this.inFlightSingularEntries -= 1;
      this.scheduleIfReady();
    };
  }

  async runTrackedBatch<T>(
    entryCount: number,
    run: () => Promise<T>,
  ): Promise<T> {
    this.inFlightBatchedEntries += entryCount;
    try {
      return await run();
    } finally {
      this.inFlightBatchedEntries -= entryCount;
      this.scheduleIfReady();
    }
  }

  scheduleIfReady(): void {
    const queueLength = this.options.getQueueLength();
    const allSlotsAccountedFor =
      queueLength >= this.options.maxBatchItems ||
      queueLength +
        this.inFlightBatchedEntries +
        this.inFlightSingularEntries >=
        this.heldSlots.size;
    this.applyFlushEvent({
      allSlotsAccountedFor,
      queueLength,
      type: "reconcile",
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
        this.enqueueMicrotask();
        return;
      case "queue-microtask":
        this.enqueueMicrotask();
        return;
      case "arm-timer": {
        const timer = setTimeout(() => {
          this.applyFlushEvent({ type: "timer-fired" });
          this.options.onFlush();
        }, this.options.maxWaitMs);
        this.applyFlushEvent({ timer, type: "timer-armed" });
      }
    }
  }

  private enqueueMicrotask(): void {
    queueMicrotask(() => {
      this.applyFlushEvent({ type: "microtask-fired" });
      this.options.onFlush();
    });
  }
}
