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
  | { readonly type: "WORKER_SETTLED"; readonly epoch: number }
  | { readonly type: "WORKER_FAILED"; readonly reason: string }
  | { readonly type: "SCOPE_CONFLICT"; readonly reason: string }
  | { readonly type: "BEGIN_CLOSE" }
  | { readonly type: "CLOSE" };

export type EngineWorkerLeaderEffect =
  | { readonly type: "REQUEST_LEADER_LOCK"; readonly epoch: number }
  | { readonly type: "PING_LEADER" }
  | { readonly type: "START_WORKER"; readonly epoch: number }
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

export const INITIAL_ENGINE_WORKER_LEADER_STATE: EngineWorkerLeaderState = {
  status: "idle",
};

/** A tab that has asked for the leader lock and does not hold it yet. */
export function isAwaitingLeaderLock(
  state: EngineWorkerLeaderState,
): state is Extract<
  EngineWorkerLeaderState,
  { readonly status: "electing" | "follower" | "other-engine" }
> {
  return (
    state.status === "electing" ||
    state.status === "follower" ||
    state.status === "other-engine"
  );
}

function noop(state: EngineWorkerLeaderState): EngineWorkerLeaderTransition {
  return { effects: [], state };
}

function onLockAcquired(
  state: EngineWorkerLeaderState,
): EngineWorkerLeaderTransition {
  if (state.status === "electing") {
    return {
      effects: [{ epoch: state.epoch, type: "START_WORKER" }],
      state: {
        epoch: state.epoch,
        latestRevision: 0,
        retryAttempt: state.retryAttempt,
        status: "leader",
      },
    };
  }
  if (state.status === "follower" || state.status === "other-engine") {
    const epoch = Math.max(state.epoch, state.leaderEpoch) + 1;
    return {
      effects: [
        {
          reason:
            "Promoted to co-located engine leader; previous leader disconnected.",
          type: "FAIL_FORWARDED_COMMANDS",
        },
        { epoch, type: "START_WORKER" },
      ],
      state: {
        epoch,
        latestRevision: state.latestRevision,
        retryAttempt: 0,
        status: "leader",
      },
    };
  }
  return noop(state);
}

function onLeaderAnnounced(
  state: EngineWorkerLeaderState,
  event: Extract<EngineWorkerLeaderEvent, { type: "LEADER_ANNOUNCED" }>,
): EngineWorkerLeaderTransition {
  if (state.status === "electing" || state.status === "other-engine") {
    return {
      effects: [],
      state: {
        epoch: state.epoch,
        latestRevision: event.latestRevision,
        leaderEpoch: event.leaderEpoch,
        leaderId: event.leaderId,
        status: "follower",
      },
    };
  }
  if (state.status === "follower") {
    if (event.leaderEpoch < state.leaderEpoch) {
      return noop(state);
    }
    const leaderChanged =
      state.leaderId !== null && state.leaderId !== event.leaderId;
    return {
      effects: leaderChanged
        ? [
            {
              reason:
                "Co-located engine leader changed; previous leader disconnected.",
              type: "FAIL_FORWARDED_COMMANDS",
            },
          ]
        : [],
      state: {
        epoch: state.epoch,
        latestRevision: Math.max(state.latestRevision, event.latestRevision),
        leaderEpoch: event.leaderEpoch,
        leaderId: event.leaderId,
        status: "follower",
      },
    };
  }
  if (state.status === "failed") {
    const nextEpoch = Math.max(state.epoch, event.leaderEpoch) + 1;
    return {
      effects: [
        { type: "CANCEL_RETRY" },
        { epoch: nextEpoch, type: "REQUEST_LEADER_LOCK" },
      ],
      state: {
        epoch: nextEpoch,
        latestRevision: event.latestRevision,
        leaderEpoch: event.leaderEpoch,
        leaderId: event.leaderId,
        status: "follower",
      },
    };
  }
  return noop(state);
}

