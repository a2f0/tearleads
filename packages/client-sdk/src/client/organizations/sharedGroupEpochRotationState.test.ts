import { expect, test } from "bun:test";
import {
  groupHasStaleMemberEnvelope,
  INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
  orderStaleGroupIds,
  transitionSharedGroupEpochRotation,
} from "./sharedGroupEpochRotationState";

const WORK = Promise.resolve();

test("transitions through idle -> running -> idle and records lastCompleted", () => {
  const run = Symbol("run-1");
  const running = transitionSharedGroupEpochRotation(
    INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
    { cursor: "cursor-1", run, type: "start", work: WORK },
  );
  expect(running).toEqual({
    activeCursor: "cursor-1",
    lastCompleted: null,
    pendingRescan: null,
    run,
    status: "running",
    work: WORK,
  });

  const done = transitionSharedGroupEpochRotation(running, {
    completed: { at: 5_000, cursor: "cursor-2" },
    run,
    type: "finish",
  });
  expect(done).toEqual({
    lastCompleted: {
      lastFeed: { at: 5_000, cursor: "cursor-2" },
      lastMembershipAt: null,
    },
    status: "idle",
  });
});

test("coalesces overlapping triggers and carries the newest pendingCursor into the follow-up run", () => {
  const run1 = Symbol("run-1");
  const run2 = Symbol("run-2");
  const running = transitionSharedGroupEpochRotation(
    INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
    { cursor: "cursor-1", run: run1, type: "start", work: WORK },
  );
  // Start while running is a no-op; identical active feed cursor needs no rescan.
  expect(
    transitionSharedGroupEpochRotation(running, {
      cursor: "cursor-2",
      run: run2,
      type: "start",
      work: WORK,
    }),
  ).toBe(running);
  expect(
    transitionSharedGroupEpochRotation(running, {
      cursor: "cursor-1",
      type: "coalesce",
    }),
  ).toBe(running);
  const coalesced = transitionSharedGroupEpochRotation(running, {
    cursor: "cursor-2",
    type: "coalesce",
  });
  expect(coalesced).toEqual({
    activeCursor: "cursor-1",
    lastCompleted: null,
    pendingRescan: { cursor: "cursor-2" },
    run: run1,
    status: "running",
    work: WORK,
  });

  const rescanned = transitionSharedGroupEpochRotation(coalesced, {
    completed: { at: 2_000, cursor: "cursor-1" },
    nextRun: run2,
    run: run1,
    type: "finish",
  });
  expect(rescanned).toEqual({
    activeCursor: "cursor-2",
    lastCompleted: {
      lastFeed: { at: 2_000, cursor: "cursor-1" },
      lastMembershipAt: null,
    },
    pendingRescan: null,
    run: run2,
    status: "running",
    work: WORK,
  });

  // Coalescing a cursorless membership refresh onto a running feed pass carries
  // `activeCursor: null` into the follow-up run so it stamps `lastMembershipAt`.
  const run3 = Symbol("run-3");
  const membershipCoalesced = transitionSharedGroupEpochRotation(rescanned, {
    cursor: null,
    type: "coalesce",
  });
  const membershipRescanned = transitionSharedGroupEpochRotation(
    membershipCoalesced,
    {
      completed: { at: 3_000, cursor: "cursor-2" },
      nextRun: run3,
      run: run2,
      type: "finish",
    },
  );
  expect(membershipRescanned).toEqual({
    activeCursor: null,
    lastCompleted: {
      lastFeed: { at: 3_000, cursor: "cursor-2" },
      lastMembershipAt: null,
    },
    pendingRescan: null,
    run: run3,
    status: "running",
    work: WORK,
  });
  expect(
    transitionSharedGroupEpochRotation(membershipRescanned, {
      completed: { at: 4_000, cursor: null },
      run: run3,
      type: "finish",
    }),
  ).toEqual({
    lastCompleted: {
      lastFeed: { at: 3_000, cursor: "cursor-2" },
      lastMembershipAt: 4_000,
    },
    status: "idle",
  });
});

test("ignores stale run tags on finish and reset while preserving lastCompleted", () => {
  const run1 = Symbol("run-1");
  const stale = Symbol("stale");
  const initialWithHistory = {
    lastCompleted: {
      lastFeed: { at: 1_000, cursor: "c-0" },
      lastMembershipAt: null,
    },
    status: "idle" as const,
  };
  const running = transitionSharedGroupEpochRotation(initialWithHistory, {
    cursor: "c-1",
    run: run1,
    type: "start",
    work: WORK,
  });
  expect(
    transitionSharedGroupEpochRotation(running, { run: stale, type: "finish" }),
  ).toBe(running);
  expect(
    transitionSharedGroupEpochRotation(running, { run: stale, type: "reset" }),
  ).toBe(running);
  expect(
    transitionSharedGroupEpochRotation(running, { run: run1, type: "reset" }),
  ).toEqual(initialWithHistory);
});

test("orderStaleGroupIds orders Admins, Members, then sorted unique custom groups", () => {
  expect(
    orderStaleGroupIds(
      ["group-z", "members", "group-a", "admins", "group-a"],
      "admins",
      "members",
    ),
  ).toEqual(["admins", "members", "group-a", "group-z"]);
});

test("groupHasStaleMemberEnvelope detects strictly older member userKeyEpochs only", () => {
  const epochs = new Map([
    ["alice", 1],
    ["bob", 2],
  ]);
  expect(
    groupHasStaleMemberEnvelope(
      {
        envelopes: [
          { userId: "alice", userKeyEpoch: 1 },
          { userId: "bob", userKeyEpoch: 2 },
        ],
        groupId: "g-fresh",
      },
      epochs,
    ),
  ).toBe(false);
  expect(
    groupHasStaleMemberEnvelope(
      {
        envelopes: [
          { userId: "alice", userKeyEpoch: 1 },
          { userId: "bob", userKeyEpoch: 1 },
        ],
        groupId: "g-stale",
      },
      epochs,
    ),
  ).toBe(true);
});
