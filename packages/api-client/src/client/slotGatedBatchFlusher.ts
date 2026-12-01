import {
  type SlotGatedBatchFlushEvent,
  type SlotGatedBatchFlushState,
  transitionSlotGatedBatchFlush,
} from "./slotGatedBatchFlushState";

/**
 * Runs `items` with at most `limit` workers in flight. On the first thrown
 * error, workers stop pulling new items while already-in-flight items finish
 * settling before rethrowing that first error.
 */
export async function runBoundedConcurrency<T>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<void>,
): Promise<void> {
  const pending = items.map((item) => ({ item }));
  let failure: { readonly error: unknown } | undefined;
  const worker = async (): Promise<void> => {
    for (
      let entry = pending.shift();
      entry !== undefined && !failure;
      entry = pending.shift()
    ) {
      try {
        await run(entry.item);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, pending.length) }, worker),
  );
  if (failure) throw failure.error;
}

/**
 * Shared slot-gated batch scheduler for `DocumentPullBatchCoalescer` and
 * `WriterProjectionBatchCoalescer`. Standalone callers (`heldSlots.size === 0`)
 * flush immediately on `queueMicrotask`; pooled callers (`holdSlot()`) wait
 * until every held slot is accounted for (queued, in-flight batched, or
 * in-flight singular/parked) or `maxWaitMs` elapses.
 */
export class SlotGatedBatchFlusher {
  private flushState: SlotGatedBatchFlushState<ReturnType<typeof setTimeout>> =
    { status: "idle" };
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

  hasHeldSlots(): boolean {
    return this.heldSlots.size > 0;
  }

  get inFlightSingularCount(): number {
    return this.inFlightSingularEntries;
  }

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

  /**
   * Flushes once `queueLength >= maxBatchItems` or every held slot is accounted
   * for (`queueLength + inFlightBatchedEntries + inFlightSingularEntries >= heldSlots.size`);
   * each pooled caller contributes at most 1 to those three counters at any time.
   */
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
    event: SlotGatedBatchFlushEvent<ReturnType<typeof setTimeout>>,
  ): void {
    const { effect, nextState } = transitionSlotGatedBatchFlush(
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
