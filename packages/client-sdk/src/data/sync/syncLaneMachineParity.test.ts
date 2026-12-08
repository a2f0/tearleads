import { describe, expect, test } from "bun:test";
import { createDomainScope } from "../shared/domainScope";
import {
  classifySyncRefusalCode,
  compareSyncAttentionCategories,
  SYNC_REFUSAL_CODES,
  type SyncAttentionCategory,
  type SyncRefusalCode,
} from "./syncAttention";
import {
  disposeDomainSyncCoordinator,
  getOrCreateDomainSyncCoordinator,
} from "./syncCoordinator";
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

const EXPECTED_REFUSAL_CATEGORIES: Record<
  SyncRefusalCode,
  SyncAttentionCategory
> = {
  ancestor_repair_inaccessible: "sync-problem",
  attachment_upload_failed: "sync-problem",
  awaiting_parent_listing: "waiting",
  billing_paused: "waiting",
  carried_rekey_limit_reached: "limit-exceeded",
  destination_deleted: "limit-exceeded",
  foreign_container_create: "sync-problem",
  incoming_update_quarantined: "sync-problem",
  key_epoch_limit: "limit-exceeded",
  missing_local_container: "access-lost",
  move_access_denied: "access-lost",
  move_partially_applied: "access-lost",
  parent_not_synced: "waiting",
  path_too_deep: "limit-exceeded",
  peer_ownership_terminal: "sync-problem",
  rekey_attempts_exhausted: "sync-problem",
  remote_not_found_uncoded: "sync-problem",
  remotely_purged: "access-lost",
  request_too_large: "limit-exceeded",
  revalidation_refused: "sync-problem",
  server_rejected: "sync-problem",
  slot_taken: "waiting",
  two_factor_required: "waiting",
  write_access_denied: "access-lost",
};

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

  test("preserves exact request identity including non-finite timestamps", () => {
    const delayed500: SyncLaneRequest = {
      notBeforeAtMs: 500,
      status: "delayed",
    };
    const delayedInf: SyncLaneRequest = {
      notBeforeAtMs: Number.POSITIVE_INFINITY,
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
        { notBeforeAtMs: Number.POSITIVE_INFINITY, type: "request-after" },
        delayed500,
        true,
      ],
      [
        NO_SYNC_LANE_REQUEST,
        { notBeforeAtMs: Number.POSITIVE_INFINITY, type: "request-after" },
        delayedInf,
        false,
      ],
      [
        delayedInf,
        { notBeforeAtMs: Number.POSITIVE_INFINITY, type: "delay-elapse" },
        { status: "queued" },
        false,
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

  test("coordinator ranks fractional and large finite priorities without int32 truncation", async () => {
    const scope = createDomainScope();
    const coordinator = getOrCreateDomainSyncCoordinator(scope);
    const started: string[] = [];
    try {
      coordinator.registerLane("doc-half", {
        phase: "document",
        priority: () => 0.5,
        run: async () => {
          started.push("doc-half");
        },
      });
      coordinator.registerLane("doc-zero", {
        phase: "document",
        priority: () => 0,
        run: async () => {
          started.push("doc-zero");
        },
      });
      coordinator.registerLane("doc-huge", {
        phase: "document",
        priority: () => 1e10,
        run: async () => {
          started.push("doc-huge");
        },
      });
      coordinator.requestAllLanes();
      await coordinator.waitForIdle({ timeoutMs: 2000 });
      expect(started).toEqual(["doc-zero", "doc-half", "doc-huge"]);
    } finally {
      disposeDomainSyncCoordinator(scope);
    }
  });

  test("every refusal code classifies to its exact expected category and priority order", () => {
    for (const code of SYNC_REFUSAL_CODES) {
      expect(classifySyncRefusalCode(code)).toBe(
        EXPECTED_REFUSAL_CATEGORIES[code],
      );
    }
    const ordered: readonly SyncAttentionCategory[] = [
      "sync-problem",
      "access-lost",
      "limit-exceeded",
      "waiting",
      "lifecycle",
    ];
    for (let i = 0; i < ordered.length - 1; i += 1) {
      const left = ordered[i];
      const right = ordered[i + 1];
      if (left && right) {
        expect(compareSyncAttentionCategories(left, right)).toBeLessThan(0);
      }
    }
  });
});
