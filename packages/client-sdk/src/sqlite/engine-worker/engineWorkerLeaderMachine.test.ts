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
    expect(started.state).toEqual({ epoch: 1, status: "electing" });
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
      status: "leader",
    });
    expect(elected.effects).toEqual([{ epoch: 1, type: "START_WORKER" }]);

    const rev5 = transitionEngineWorkerLeader(elected.state, {
      revision: 5,
      type: "SNAPSHOT_OBSERVED",
    });
    expect(rev5.state).toEqual({
      epoch: 1,
      latestRevision: 5,
      status: "leader",
    });

    // Stale lower revision never regresses latestRevision.
    const stale = transitionEngineWorkerLeader(rev5.state, {
      revision: 2,
      type: "SNAPSHOT_OBSERVED",
    });
    expect(stale.state).toBe(rev5.state);
    expect(stale.effects).toEqual([]);
  });

  test("transitions electing tab to follower and promotes cleanly on leader failover", () => {
    const started = transitionEngineWorkerLeader(
      INITIAL_ENGINE_WORKER_LEADER_STATE,
      { type: "START" },
    );
    const following = transitionEngineWorkerLeader(started.state, {
      latestRevision: 3,
      leaderId: "tab-1",
      type: "LEADER_ANNOUNCED",
    });
    expect(following.state).toEqual({
      epoch: 1,
      latestRevision: 3,
      leaderId: "tab-1",
      status: "follower",
    });

    const lost = transitionEngineWorkerLeader(following.state, {
      type: "LEADER_LOST",
    });
    expect(lost.state).toEqual({
      epoch: 1,
      latestRevision: 3,
      leaderId: null,
      status: "follower",
    });
    expect(lost.effects).toEqual([
      {
        reason: "Co-located engine leader closed; awaiting failover.",
        type: "FAIL_PENDING_COMMANDS",
      },
    ]);

    const promoted = transitionEngineWorkerLeader(lost.state, {
      type: "LOCK_ACQUIRED",
    });
    expect(promoted.state).toEqual({
      epoch: 2,
      latestRevision: 3,
      status: "leader",
    });
    expect(promoted.effects).toEqual([{ epoch: 2, type: "START_WORKER" }]);
  });

  test("releases leader lock and fails pending commands on worker crash or close", () => {
    const started = transitionEngineWorkerLeader(
      INITIAL_ENGINE_WORKER_LEADER_STATE,
      { type: "START" },
    );
    const leader = transitionEngineWorkerLeader(started.state, {
      type: "LOCK_ACQUIRED",
    }).state;

    const failed = transitionEngineWorkerLeader(leader, {
      reason: "WASM trap",
      type: "WORKER_FAILED",
    });
    expect(failed.state).toEqual({
      epoch: 1,
      reason: "WASM trap",
      status: "failed",
    });
    expect(failed.effects).toEqual([
      { epoch: 1, type: "ANNOUNCE_CLOSING" },
      { type: "STOP_WORKER" },
      { type: "RELEASE_LEADER_LOCK" },
      { reason: "WASM trap", type: "FAIL_PENDING_COMMANDS" },
    ]);

    const closed = transitionEngineWorkerLeader(leader, { type: "CLOSE" });
    expect(closed.state).toEqual({ epoch: 1, status: "closed" });
    expect(closed.effects).toEqual([
      { epoch: 1, type: "ANNOUNCE_CLOSING" },
      { type: "STOP_WORKER" },
      { type: "RELEASE_LEADER_LOCK" },
      {
        reason: "Co-located engine coordinator closed.",
        type: "FAIL_PENDING_COMMANDS",
      },
    ]);

    // Closed is absorbing.
    expect(
      transitionEngineWorkerLeader(closed.state, { type: "LOCK_ACQUIRED" }),
    ).toEqual({ effects: [], state: closed.state });
  });
});
