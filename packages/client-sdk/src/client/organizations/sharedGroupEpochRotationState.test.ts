import { expect, test } from "bun:test";
import {
  groupHasStaleMemberEnvelope,
  INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
  orderStaleGroupIds,
  transitionSharedGroupEpochRotation,
} from "./sharedGroupEpochRotationState";

const WORK = Promise.resolve();

test("transitions through idle -> scanning -> rotating -> idle for a normal pass", () => {
  const run = Symbol("run-1");
  const scanning = transitionSharedGroupEpochRotation(
    INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
    { run, type: "request", work: WORK },
  );
  expect(scanning).toEqual({
    rescanRequested: false,
    run,
    status: "scanning",
    work: WORK,
  });

  const rotating = transitionSharedGroupEpochRotation(scanning, {
    groupIds: ["admins", "editors"],
    run,
    type: "scan_complete",
  });
  expect(rotating).toEqual({
    remainingGroupIds: ["admins", "editors"],
    rescanRequested: false,
    rotatedGroupIds: [],
    run,
    status: "rotating",
    work: WORK,
  });

  const afterFirst = transitionSharedGroupEpochRotation(rotating, {
    groupId: "admins",
    run,
    type: "group_rotated",
  });
  expect(afterFirst).toEqual({
    remainingGroupIds: ["editors"],
    rescanRequested: false,
    rotatedGroupIds: ["admins"],
    run,
    status: "rotating",
    work: WORK,
  });

  const done = transitionSharedGroupEpochRotation(afterFirst, {
    run,
    type: "finish",
  });
  expect(done).toEqual(INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE);
});

test("keeps scanning on an empty scan until finish so triggers cannot overlap", () => {
  const run1 = Symbol("run-1");
  const run2 = Symbol("run-2");
  const scanning = transitionSharedGroupEpochRotation(
    INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
    { run: run1, type: "request", work: WORK },
  );
  // Empty scan stays in scanning (not idle) so a trigger arriving before finish
  // coalesces instead of launching a second overlapping worker.
  const afterEmptyScan = transitionSharedGroupEpochRotation(scanning, {
    groupIds: [],
    run: run1,
    type: "scan_complete",
  });
  expect(afterEmptyScan).toBe(scanning);

  const coalesced = transitionSharedGroupEpochRotation(afterEmptyScan, {
    type: "coalesce",
  });
  expect(coalesced).toEqual({
    rescanRequested: true,
    run: run1,
    status: "scanning",
    work: WORK,
  });

  const rescanned = transitionSharedGroupEpochRotation(coalesced, {
    nextRun: run2,
    run: run1,
    type: "finish",
  });
  expect(rescanned).toEqual({
    rescanRequested: false,
    run: run2,
    status: "scanning",
    work: WORK,
  });
});

test("ignores stale run tags on scan_complete, finish, and reset", () => {
  const run1 = Symbol("run-1");
  const stale = Symbol("stale");
  const scanning = transitionSharedGroupEpochRotation(
    INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE,
    { run: run1, type: "request", work: WORK },
  );
  expect(
    transitionSharedGroupEpochRotation(scanning, {
      groupIds: ["g-1"],
      run: stale,
      type: "scan_complete",
    }),
  ).toBe(scanning);
  expect(
    transitionSharedGroupEpochRotation(scanning, {
      run: stale,
      type: "finish",
    }),
  ).toBe(scanning);
  expect(
    transitionSharedGroupEpochRotation(scanning, {
      run: stale,
      type: "reset",
    }),
  ).toBe(scanning);
  expect(
    transitionSharedGroupEpochRotation(scanning, {
      run: run1,
      type: "reset",
    }),
  ).toEqual(INITIAL_SHARED_GROUP_EPOCH_ROTATION_STATE);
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