/**
 * The epochs of two engines do not follow each other: a release before
 * {@link EngineLobby} does not see ours. So the announcement counts whatever its
 * epoch is. Should it be an old one that arrives late, the ping brings our
 * leader's answer, which ends the wait.
 */
function onOtherEngineAnnounced(
  state: EngineWorkerLeaderState,
  leaderEpoch: number,
): EngineWorkerLeaderTransition {
  if (state.status === "electing") {
    return {
      effects: [],
      state: {
        epoch: state.epoch,
        latestRevision: 0,
        leaderEpoch,
        status: "other-engine",
      },
    };
  }
  if (state.status === "follower") {
    return {
      effects: [
        {
          reason: "Another tab took over with a different engine version.",
          type: "FAIL_FORWARDED_COMMANDS",
        },
        { type: "PING_LEADER" },
      ],
      state: {
        epoch: state.epoch,
        latestRevision: state.latestRevision,
        leaderEpoch: Math.max(state.leaderEpoch, leaderEpoch),
        status: "other-engine",
      },
    };
  }
  if (state.status === "other-engine" && leaderEpoch > state.leaderEpoch) {
    return { effects: [], state: { ...state, leaderEpoch } };
  }
  if (state.status === "failed") {
    const epoch = Math.max(state.epoch, leaderEpoch) + 1;
    return {
      effects: [
        { type: "CANCEL_RETRY" },
        { epoch, type: "REQUEST_LEADER_LOCK" },
      ],
      state: { epoch, latestRevision: 0, leaderEpoch, status: "other-engine" },
    };
  }
  return noop(state);
}

function onSnapshotObserved(
  state: EngineWorkerLeaderState,
  revision: number,
  forceReplace: boolean,
): EngineWorkerLeaderTransition {
  if (state.status !== "leader" && state.status !== "follower") {
    return noop(state);
  }
  const latestRevision = forceReplace
    ? revision
    : Math.max(state.latestRevision, revision);
  if (state.status === "leader") {
    if (latestRevision === state.latestRevision && state.retryAttempt === 0) {
      return noop(state);
    }
    return {
      effects: [],
      state: { ...state, latestRevision, retryAttempt: 0 },
    };
  }
  if (latestRevision === state.latestRevision) {
    return noop(state);
  }
  return { effects: [], state: { ...state, latestRevision } };
}

function onDatabaseDeleted(
  state: EngineWorkerLeaderState,
  leaderEpoch: number,
): EngineWorkerLeaderTransition {
  if (state.status === "leader") {
    return { effects: [], state: { ...state, latestRevision: 0 } };
  }
  if (state.status === "follower" && leaderEpoch >= state.leaderEpoch) {
    return {
      effects: [
        {
          reason: "Co-located engine database was deleted.",
          type: "FAIL_FORWARDED_COMMANDS",
        },
      ],
      state: { ...state, latestRevision: 0, leaderId: null },
    };
  }
  return noop(state);
}

function onBeginClose(
  state: EngineWorkerLeaderState,
): EngineWorkerLeaderTransition {
  if (state.status !== "leader") {
    return noop(state);
  }
  return {
    effects: [
      { type: "CANCEL_RETRY" },
      { epoch: state.epoch, type: "ANNOUNCE_CLOSING" },
      {
        reason: "Co-located engine coordinator is closing.",
        type: "FAIL_PENDING_COMMANDS",
      },
    ],
    state: { epoch: state.epoch, status: "closing" },
  };
}

function onClose(state: EngineWorkerLeaderState): EngineWorkerLeaderTransition {
  const epoch = state.status === "idle" ? 0 : state.epoch;
  const effects: EngineWorkerLeaderEffect[] = [{ type: "CANCEL_RETRY" }];
  if (state.status === "leader") {
    effects.push({ epoch, type: "ANNOUNCE_CLOSING" }, { type: "STOP_WORKER" });
  }
  if (
    state.status === "leader" ||
    state.status === "closing" ||
    isAwaitingLeaderLock(state)
  ) {
    effects.push(
      { type: "RELEASE_LEADER_LOCK" },
      {
        reason: "Co-located engine coordinator closed.",
        type: "FAIL_PENDING_COMMANDS",
      },
    );
  }
  return { effects, state: { epoch, status: "closed" } };
}

