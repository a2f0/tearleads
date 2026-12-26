import { expect, test } from "bun:test";
import {
  createSubtreeCoverageHarness,
  SUBTREE_EDGE_IDS,
  type SubtreeWatcher,
} from "../../test/helpers/realtime/subtreeCoverageFixtures";

async function recordPriorMove(
  harness: ReturnType<typeof createSubtreeCoverageHarness>,
  watchers: readonly SubtreeWatcher[],
  move: Parameters<
    ReturnType<typeof createSubtreeCoverageHarness>["publishMove"]
  >[0],
) {
  await harness.publishMove(move);
  harness.clearFrames(...watchers);
  harness.advanceClock(1_000);
}

test("security 8: delayed non-move mutation with stale previousParentId does not leak to old parent/root", async () => {
  const harness = createSubtreeCoverageHarness({ clockStart: 1_000 });
  const [oldRoot, oldParent, newRoot] = await harness.openWatchers([
    ["old-root", [SUBTREE_EDGE_IDS.rootA]],
    ["old-parent", [SUBTREE_EDGE_IDS.parentA]],
    ["new-root", [SUBTREE_EDGE_IDS.rootB]],
  ]);

  await recordPriorMove(harness, [oldRoot, oldParent, newRoot], {
    ancestorIds: [SUBTREE_EDGE_IDS.rootB],
    containerId: SUBTREE_EDGE_IDS.folderX,
    parentId: SUBTREE_EDGE_IDS.rootB,
    previousAncestorIds: [SUBTREE_EDGE_IDS.rootA, SUBTREE_EDGE_IDS.parentA],
    previousParentId: SUBTREE_EDGE_IDS.parentA,
    updatedAt: "2026-01-01T00:00:10.000Z",
  });
  // Synthetic delayed rekey still carrying stale previousParentId = PARENT_A.
  await harness.publishEvent({
    ancestorIds: [SUBTREE_EDGE_IDS.rootA, SUBTREE_EDGE_IDS.parentA],
    containerId: SUBTREE_EDGE_IDS.folderX,
    eventType: "container.rekey",
    parentId: SUBTREE_EDGE_IDS.parentA,
    previousParentId: SUBTREE_EDGE_IDS.parentA,
    type: "container_mutation_created",
    updatedAt: "2026-01-01T00:00:09.000Z",
  });

  expect(oldRoot.frames).toEqual([]);
  expect(oldParent.frames).toEqual([]);
  expect(newRoot.frames).toEqual([
    {
      containerId: SUBTREE_EDGE_IDS.folderX,
      eventType: "container.rekey",
      parentId: SUBTREE_EDGE_IDS.rootB,
      type: "container_mutation_created",
      updatedAt: "2026-01-01T00:00:09.000Z",
    },
  ]);
  harness.stop();
});

test("security 9: move whose source parent already moved away does not leak to old root via stale previousAncestorIds", async () => {
  const harness = createSubtreeCoverageHarness({ clockStart: 1_000 });
  const [oldRoot, newSourceRoot, destRoot] = await harness.openWatchers([
    ["old-root", [SUBTREE_EDGE_IDS.rootA]],
    ["new-src", [SUBTREE_EDGE_IDS.rootC]],
    ["dest", [SUBTREE_EDGE_IDS.rootB]],
  ]);

  // T2: PARENT_A moves out of ROOT_A into ROOT_C and arrives at the hub first.
  await recordPriorMove(harness, [oldRoot, newSourceRoot, destRoot], {
    ancestorIds: [SUBTREE_EDGE_IDS.rootC],
    containerId: SUBTREE_EDGE_IDS.parentA,
    parentId: SUBTREE_EDGE_IDS.rootC,
    previousAncestorIds: [SUBTREE_EDGE_IDS.rootA],
    previousParentId: SUBTREE_EDGE_IDS.rootA,
    updatedAt: "2026-01-01T00:00:12.000Z",
  });
  // T1 (delayed): FOLDER_X moved from [ROOT_A, PARENT_A] to [ROOT_B, PARENT_B].
  // Because PARENT_A already left ROOT_A, oldRoot must receive NOTHING.
  await harness.publishMove({
    ancestorIds: [SUBTREE_EDGE_IDS.rootB, SUBTREE_EDGE_IDS.parentB],
    containerId: SUBTREE_EDGE_IDS.folderX,
    parentId: SUBTREE_EDGE_IDS.parentB,
    previousAncestorIds: [SUBTREE_EDGE_IDS.rootA, SUBTREE_EDGE_IDS.parentA],
    previousParentId: SUBTREE_EDGE_IDS.parentA,
    updatedAt: "2026-01-01T00:00:11.000Z",
  });

  expect(oldRoot.frames).toEqual([]);
  expect(newSourceRoot.frames).toEqual([
    {
      containerIds: [SUBTREE_EDGE_IDS.parentA],
      type: "container_children_changed",
    },
  ]);
  expect(destRoot.frames).toEqual([
    {
      containerId: SUBTREE_EDGE_IDS.folderX,
      eventType: "container.move",
      parentId: SUBTREE_EDGE_IDS.parentB,
      type: "container_mutation_created",
      updatedAt: "2026-01-01T00:00:11.000Z",
    },
  ]);
  harness.stop();
});

test("security 10: container_deleted fails closed if remembered move leaves empty ancestors", async () => {
  const harness = createSubtreeCoverageHarness({ clockStart: 1_000 });
  const oldParent = await harness.openWatcher("u-old-parent", "s-old-parent", [
    SUBTREE_EDGE_IDS.parentA,
  ]);

  // Remember a move to root (empty ancestors) for FOLDER_X.
  await recordPriorMove(harness, [oldParent], {
    ancestorIds: [],
    containerId: SUBTREE_EDGE_IDS.folderX,
    parentId: null,
    previousAncestorIds: [SUBTREE_EDGE_IDS.rootA, SUBTREE_EDGE_IDS.parentA],
    previousParentId: SUBTREE_EDGE_IDS.parentA,
    updatedAt: "2026-01-01T00:00:10.000Z",
  });
  await harness.publishEvent({
    ancestorIds: [SUBTREE_EDGE_IDS.rootA, SUBTREE_EDGE_IDS.parentA],
    containerId: SUBTREE_EDGE_IDS.folderX,
    parentId: SUBTREE_EDGE_IDS.parentA,
    type: "container_deleted",
  });

  expect(oldParent.frames).toEqual([]);
  harness.stop();
});
