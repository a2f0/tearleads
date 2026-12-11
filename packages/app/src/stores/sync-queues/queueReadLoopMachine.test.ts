import { expect, test } from "bun:test";
import {
  IDLE_QUEUE_READ_LOOP,
  transitionQueueReadLoop,
} from "./queueReadLoopMachine";

// Exhaustive transition edge cases live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_queues.rs`). This test exercises every status, rerun mode, and
// event variant end-to-end through the TS ↔ proto ↔ Rust ViewModel adapter.
test("queueReadLoopMachine adapter covers every status, rerun mode, and event variant", () => {
  // idle -> waiting (coalesced) -> reading (delay-elapsed)
  const waiting = transitionQueueReadLoop(IDLE_QUEUE_READ_LOOP, {
    immediate: false,
    type: "requested",
  });
  expect(waiting).toEqual({ reads: 0, status: "waiting" });
  expect(transitionQueueReadLoop(waiting, { type: "delay-elapsed" })).toEqual({
    reads: 1,
    rerun: "none",
    status: "reading",
  });

  // idle -> reading (immediate) -> rerun soon -> rerun now
  const reading = transitionQueueReadLoop(IDLE_QUEUE_READ_LOOP, {
    immediate: true,
    type: "requested",
  });
  expect(reading).toEqual({ reads: 1, rerun: "none", status: "reading" });
  const rerunSoon = transitionQueueReadLoop(reading, {
    immediate: false,
    type: "requested",
  });
  expect(rerunSoon).toEqual({ reads: 1, rerun: "soon", status: "reading" });
  expect(
    transitionQueueReadLoop(rerunSoon, { immediate: false, type: "requested" }),
  ).toBe(rerunSoon);

  const rerunNow = transitionQueueReadLoop(rerunSoon, {
    immediate: true,
    type: "requested",
  });
  expect(rerunNow).toEqual({ reads: 1, rerun: "now", status: "reading" });
  expect(
    transitionQueueReadLoop(rerunNow, { type: "read-settled", watched: true }),
  ).toEqual({ reads: 2, rerun: "none", status: "reading" });

  // read-settled with rerun=soon -> waiting; unwatched returns to idle.
  const backToWaiting = transitionQueueReadLoop(rerunSoon, {
    type: "read-settled",
    watched: true,
  });
  expect(backToWaiting).toEqual({ reads: 1, status: "waiting" });
  expect(transitionQueueReadLoop(backToWaiting, { type: "unwatched" })).toEqual(
    { reads: 1, status: "idle" },
  );

  // read-settled while unwatched -> idle.
  expect(
    transitionQueueReadLoop(rerunNow, { type: "read-settled", watched: false }),
  ).toEqual({ reads: 1, status: "idle" });
});
