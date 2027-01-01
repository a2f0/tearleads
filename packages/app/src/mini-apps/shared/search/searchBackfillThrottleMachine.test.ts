import { describe, expect, test } from "bun:test";
import {
  INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
  transitionSearchBackfillProgressThrottle,
} from "./searchBackfillThrottleMachine";

/** `indexedCount` of `totalCount` indexed at `nowMs`, refreshing every 500 ms. */
function progress(indexedCount: number, nowMs: number, totalCount = 100) {
  return {
    intervalMs: 500,
    nowMs,
    progress: { indexedCount, totalCount },
    type: "progress",
  } as const;
}

function idle(
  lastRefreshAtMs: number | null,
  lastRefreshedIndexedCount: number,
) {
  return {
    lastRefreshAtMs,
    lastRefreshedIndexedCount,
    status: "idle",
  } as const;
}

function throttledAt(
  lastRefreshAtMs: number,
  lastRefreshedIndexedCount: number,
  latestIndexedCount: number,
) {
  return {
    lastRefreshAtMs,
    lastRefreshedIndexedCount,
    latestIndexedCount,
    status: "throttled",
  } as const;
}

describe("searchBackfillThrottleMachine", () => {
  test("seeds on initial counts, flushes on first batch, throttles inside interval, and flushes on timer", () => {
    const seeded = transitionSearchBackfillProgressThrottle(
      INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
      progress(0, 1000),
    );
    expect(seeded).toEqual({
      effect: { type: "none" },
      state: idle(null, 0),
    });

    const firstBatch = transitionSearchBackfillProgressThrottle(
      seeded.state,
      progress(16, 1050),
    );
    expect(firstBatch).toEqual({
      effect: { type: "flush" },
      state: idle(1050, 16),
    });

    const secondBatch = transitionSearchBackfillProgressThrottle(
      firstBatch.state,
      progress(32, 1150),
    );
    expect(secondBatch).toEqual({
      effect: { delayMs: 400, type: "schedule" },
      state: throttledAt(1050, 16, 32),
    });

    const thirdBatch = transitionSearchBackfillProgressThrottle(
      secondBatch.state,
      progress(48, 1250),
    );
    expect(thirdBatch).toEqual({
      effect: { type: "none" },
      state: throttledAt(1050, 16, 48),
    });

    const timerFired = transitionSearchBackfillProgressThrottle(
      thirdBatch.state,
      { nowMs: 1550, type: "timer-fired" },
    );
    expect(timerFired).toEqual({
      effect: { type: "flush" },
      state: idle(1550, 48),
    });
  });

  test("cancels pending timers on completion or reset and ignores stray timer firings", () => {
    const throttled = transitionSearchBackfillProgressThrottle(
      idle(1000, 16),
      progress(32, 1100),
    );
    expect(throttled.effect).toEqual({ delayMs: 400, type: "schedule" });

    const completed = transitionSearchBackfillProgressThrottle(
      throttled.state,
      progress(100, 1200),
    );
    expect(completed.effect).toEqual({ type: "cancel-timer" });
    expect(completed.state.status).toBe("idle");

    const resetFromThrottled = transitionSearchBackfillProgressThrottle(
      throttled.state,
      { type: "reset" },
    );
    expect(resetFromThrottled).toEqual({
      effect: { type: "cancel-timer" },
      state: INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
    });

    const strayTimer = transitionSearchBackfillProgressThrottle(
      resetFromThrottled.state,
      { nowMs: 2000, type: "timer-fired" },
    );
    expect(strayTimer).toEqual({
      effect: { type: "none" },
      state: INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
    });
  });

  test("flushes immediately when a throttled progress event arrives past the interval and handles already-complete initial counts", () => {
    const alreadyComplete = transitionSearchBackfillProgressThrottle(
      INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
      progress(25, 1000, 25),
    );
    expect(alreadyComplete).toEqual({
      effect: { type: "none" },
      state: idle(null, 25),
    });

    const lateProgress = transitionSearchBackfillProgressThrottle(
      throttledAt(1000, 16, 32),
      progress(48, 1600),
    );
    expect(lateProgress).toEqual({
      effect: { type: "flush" },
      state: idle(1600, 48),
    });
  });
});
