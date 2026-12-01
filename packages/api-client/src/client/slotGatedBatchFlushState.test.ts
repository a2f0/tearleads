import { expect, test } from "bun:test";
import { ApiClientContext } from "./apiClientContext";
import { DocumentPullBatchCoalescer } from "./documentPullBatchCoalescer";
import {
  runBoundedConcurrency,
  SlotGatedBatchFlusher,
} from "./slotGatedBatchFlusher";
import { transitionSlotGatedBatchFlush } from "./slotGatedBatchFlushState";

test("transitionSlotGatedBatchFlush covers timer arming, cancellation, and firing", () => {
  const step1 = transitionSlotGatedBatchFlush(
    { status: "idle" },
    { allSlotsAccountedFor: false, queueLength: 2, type: "reconcile" },
  );
  expect(step1).toEqual({
    effect: { kind: "arm-timer" },
    nextState: { status: "idle" },
  });

  const step2 = transitionSlotGatedBatchFlush(step1.nextState, {
    timer: "t1",
    type: "timer-armed",
  });
  expect(step2).toEqual({
    effect: { kind: "none" },
    nextState: { status: "waiting", timer: "t1" },
  });

  const step3 = transitionSlotGatedBatchFlush(step2.nextState, {
    allSlotsAccountedFor: true,
    queueLength: 3,
    type: "reconcile",
  });
  expect(step3).toEqual({
    effect: { kind: "cancel-timer-and-queue-microtask", timer: "t1" },
    nextState: { status: "queued" },
  });

  const step4 = transitionSlotGatedBatchFlush(step3.nextState, {
    type: "microtask-fired",
  });
  expect(step4).toEqual({
    effect: { kind: "none" },
    nextState: { status: "idle" },
  });

  const step5 = transitionSlotGatedBatchFlush(
    { status: "waiting", timer: "t2" },
    { allSlotsAccountedFor: false, queueLength: 0, type: "reconcile" },
  );
  expect(step5).toEqual({
    effect: { kind: "cancel-timer", timer: "t2" },
    nextState: { status: "idle" },
  });
});

test("runBoundedConcurrency stops starting new items once an item throws", async () => {
  const started: number[] = [];
  await expect(
    runBoundedConcurrency([1, 2, 3, 4, 5], 2, async (item) => {
      started.push(item);
      await Promise.resolve();
      if (item === 2) {
        throw new Error("boom");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }),
  ).rejects.toThrow("boom");
  // Workers 1 and 2 start items 1 and 2; item 2 throws before items 4 and 5 can start.
  expect(started).not.toContain(4);
  expect(started).not.toContain(5);
});

test("DocumentPullBatchCoalescer skips sibling parking without held slots and returns sibling count to zero after pooled drains", async () => {
  const siblingFlusher = new SlotGatedBatchFlusher({
    getQueueLength: () => 0,
    maxBatchItems: 32,
    maxWaitMs: 5,
    onFlush: () => undefined,
  });
  const context = new ApiClientContext("http://localhost:9999");
  const coalescer = new DocumentPullBatchCoalescer(context, () =>
    siblingFlusher.hasHeldSlots()
      ? siblingFlusher.noteSingularStart()
      : () => undefined,
  );

  // Non-pooled pull (no held slots) never inflates siblingFlusher.inFlightSingularCount.
  const nonPooledPromise = coalescer.enqueue({
    documentId: "doc-non-pooled",
    fallbackSingle: async () => ({
      data: { documentId: "doc-non-pooled", updates: [] } as never,
      ok: true,
      status: 200,
    }),
    item: { documentId: "doc-non-pooled", knownState: {} } as never,
    options: {},
  });
  expect(siblingFlusher.inFlightSingularCount).toBe(0);
  await nonPooledPromise;
  expect(siblingFlusher.inFlightSingularCount).toBe(0);

  // Pooled pull (both slots held) parks sibling slot while queued and returns to 0 after retired drain.
  const releasePull = coalescer.holdSlot();
  const releaseSibling = siblingFlusher.holdSlot();
  try {
    const retiredPromise = coalescer.enqueue({
      documentId: "doc-retired",
      fallbackSingle: async () => {
        throw new Error("should not run when retired");
      },
      item: { documentId: "doc-retired", knownState: {} } as never,
      options: { stillCurrent: () => false },
    });
    expect(siblingFlusher.inFlightSingularCount).toBe(1);
    const result = await retiredPromise;
    expect(result.ok).toBe(false);
    expect(siblingFlusher.inFlightSingularCount).toBe(0);
  } finally {
    releaseSibling();
    releasePull();
  }
  expect(siblingFlusher.inFlightSingularCount).toBe(0);
});
