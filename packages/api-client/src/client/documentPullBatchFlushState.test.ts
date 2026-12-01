import { expect, test } from "bun:test";
import { transitionSlotGatedBatchFlush } from "./documentPullBatchFlushState";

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

  const lateTimer = transitionSlotGatedBatchFlush(step3.nextState, {
    timer: "t2",
    type: "timer-armed",
  });
  expect(lateTimer).toEqual({
    effect: { kind: "cancel-timer", timer: "t2" },
    nextState: { status: "queued" },
  });

  const fired = transitionSlotGatedBatchFlush(
    { status: "waiting", timer: "t1" },
    { type: "timer-fired" },
  );
  expect(fired).toEqual({
    effect: { kind: "none" },
    nextState: { status: "idle" },
  });
});
