/**
 * How far the leader's worker has come:
 * - `loading`: nothing heard yet, and the tab may ask for it once more.
 * - `loading-again`: it has, or an earlier start failed, so it asks no more.
 * - `running`: the script runs.
 */
export type EngineWorkerLoad = "loading" | "loading-again" | "running";

/**
 * Explicit multi-tab leader/follower state machine for the co-located engine
 * Dedicated Worker.
 *
 * Exactly one tab per origin holds the exclusive Web Lock and owns the
 * Dedicated Worker + OPFS sync access handles (`status: "leader"`). Other tabs
 * forward coarse commands over `BroadcastChannel` (`status: "follower"`) while
 * holding a queued Web Lock request so the browser automatically promotes the
 * next tab if the leader closes or crashes. A tab whose own engine differs from
 * the leader's keeps that request too, but sends the leader nothing
 * (`status: "other-engine"`).
 */
export type EngineWorkerLeaderState =
  | { readonly status: "idle" }
  | {
      readonly status: "electing";
      readonly epoch: number;
      readonly retryAttempt: number;
    }
  | {
      readonly status: "leader";
      readonly epoch: number;
      readonly latestRevision: number;
      readonly retryAttempt: number;
      readonly worker: EngineWorkerLoad;
    }
  | {
      readonly status: "follower";
      readonly epoch: number;
      readonly leaderEpoch: number;
      readonly latestRevision: number;
      readonly leaderId: string | null;
    }
  | {
      readonly status: "other-engine";
      readonly epoch: number;
      readonly leaderEpoch: number;
      readonly latestRevision: number;
    }
  | {
      readonly status: "failed";
      readonly epoch: number;
      readonly reason: string;
      readonly retryAttempt: number;
    }
  | { readonly status: "closing"; readonly epoch: number }
  | { readonly status: "closed"; readonly epoch: number };

export type EngineWorkerLeaderEvent =
  | { readonly type: "START" }
  | { readonly type: "RETRY" }
  | { readonly type: "LOCK_ACQUIRED" }
  | {
      readonly type: "LEADER_ANNOUNCED";
      readonly leaderId: string;
      readonly leaderEpoch: number;
      readonly latestRevision: number;
    }
  | { readonly type: "OTHER_ENGINE_ANNOUNCED"; readonly leaderEpoch: number }
  | {
      readonly type: "SNAPSHOT_OBSERVED";
      readonly revision: number;
      readonly forceReplace?: boolean;
    }
  | { readonly type: "DATABASE_DELETED"; readonly leaderEpoch: number }
  | { readonly type: "LEADER_LOST" }
  | { readonly type: "WORKER_LOADED"; readonly epoch: number }
  | { readonly type: "WORKER_LOAD_OVERDUE"; readonly epoch: number }
  | { readonly type: "WORKER_SETTLED"; readonly epoch: number }
  | { readonly type: "WORKER_FAILED"; readonly reason: string }
  | { readonly type: "SCOPE_CONFLICT"; readonly reason: string }
  | { readonly type: "BEGIN_CLOSE" }
  | { readonly type: "CLOSE" };

export type EngineWorkerLeaderEffect =
  | { readonly type: "REQUEST_LEADER_LOCK"; readonly epoch: number }
  | { readonly type: "PING_LEADER" }
  | { readonly type: "START_WORKER"; readonly epoch: number }
  | { readonly type: "WATCH_WORKER_LOAD"; readonly epoch: number }
  | { readonly type: "REQUEST_WORKER_AGAIN" }
  | { readonly type: "STOP_WORKER" }
  | { readonly type: "ANNOUNCE_CLOSING"; readonly epoch: number }
  | { readonly type: "RELEASE_LEADER_LOCK" }
  | {
      readonly type: "SCHEDULE_RETRY";
      readonly epoch: number;
      readonly attempt: number;
    }
  | { readonly type: "CANCEL_RETRY" }
  | { readonly type: "FAIL_FORWARDED_COMMANDS"; readonly reason: string }
  | { readonly type: "FAIL_PENDING_COMMANDS"; readonly reason: string };

export interface EngineWorkerLeaderTransition {
  readonly state: EngineWorkerLeaderState;
  readonly effects: ReadonlyArray<EngineWorkerLeaderEffect>;
}
