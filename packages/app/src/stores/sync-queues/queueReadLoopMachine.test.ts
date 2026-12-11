import { expect, test } from "bun:test";
import {
  IDLE_QUEUE_READ_LOOP,
  transitionQueueReadLoop,
} from "./queueReadLoopMachine";

// Exhaustive transition edge cases live in `cargo test -p tearleads-viewmodels`
// (`slices/tests_queues.rs`). This test checks the JS↔Rust adapter contract.
test("queueReadLoopMachine adapter round-trips transitions and preserves reference on no-op", () => {
  const reading = transitionQueueReadLoop(IDLE_QUEUE_READ_LOOP, {
    immediate: true,
    type: "requested",
  });
  expect(reading).toEqual({ reads: 1, rerun: "none", status: "reading" });

  const queued = transitionQueueReadLoop(reading, {
    immediate: false,
    type: "requested",
  });
  expect(queued).toEqual({ reads: 1, rerun: "soon", status: "reading" });
  expect(
    transitionQueueReadLoop(queued, { immediate: false, type: "requested" }),
  ).toBe(queued);

  expect(
    transitionQueueReadLoop(queued, { type: "read-settled", watched: true }),
  ).toEqual({ reads: 1, status: "waiting" });
});
