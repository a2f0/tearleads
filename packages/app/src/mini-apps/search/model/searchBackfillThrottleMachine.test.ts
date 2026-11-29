import { describe, expect, test } from "bun:test";
import {
  INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
  transitionSearchBackfillProgressThrottle,
} from "./searchBackfillThrottleMachine";

describe("searchBackfillThrottleMachine", () => {
  test("seeds on initial counts, flushes on first batch, throttles inside interval, and flushes on timer", () => {
    const seeded = transitionSearchBackfillProgressThrottle(
      INITIAL_SEARCH_BACKFILL_PROGRESS_THROTTLE_STATE,
      {
        intervalMs: 500,
        nowMs: 1000,
        progress: { indexedCount: 0, totalCount: 100 },
        type: "progress",
      },
    );
    expect(seeded).toEqual({
      effect: { type: "none" },
      state: {
        lastRefreshAtMs: null,
        lastRefreshedIndexedCount: 0,
        status: "idle",
      },
    });

    const firstBatch = transitionSearchBackfillProgressThrottle(seeded.state, {
      intervalMs: 500,
      nowMs: 1050,
      progress: { indexedCount: 16, totalCount: 100 },
      type: "progress",
    });
    expect(firstBatch).toEqual({
      effect: { type: "flush" },
      state: {
        lastRefreshAtMs: 1050,
        lastRefreshedIndexedCount: 16,
        status: "idle",
      },
    });

    const secondBatch = transitionSearchBackfillProgressThrottle(
      firstBatch.state,
      {
        intervalMs: 500,
        nowMs: 1150,
        progress: { indexedCount: 32, totalCount: 100 },
        type: "progress",
      },
    );
    expect(secondBatch).toEqual({
      effect: { delayMs: 400, type: "schedule" },
      state: {
        lastRefreshAtMs: 1050,
        lastRefreshedIndexedCount: 16,
        latestIndexedCount: 32,
        status: "throttled",
      },
    });

    const thirdBatch = transitionSearchBackfillProgressThrottle(
      secondBatch.state,
      {
        intervalMs: 500,
        nowMs: 1250,
        progress: { indexedCount: 48, totalCount: 100 },
        type: "progress",
      },
    );
    expect(thirdBatch).toEqual({
      effect: { type: "none" },
      state: {
        lastRefreshAtMs: 1050,
        lastRefreshedIndexedCount: 16,
        latestIndexedCount: 48,
        status: "throttled",
      },
    });

    const timerFired = transitionSearchBackfillProgressThrottle(
      thirdBatch.state,
      { nowMs: 1550, type: "timer-fired" },
    );
    expect(timerFired).toEqual({
      effect: { type: "flush" },
      state: {
        lastRefreshAtMs: 1550,
        lastRefreshedIndexedCount: 48,
        status: "idle",
      },
    });
  });

  test("cancels pending timers on completion or reset and ignores stray timer firings", () => {
    const throttled = transitionSearchBackfillProgressThrottle(
      {
        lastRefreshAtMs: 1000,
        lastRefreshedIndexedCount: 16,
        status: "idle",
      },
      {
        intervalMs: 500,
        nowMs: 1100,
        progress: { indexedCount: 32, totalCount: 100 },
        type: "progress",
      },
    );
    expect(throttled.effect).toEqual({ delayMs: 400, type: "schedule" });

    const completed = transitionSearchBackfillProgressThrottle(
      throttled.state,
      {
        intervalMs: 500,
        nowMs: 1200,
        progress: { indexedCount: 100, totalCount: 100 },
        type: "progress",
      },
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
      {
        intervalMs: 500,
        nowMs: 1000,
        progress: { indexedCount: 25, totalCount: 25 },
        type: "progress",
      },
    );
    expect(alreadyComplete).toEqual({
      effect: { type: "none" },
      state: {
        lastRefreshAtMs: null,
        lastRefreshedIndexedCount: 25,
        status: "idle",
      },
    });

    const lateProgress = transitionSearchBackfillProgressThrottle(
      {
        lastRefreshAtMs: 1000,
        lastRefreshedIndexedCount: 16,
        latestIndexedCount: 32,
        status: "throttled",
      },
      {
        intervalMs: 500,
        nowMs: 1600,
        progress: { indexedCount: 48, totalCount: 100 },
        type: "progress",
      },
    );
    expect(lateProgress).toEqual({
      effect: { type: "flush" },
      state: {
        lastRefreshAtMs: 1600,
        lastRefreshedIndexedCount: 48,
        status: "idle",
      },
    });
  });
});
