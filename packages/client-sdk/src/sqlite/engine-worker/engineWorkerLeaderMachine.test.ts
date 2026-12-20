import { describe, expect, test } from "bun:test";
import {
  INITIAL_ENGINE_WORKER_LEADER_STATE,
  transitionEngineWorkerLeader,
} from "./engineWorkerLeaderMachine";

describe("transitionEngineWorkerLeader", () => {
  test("promotes electing tab to leader on lock acquisition and tracks monotonic revisions", () => {
    const started = transitionEngineWorkerLeader(
      INITIAL_ENGINE_WORKER_LEADER_STATE,
      { type: "START" },
    );
    expect(started.state).toEqual({
      epoch: 1,
      retryAttempt: 0,
      status: "electing",
    });
    expect(started.effects).toEqual([
      { epoch: 1, type: "REQUEST_LEADER_LOCK" },
      { type: "PING_LEADER" },
    ]);

    const elected = transitionEngineWorkerLeader(started.state, {
      type: "LOCK_ACQUIRED",
    });
    expect(elected.state).toEqual({
      epoch: 1,
      latestRevision: 0,
      retryAttempt: 0,
      status: "leader",
      worker: "loading",
    });
    expect(elected.effects).toEqual([
      { epoch: 1, type: "WATCH_WORKER_LOAD" },
      { epoch: 1, type: "START_WORKER" },
    ]);

    const rev5 = transitionEngineWorkerLeader(elected.state, {
      revision: 5,
      type: "SNAPSHOT_OBSERVED",
    });
    expect(rev5.state).toEqual({
      epoch: 1,
      latestRevision: 5,
      retryAttempt: 0,
      status: "leader",
      worker: "loading",
    });

    // Stale lower revision never regresses latestRevision.
    const stale = transitionEngineWorkerLeader(rev5.state, {
      revision: 2,
      type: "SNAPSHOT_OBSERVED",
    });
    expect(stale.state).toBe(rev5.state);
    expect(stale.effects).toEqual([]);
  });

  test("transitions electing tab to follower, fails forwarded calls on leader change/promotion, and resets on DATABASE_DELETED", () => {
    const started = transitionEngineWorkerLeader(
      INITIAL_ENGINE_WORKER_LEADER_STATE,
      { type: "START" },
    );
    const following = transitionEngineWorkerLeader(started.state, {
      latestRevision: 3,
      leaderEpoch: 2,
      leaderId: "tab-1",
      type: "LEADER_ANNOUNCED",
    });
    expect(following.state).toEqual({
      epoch: 1,
      latestRevision: 3,
      leaderEpoch: 2,
      leaderId: "tab-1",
      status: "follower",
    });

    // Stale older leader epoch is ignored.
    const staleAnnounce = transitionEngineWorkerLeader(following.state, {
      latestRevision: 99,
      leaderEpoch: 1,
      leaderId: "stale-tab",
      type: "LEADER_ANNOUNCED",
    });
    expect(staleAnnounce.state).toBe(following.state);

    // Sibling follower receiving a new leader announcement fails dead-leader forwarded calls immediately.
    const switchedLeader = transitionEngineWorkerLeader(following.state, {
      latestRevision: 3,
      leaderEpoch: 3,
      leaderId: "tab-2",
      type: "LEADER_ANNOUNCED",
    });
    expect(switchedLeader.effects).toEqual([
      {
        reason:
          "Co-located engine leader changed; previous leader disconnected.",
        type: "FAIL_FORWARDED_COMMANDS",
      },
    ]);

    const lost = transitionEngineWorkerLeader(following.state, {
      type: "LEADER_LOST",
    });
    expect(lost.state).toEqual({
      epoch: 1,
      latestRevision: 3,
      leaderEpoch: 2,
      leaderId: null,
      status: "follower",
    });
    expect(lost.effects).toEqual([
      {
        reason: "Co-located engine leader closed; awaiting failover.",
        type: "FAIL_FORWARDED_COMMANDS",
      },
    ]);

    const promoted = transitionEngineWorkerLeader(lost.state, {
      type: "LOCK_ACQUIRED",
    });
    expect(promoted.state).toEqual({
      epoch: 3,
      latestRevision: 3,
      retryAttempt: 0,
      status: "leader",
      worker: "loading",
    });
    expect(promoted.effects).toEqual([
      {
        reason:
          "Promoted to co-located engine leader; previous leader disconnected.",
        type: "FAIL_FORWARDED_COMMANDS",
      },
      { epoch: 3, type: "WATCH_WORKER_LOAD" },
      { epoch: 3, type: "START_WORKER" },
    ]);

    const deleted = transitionEngineWorkerLeader(following.state, {
      leaderEpoch: 2,
      type: "DATABASE_DELETED",
    });
    expect(deleted.state).toEqual({
      epoch: 1,
      latestRevision: 0,
      leaderEpoch: 2,
      leaderId: null,
      status: "follower",
    });
    expect(deleted.effects).toEqual([
      {
        reason: "Co-located engine database was deleted.",
        type: "FAIL_FORWARDED_COMMANDS",
      },
    ]);
  });

  test("asks for a silent worker once more, and only for the same start", () => {
    const leader = {
      epoch: 4,
      latestRevision: 7,
      retryAttempt: 0,
      status: "leader",
      worker: "loading",
    } as const;
    const overdue = { epoch: 4, type: "WORKER_LOAD_OVERDUE" } as const;
    const loaded = { epoch: 4, type: "WORKER_LOADED" } as const;

    const again = transitionEngineWorkerLeader(leader, overdue);
    expect(again).toEqual({
      effects: [{ type: "REQUEST_WORKER_AGAIN" }],
      state: { ...leader, worker: "loading-again" },
    });
    expect(transitionEngineWorkerLeader(again.state, overdue).effects).toEqual(
      [],
    );
    for (const state of [leader, again.state]) {
      expect(transitionEngineWorkerLeader(state, loaded)).toEqual({
        effects: [{ type: "CANCEL_RETRY" }],
        state: { ...leader, worker: "running" },
      });
    }
    const running = { ...leader, worker: "running" } as const;
    expect(transitionEngineWorkerLeader(running, overdue).state).toBe(running);
    for (const event of [overdue, loaded]) {
      const late = { ...event, epoch: 3 };
      expect(transitionEngineWorkerLeader(leader, late).state).toBe(leader);
    }
  });

  test("a start after a failure has the whole time for its worker", () => {
    const retrying = transitionEngineWorkerLeader(
      { epoch: 2, retryAttempt: 1, status: "electing" },
      { type: "LOCK_ACQUIRED" },
    );
    expect(retrying.state).toMatchObject({ worker: "loading-again" });
    expect(retrying.effects).toEqual([{ epoch: 2, type: "START_WORKER" }]);
  });

  test("counts failures anew once the engine of the same start has settled", () => {
    const leader = {
      epoch: 4,
      latestRevision: 0,
      retryAttempt: 2,
      status: "leader",
      worker: "running",
    } as const;
    const settle = (epoch: number) =>
      transitionEngineWorkerLeader(leader, { epoch, type: "WORKER_SETTLED" });
    expect(settle(4).state).toEqual({ ...leader, retryAttempt: 0 });
    expect(settle(3).state).toBe(leader);

    const failed = transitionEngineWorkerLeader(settle(4).state, {
      reason: "crashed",
      type: "WORKER_FAILED",
    });
    expect(failed.state).toMatchObject({ retryAttempt: 1, status: "failed" });
  });

  test("schedules backoff retry on WORKER_FAILED, follows healthy leader announcements, and treats CLOSE as absorbing", () => {
    const started = transitionEngineWorkerLeader(
      INITIAL_ENGINE_WORKER_LEADER_STATE,
      { type: "START" },
    );
    const leader = transitionEngineWorkerLeader(started.state, {
      type: "LOCK_ACQUIRED",
    }).state;

    const failed = transitionEngineWorkerLeader(leader, {
      reason: "NoModificationAllowedError",
      type: "WORKER_FAILED",
    });
    expect(failed.state).toEqual({
      epoch: 1,
      reason: "NoModificationAllowedError",
      retryAttempt: 1,
      status: "failed",
    });
    expect(failed.effects).toEqual([
      { epoch: 1, type: "ANNOUNCE_CLOSING" },
      { type: "STOP_WORKER" },
      { type: "RELEASE_LEADER_LOCK" },
      { reason: "NoModificationAllowedError", type: "FAIL_PENDING_COMMANDS" },
      { attempt: 1, epoch: 1, type: "SCHEDULE_RETRY" },
    ]);

    const retrying = transitionEngineWorkerLeader(failed.state, {
      type: "RETRY",
    });
    expect(retrying.state).toEqual({
      epoch: 2,
      retryAttempt: 1,
      status: "electing",
    });
    expect(retrying.effects).toEqual([
      { type: "CANCEL_RETRY" },
      { epoch: 2, type: "REQUEST_LEADER_LOCK" },
      { type: "PING_LEADER" },
    ]);

    const followedAfterFail = transitionEngineWorkerLeader(failed.state, {
      latestRevision: 4,
      leaderEpoch: 2,
      leaderId: "healthy-tab",
      type: "LEADER_ANNOUNCED",
    });
    expect(followedAfterFail.state).toEqual({
      epoch: 3,
      latestRevision: 4,
      leaderEpoch: 2,
      leaderId: "healthy-tab",
      status: "follower",
    });
    expect(followedAfterFail.effects).toEqual([
      { type: "CANCEL_RETRY" },
      { epoch: 3, type: "REQUEST_LEADER_LOCK" },
    ]);

    const closing = transitionEngineWorkerLeader(leader, {
      type: "BEGIN_CLOSE",
    });
    expect(closing.state).toEqual({ epoch: 1, status: "closing" });
    expect(closing.effects).toEqual([
      { type: "CANCEL_RETRY" },
      { epoch: 1, type: "ANNOUNCE_CLOSING" },
      {
        reason: "Co-located engine coordinator is closing.",
        type: "FAIL_PENDING_COMMANDS",
      },
    ]);
    const closedFromClosing = transitionEngineWorkerLeader(closing.state, {
      type: "CLOSE",
    });
    expect(closedFromClosing.state).toEqual({ epoch: 1, status: "closed" });
    expect(closedFromClosing.effects).toEqual([
      { type: "CANCEL_RETRY" },
      { type: "RELEASE_LEADER_LOCK" },
      {
        reason: "Co-located engine coordinator closed.",
        type: "FAIL_PENDING_COMMANDS",
      },
    ]);

    expect(
      transitionEngineWorkerLeader(closedFromClosing.state, { type: "RETRY" }),
    ).toEqual({ effects: [], state: closedFromClosing.state });
  });

  test("handles SCOPE_CONFLICT from electing and follower while ignoring leader, failed, and closed", () => {
    const conflictEvent = {
      reason: 'Database "shared" is already open under a different scopeKey.',
      type: "SCOPE_CONFLICT" as const,
    };

    const electing = transitionEngineWorkerLeader(
      INITIAL_ENGINE_WORKER_LEADER_STATE,
      { type: "START" },
    ).state;
    const failedFromElecting = transitionEngineWorkerLeader(
      electing,
      conflictEvent,
    );
    expect(failedFromElecting.state).toEqual({
      epoch: 1,
      reason: conflictEvent.reason,
      retryAttempt: 0,
      status: "failed",
    });
    expect(failedFromElecting.effects).toEqual([
      { type: "CANCEL_RETRY" },
      { type: "RELEASE_LEADER_LOCK" },
      { reason: conflictEvent.reason, type: "FAIL_PENDING_COMMANDS" },
    ]);

    const follower = transitionEngineWorkerLeader(electing, {
      latestRevision: 0,
      leaderEpoch: 2,
      leaderId: "other-tab",
      type: "LEADER_ANNOUNCED",
    }).state;
    const failedFromFollower = transitionEngineWorkerLeader(
      follower,
      conflictEvent,
    );
    expect(failedFromFollower.state).toEqual({
      epoch: 1,
      reason: conflictEvent.reason,
      retryAttempt: 0,
      status: "failed",
    });
    expect(failedFromFollower.effects).toEqual([
      { type: "CANCEL_RETRY" },
      { type: "RELEASE_LEADER_LOCK" },
      { reason: conflictEvent.reason, type: "FAIL_PENDING_COMMANDS" },
    ]);

    const leader = transitionEngineWorkerLeader(electing, {
      type: "LOCK_ACQUIRED",
    }).state;
    expect(transitionEngineWorkerLeader(leader, conflictEvent)).toEqual({
      effects: [],
      state: leader,
    });
    expect(
      transitionEngineWorkerLeader(failedFromElecting.state, conflictEvent),
    ).toEqual({ effects: [], state: failedFromElecting.state });
    const closed = transitionEngineWorkerLeader(leader, {
      type: "CLOSE",
    }).state;
    expect(transitionEngineWorkerLeader(closed, conflictEvent)).toEqual({
      effects: [],
      state: closed,
    });
  });
});

