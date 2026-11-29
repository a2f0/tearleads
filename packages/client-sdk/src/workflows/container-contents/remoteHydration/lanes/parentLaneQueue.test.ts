import { expect, test } from "bun:test";
import { createContainerParentHydrationQueue } from "./parentLaneQueue";

test("restoration crawls reset every parent-lane watermark", () => {
  const { lanes } = createContainerParentHydrationQueue({
    containerIds: ["known-parent"],
    resetAllLaneWatermarks: true,
    resetRootLaneWatermark: true,
  });

  expect(lanes).toEqual([
    { parentId: null, rootMembershipSweepId: 1, watermark: null },
    { parentId: "known-parent", watermark: null },
  ]);
});

test("ordinary discovery lists the root lane from its watermark and, for membership, from none", () => {
  const { lanes, queueParentLane } = createContainerParentHydrationQueue({
    containerIds: ["known-parent"],
    resetRootLaneWatermark: true,
  });

  expect(lanes).toEqual([
    { parentId: null },
    {
      idsOnly: true,
      membershipOnly: true,
      parentId: null,
      rootMembershipSweepId: 1,
      skipWatermarkWrite: true,
      watermark: null,
    },
    { parentId: "known-parent" },
  ]);
  // The root lane is queued once, however often it is asked for.
  queueParentLane(null);
  expect(lanes).toHaveLength(3);
});

test("a crawl that keeps the root watermark lists the root lane once", () => {
  const { lanes } = createContainerParentHydrationQueue({
    containerIds: [],
    parentIds: [null, "known-parent"],
  });

  expect(lanes).toEqual([{ parentId: null }, { parentId: "known-parent" }]);
});

test("unmarking a skipped unlisted child lane allows parent discovery to re-queue it", () => {
  const { lanes, queueParentLane, unmarkSkippedParentLane } =
    createContainerParentHydrationQueue({
      containerIds: ["known-parent"],
      parentIds: ["known-parent", "unlisted-child"],
    });

  // Simulate batch taker skipping `unlisted-child` before `known-parent` hydrates it.
  expect(lanes.splice(0, 2)).toEqual([
    { parentId: "known-parent" },
    { parentId: "unlisted-child" },
  ]);
  unmarkSkippedParentLane("unlisted-child");

  queueParentLane("unlisted-child");
  expect(lanes).toEqual([{ parentId: "unlisted-child" }]);
});

test("forced root and session-root child verification append unwatermarked full listings", () => {
  const { lanes } = createContainerParentHydrationQueue({
    containerIds: ["session-root", "other-parent"],
    forceFullChildParentId: "session-root",
    forceFullRootListing: true,
    parentIds: [null, "session-root", "other-parent"],
  });

  expect(lanes).toEqual([
    { parentId: null },
    {
      membershipOnly: true,
      parentId: null,
      rootMembershipSweepId: 1,
      skipWatermarkWrite: true,
      watermark: null,
    },
    { parentId: "session-root" },
    {
      membershipOnly: true,
      parentId: "session-root",
      skipWatermarkWrite: true,
      watermark: null,
    },
    { parentId: "other-parent" },
  ]);
});