function onWorkerFailed(
  state: EngineWorkerLeaderState,
  reason: string,
): EngineWorkerLeaderTransition {
  if (state.status !== "leader") {
    return noop(state);
  }
  const nextAttempt = state.retryAttempt + 1;
  return {
    effects: [
      { epoch: state.epoch, type: "ANNOUNCE_CLOSING" },
      { type: "STOP_WORKER" },
      { type: "RELEASE_LEADER_LOCK" },
      { reason, type: "FAIL_PENDING_COMMANDS" },
      {
        attempt: nextAttempt,
        epoch: state.epoch,
        type: "SCHEDULE_RETRY",
      },
    ],
    state: {
      epoch: state.epoch,
      reason,
      retryAttempt: nextAttempt,
      status: "failed",
    },
  };
}

/** Pure transition function for {@link EngineWorkerLeaderState}. */
export function transitionEngineWorkerLeader(
  state: EngineWorkerLeaderState,
  event: EngineWorkerLeaderEvent,
): EngineWorkerLeaderTransition {
  if (state.status === "closed") {
    return noop(state);
  }
  switch (event.type) {
    case "START":
      return state.status === "idle"
        ? {
            effects: [
              { epoch: 1, type: "REQUEST_LEADER_LOCK" },
              { type: "PING_LEADER" },
            ],
            state: { epoch: 1, retryAttempt: 0, status: "electing" },
          }
        : noop(state);
    case "RETRY":
      return state.status === "failed"
        ? {
            effects: [
              { type: "CANCEL_RETRY" },
              { epoch: state.epoch + 1, type: "REQUEST_LEADER_LOCK" },
              { type: "PING_LEADER" },
            ],
            state: {
              epoch: state.epoch + 1,
              retryAttempt: state.retryAttempt,
              status: "electing",
            },
          }
        : noop(state);
    case "LOCK_ACQUIRED":
      return onLockAcquired(state);
    case "LEADER_ANNOUNCED":
      return onLeaderAnnounced(state, event);
    case "OTHER_ENGINE_ANNOUNCED":
      return onOtherEngineAnnounced(state, event.leaderEpoch);
    case "SNAPSHOT_OBSERVED":
      return onSnapshotObserved(
        state,
        event.revision,
        event.forceReplace === true,
      );
    case "DATABASE_DELETED":
      return onDatabaseDeleted(state, event.leaderEpoch);
    case "LEADER_LOST":
      return state.status === "follower"
        ? {
            effects: [
              {
                reason: "Co-located engine leader closed; awaiting failover.",
                type: "FAIL_FORWARDED_COMMANDS",
              },
            ],
            state: { ...state, leaderId: null },
          }
        : noop(state);
    case "WORKER_SETTLED":
      return state.status === "leader" &&
        state.epoch === event.epoch &&
        state.retryAttempt > 0
        ? { effects: [], state: { ...state, retryAttempt: 0 } }
        : noop(state);
    case "WORKER_FAILED":
      return onWorkerFailed(state, event.reason);
    case "SCOPE_CONFLICT":
      if (!isAwaitingLeaderLock(state)) {
        return noop(state);
      }
      return {
        effects: [
          { type: "CANCEL_RETRY" },
          { type: "RELEASE_LEADER_LOCK" },
          { reason: event.reason, type: "FAIL_PENDING_COMMANDS" },
        ],
        state: {
          epoch: state.epoch,
          reason: event.reason,
          retryAttempt: 0,
          status: "failed",
        },
      };
    case "BEGIN_CLOSE":
      return onBeginClose(state);
    case "CLOSE":
      return onClose(state);
  }
}