describe("a leader with another engine", () => {
  const OTHER = { leaderEpoch: 4, type: "OTHER_ENGINE_ANNOUNCED" } as const;
  const electing = {
    epoch: 1,
    retryAttempt: 0,
    status: "electing",
  } as const;
  const follower = {
    epoch: 1,
    latestRevision: 3,
    leaderEpoch: 9,
    leaderId: "ours",
    status: "follower",
  } as const;

  test("a starting tab waits, and leads with a newer epoch once it gets the lock", () => {
    const waiting = transitionEngineWorkerLeader(electing, OTHER);
    expect(waiting).toEqual({
      effects: [],
      state: {
        epoch: 1,
        latestRevision: 0,
        leaderEpoch: 4,
        status: "other-engine",
      },
    });
    const promoted = transitionEngineWorkerLeader(waiting.state, {
      type: "LOCK_ACQUIRED",
    });
    expect(promoted.state).toMatchObject({ epoch: 5, status: "leader" });
    expect(promoted.effects).toContainEqual({ epoch: 5, type: "START_WORKER" });
  });

  test("a follower stops forwarding whatever the epoch, and asks for its own leader", () => {
    const waiting = transitionEngineWorkerLeader(follower, OTHER);
    expect(waiting.state).toMatchObject({
      leaderEpoch: 9,
      status: "other-engine",
    });
    expect(waiting.effects.map(({ type }) => type)).toEqual([
      "FAIL_FORWARDED_COMMANDS",
      "PING_LEADER",
    ]);
    const found = transitionEngineWorkerLeader(waiting.state, {
      latestRevision: 0,
      leaderEpoch: 9,
      leaderId: "ours",
      type: "LEADER_ANNOUNCED",
    });
    expect(found.state).toMatchObject({ leaderId: "ours", status: "follower" });
  });

  test("a failed tab asks for the lock again, and a leader is not disturbed", () => {
    const failed = transitionEngineWorkerLeader(
      { epoch: 2, reason: "gone", retryAttempt: 3, status: "failed" },
      OTHER,
    );
    expect(failed.state).toMatchObject({ epoch: 5, status: "other-engine" });
    expect(failed.effects).toEqual([
      { type: "CANCEL_RETRY" },
      { epoch: 5, type: "REQUEST_LEADER_LOCK" },
    ]);
    const leader = {
      epoch: 2,
      latestRevision: 0,
      retryAttempt: 0,
      status: "leader",
      worker: "running",
    } as const;
    expect(transitionEngineWorkerLeader(leader, OTHER)).toEqual({
      effects: [],
      state: leader,
    });
  });

  test("closing while it waits gives the lock request back", () => {
    const { state } = transitionEngineWorkerLeader(electing, OTHER);
    const closed = transitionEngineWorkerLeader(state, { type: "CLOSE" });
    expect(closed.state.status).toBe("closed");
    expect(closed.effects).toContainEqual({ type: "RELEASE_LEADER_LOCK" });
  });
});
