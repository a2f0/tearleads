import { describe, expect, test } from "bun:test";
import {
  classifySyncRefusalCode,
  compareSyncAttentionCategories,
  SYNC_REFUSAL_CODES,
} from "./syncAttention";
import {
  IDLE_SYNC_LANE_RUN,
  NO_SYNC_LANE_REQUEST,
  type SyncLaneRequest,
  type SyncLaneRequestEvent,
  type SyncLaneRun,
  type SyncLaneRunEvent,
  transitionSyncLaneRequest,
  transitionSyncLaneRun,
} from "./syncLaneMachine";

describe("Rust-backed sync lane machine TS↔Proto sentinel token parity", () => {
  test("preserves exact object token identity across matching and stale tokens", () => {
    const tokenA = { id: "A" };
    const tokenB = { id: "B" };

    const states: SyncLaneRun[] = [
      IDLE_SYNC_LANE_RUN,
      { status: "running", token: tokenA },
      { status: "abandoned", token: tokenA },
      { status: "backingOff", token: tokenA },
    ];
    const events: SyncLaneRunEvent[] = [
      { token: tokenA, type: "start" },
      { token: tokenB, type: "start" },
      { token: tokenA, type: "settle" },
      { token: tokenB, type: "settle" },
      { token: tokenA, type: "time-out" },
      { token: tokenB, type: "time-out" },
      { token: tokenA, type: "back-off" },
      { token: tokenB, type: "back-off" },
      { token: tokenA, type: "backoff-expire" },
      { token: tokenB, type: "backoff-expire" },
    ];

    for (const state of states) {
      for (const event of events) {
        const next = transitionSyncLaneRun(state, event);
        if (state.status === "idle" && event.type === "start") {
          expect(next.status).toBe("running");
          if (next.status === "running") expect(next.token).toBe(event.token);
        } else if (state.status === "idle" && event.type === "back-off") {
          expect(next.status).toBe("backingOff");
          if (next.status === "backingOff")
            expect(next.token).toBe(event.token);
        } else if (
          (state.status === "running" || state.status === "abandoned") &&
          event.type === "settle" &&
          event.token === state.token
        ) {
          expect(next).toBe(IDLE_SYNC_LANE_RUN);
        } else if (
          state.status === "running" &&
          event.type === "time-out" &&
          event.token === state.token
        ) {
          expect(next.status).toBe("abandoned");
          if (next.status === "abandoned") expect(next.token).toBe(state.token);
        } else if (
          state.status === "backingOff" &&
          event.type === "backoff-expire" &&
          event.token === state.token
        ) {
          expect(next).toBe(IDLE_SYNC_LANE_RUN);
        } else {
          expect(next).toBe(state);
        }
      }
    }
  });

  test("preserves exact request no-op reference identity across all request states", () => {
    const delayed500: SyncLaneRequest = {
      notBeforeAtMs: 500,
      status: "delayed",
    };
    const queued: SyncLaneRequest = { status: "queued" };
    const cases: Array<
      readonly [SyncLaneRequest, SyncLaneRequestEvent, SyncLaneRequest, boolean]
    > = [
      [NO_SYNC_LANE_REQUEST, { type: "clear" }, NO_SYNC_LANE_REQUEST, true],
      [queued, { type: "request" }, queued, true],
      [queued, { notBeforeAtMs: 100, type: "request-after" }, queued, true],
      [
        delayed500,
        { notBeforeAtMs: 700, type: "request-after" },
        delayed500,
        true,
      ],
      [
        delayed500,
        { notBeforeAtMs: 499, type: "delay-elapse" },
        delayed500,
        true,
      ],
      [
        delayed500,
        { notBeforeAtMs: 500, type: "delay-elapse" },
        { status: "queued" },
        false,
      ],
    ];
    for (const [input, event, expected, sameRef] of cases) {
      const next = transitionSyncLaneRequest(input, event);
      expect(next).toEqual(expected);
      if (sameRef) expect(next).toBe(input);
    }
  });

  test("every refusal code classifies cleanly through Rust with consistent category priorities", () => {
    for (const code of SYNC_REFUSAL_CODES) {
      const category = classifySyncRefusalCode(code);
      expect(compareSyncAttentionCategories(category, category)).toBe(0);
    }
  });
});
