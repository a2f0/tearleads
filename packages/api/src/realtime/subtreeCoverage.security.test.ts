import { expect, test } from "bun:test";
import {
  createSubtreeCoverageHarness,
  SUBTREE_IDS,
} from "../../test/helpers/realtime/subtreeCoverageFixtures";

function moveFolderXFromParentAToRootB(
  harness: ReturnType<typeof createSubtreeCoverageHarness>,
) {
  return harness.publishMove({
    ancestorIds: [SUBTREE_IDS.rootB],
    containerId: SUBTREE_IDS.folderX,
    parentId: SUBTREE_IDS.rootB,
    previousAncestorIds: [SUBTREE_IDS.rootA, SUBTREE_IDS.parentA],
    previousParentId: SUBTREE_IDS.parentA,
    updatedAt: SUBTREE_IDS.now,
  });
}

test("security 1: hint after move out of coverage does not reach old root socket", async () => {
  const harness = createSubtreeCoverageHarness();
  const [oldWatcher, newWatcher] = await harness.openWatchers([
    ["old", [SUBTREE_IDS.rootA]],
    ["new", [SUBTREE_IDS.rootB]],
  ]);

  // Move FOLDER_X from [ROOT_A, PARENT_A] -> [ROOT_B].
  await moveFolderXFromParentAToRootB(harness);
  expect(oldWatcher.frames).toEqual([
    { containerIds: [SUBTREE_IDS.parentA], type: "container_children_changed" },
  ]);
  expect(newWatcher.frames).toEqual([
    {
      containerId: SUBTREE_IDS.folderX,
      eventType: "container.move",
      parentId: SUBTREE_IDS.rootB,
      type: "container_mutation_created",
      updatedAt: SUBTREE_IDS.now,
    },
  ]);
  harness.clearFrames(oldWatcher, newWatcher);

  // Subsequent document update under DESCENDANT_D at the new path.
  await harness.publishDocumentUpdate({
    containerIds: [SUBTREE_IDS.descendantD],
    containerPaths: {
      [SUBTREE_IDS.descendantD]: [
        SUBTREE_IDS.rootB,
        SUBTREE_IDS.folderX,
        SUBTREE_IDS.descendantD,
      ],
    },
    documentId: SUBTREE_IDS.doc1,
    updateIds: ["u-1"],
  });
  expect(oldWatcher.frames).toEqual([]);
  expect(newWatcher.frames).toEqual([
    {
      containerIds: [SUBTREE_IDS.descendantD],
      documentId: SUBTREE_IDS.doc1,
      type: "document_update_created",
      updateIds: ["u-1"],
    },
  ]);
  harness.stop();
});

test("security 2: stale-path hint arriving after move is blocked from old root and old parent", async () => {
  const harness = createSubtreeCoverageHarness({ clockStart: 1_000 });
  const [oldRoot, oldParent, newRoot] = await harness.openWatchers([
    ["old-root", [SUBTREE_IDS.rootA]],
    ["old-parent", [SUBTREE_IDS.parentA]],
    ["new-root", [SUBTREE_IDS.rootB]],
  ]);

  // Move FOLDER_X out of [ROOT_A, PARENT_A] to [ROOT_B].
  await moveFolderXFromParentAToRootB(harness);
  harness.clearFrames(oldRoot, oldParent, newRoot);

  harness.advanceClock(5_000);
  // Stale document hint for DESCENDANT_D carrying pre-move path [ROOT_A, PARENT_A, FOLDER_X, DESCENDANT_D].
  await harness.publishDocumentUpdate({
    containerIds: [SUBTREE_IDS.descendantD],
    containerPaths: {
      [SUBTREE_IDS.descendantD]: [
        SUBTREE_IDS.rootA,
        SUBTREE_IDS.parentA,
        SUBTREE_IDS.folderX,
        SUBTREE_IDS.descendantD,
      ],
    },
    documentId: SUBTREE_IDS.doc1,
    updateIds: ["u-stale"],
  });
  // Stale container mutation for FOLDER_X carrying pre-move parentId & ancestorIds.
  await harness.publishEvent({
    ancestorIds: [SUBTREE_IDS.rootA, SUBTREE_IDS.parentA],
    containerId: SUBTREE_IDS.folderX,
    eventType: "container.rekey",
    parentId: SUBTREE_IDS.parentA,
    type: "container_mutation_created",
    updatedAt: "2026-01-01T00:00:09.000Z",
  });

  expect(oldRoot.frames).toEqual([]);
  expect(oldParent.frames).toEqual([]);
  expect(newRoot.frames).toEqual([
    {
      containerIds: [SUBTREE_IDS.descendantD],
      documentId: SUBTREE_IDS.doc1,
      type: "document_update_created",
      updateIds: ["u-stale"],
    },
    {
      containerId: SUBTREE_IDS.folderX,
      eventType: "container.rekey",
      parentId: SUBTREE_IDS.rootB,
      type: "container_mutation_created",
      updatedAt: "2026-01-01T00:00:09.000Z",
    },
  ]);
  harness.stop();
});

test("security 3: hint after root grant revocation is not delivered to revoked socket", async () => {
  const harness = createSubtreeCoverageHarness({
    authorizeContainerAccess: async (_userId, ids) =>
      ids.map((id) => ({
        containerId: id,
        pathContainerIds: [SUBTREE_IDS.rootA, id],
        principalKeys: [],
      })),
  });
  const watcher = await harness.openWatcher("user-revoked", "sess-revoked", [
    SUBTREE_IDS.parentA,
  ]);

  await harness.publishEvent({
    containerId: SUBTREE_IDS.rootA,
    type: "access_changed",
  });
  expect(watcher.frames).toEqual([
    { containerIds: [SUBTREE_IDS.parentA], type: "resync_required" },
  ]);
  harness.clearFrames(watcher);

  await harness.publishDocumentUpdate({
    containerIds: [SUBTREE_IDS.descendantD],
    containerPaths: {
      [SUBTREE_IDS.descendantD]: [
        SUBTREE_IDS.rootA,
        SUBTREE_IDS.parentA,
        SUBTREE_IDS.descendantD,
      ],
    },
    documentId: SUBTREE_IDS.doc1,
    updateIds: ["u-after-revoke"],
  });
  expect(watcher.frames).toEqual([]);
  harness.stop();
});

test("security 4: hint to socket whose root proof aged out is not delivered", async () => {
  let clock = 1_000;
  const timers: Array<{ readonly run: () => void; readonly at: number }> = [];
  const harness = createSubtreeCoverageHarness({
    revalidation: {
      intervalMs: 1_000,
      maxProofAgeMs: 3_000,
      now: () => clock,
      random: () => 0,
      schedule: (run, delayMs) => {
        const entry = { at: clock + delayMs, run };
        timers.push(entry);
        return () => {
          const index = timers.indexOf(entry);
          if (index >= 0) timers.splice(index, 1);
        };
      },
    },
  });
  const watcher = await harness.openWatcher(
    "user-stale-proof",
    "sess-stale-proof",
    [SUBTREE_IDS.rootA],
  );

  // Advance wall clock past maxProofAgeMs and fire due proof deadline timers.
  clock += 3_500;
  for (const timer of [...timers].filter((entry) => entry.at <= clock)) {
    timer.run();
  }
  expect(watcher.frames).toContainEqual({
    containerIds: [SUBTREE_IDS.rootA],
    type: "resync_required",
  });
  harness.clearFrames(watcher);

  await harness.publishDocumentUpdate({
    containerIds: [SUBTREE_IDS.descendantD],
    containerPaths: {
      [SUBTREE_IDS.descendantD]: [SUBTREE_IDS.rootA, SUBTREE_IDS.descendantD],
    },
    documentId: SUBTREE_IDS.doc1,
    updateIds: ["u-after-expiry"],
  });
  expect(watcher.frames).toEqual([]);
  harness.stop();
});

test("security 5: event with no path fails closed to direct holds only", async () => {
  const harness = createSubtreeCoverageHarness();
  const [rootOnly, directHolder] = await harness.openWatchers([
    ["root", [SUBTREE_IDS.rootA]],
    ["direct", [SUBTREE_IDS.descendantD]],
  ]);

  // Document hint without `containerPaths`.
  await harness.publishDocumentUpdate({
    containerIds: [SUBTREE_IDS.descendantD],
    documentId: SUBTREE_IDS.doc1,
    updateIds: ["u-no-path"],
  });
  // Container mutation without `ancestorIds`.
  await harness.publishEvent({
    containerId: SUBTREE_IDS.descendantD,
    eventType: "container.rekey",
    parentId: SUBTREE_IDS.folderX,
    type: "container_mutation_created",
    updatedAt: SUBTREE_IDS.now,
  });

  expect(rootOnly.frames).toEqual([]);
  expect(directHolder.frames).toEqual([
    {
      containerIds: [SUBTREE_IDS.descendantD],
      documentId: SUBTREE_IDS.doc1,
      type: "document_update_created",
      updateIds: ["u-no-path"],
    },
    {
      containerId: SUBTREE_IDS.descendantD,
      eventType: "container.rekey",
      type: "container_mutation_created",
      updatedAt: SUBTREE_IDS.now,
    },
  ]);
  harness.stop();
});

test("security 6: nested directly granted folder stays covered after its parent moves out of outer root", async () => {
  let parentMovedOut = false;
  const harness = createSubtreeCoverageHarness({
    authorizeContainerAccess: async (_userId, ids) =>
      ids.map((id) => ({
        containerId: id,
        pathContainerIds:
          id === SUBTREE_IDS.directG
            ? parentMovedOut
              ? [SUBTREE_IDS.rootB, SUBTREE_IDS.folderX, SUBTREE_IDS.directG]
              : [SUBTREE_IDS.rootA, SUBTREE_IDS.folderX, SUBTREE_IDS.directG]
            : [id],
        principalKeys: [],
      })),
  });
  // Client declares both outer root ROOT_A and nested directly granted root DIRECT_G.
  const watcher = await harness.openWatcher("user-nested", "sess-nested", [
    SUBTREE_IDS.rootA,
    SUBTREE_IDS.directG,
  ]);

  // FOLDER_X (parent of DIRECT_G) moves from ROOT_A to ROOT_B.
  // access_changed(FOLDER_X) evicts DIRECT_G (whose proof path cited FOLDER_X),
  // leaving ROOT_A intact; client re-declares [ROOT_A, DIRECT_G] cleanly.
  parentMovedOut = true;
  await harness.publishEvent({
    containerId: SUBTREE_IDS.folderX,
    type: "access_changed",
  });
  await harness.publishMove({
    ancestorIds: [SUBTREE_IDS.rootB],
    containerId: SUBTREE_IDS.folderX,
    parentId: SUBTREE_IDS.rootB,
    previousAncestorIds: [SUBTREE_IDS.rootA],
    previousParentId: SUBTREE_IDS.rootA,
    updatedAt: SUBTREE_IDS.now,
  });
  expect(watcher.frames).toEqual([
    { containerIds: [SUBTREE_IDS.directG], type: "resync_required" },
    { containerIds: [SUBTREE_IDS.rootA], type: "container_children_changed" },
  ]);
  harness.clearFrames(watcher);

  // Client re-declares after resync_required; DIRECT_G re-authorizes at new path.
  await harness.declareRoots(watcher.ws, [
    SUBTREE_IDS.rootA,
    SUBTREE_IDS.directG,
  ]);
  harness.clearFrames(watcher);

  // Descendant under DIRECT_G is STILL covered through DIRECT_G without learning ROOT_B or FOLDER_X.
  await harness.publishDocumentUpdate({
    containerIds: [SUBTREE_IDS.descendantD],
    containerPaths: {
      [SUBTREE_IDS.descendantD]: [
        SUBTREE_IDS.rootB,
        SUBTREE_IDS.folderX,
        SUBTREE_IDS.directG,
        SUBTREE_IDS.descendantD,
      ],
    },
    documentId: SUBTREE_IDS.doc1,
    updateIds: ["u-nested-ok"],
  });
  expect(watcher.frames).toEqual([
    {
      containerIds: [SUBTREE_IDS.descendantD],
      documentId: SUBTREE_IDS.doc1,
      type: "document_update_created",
      updateIds: ["u-nested-ok"],
    },
  ]);
  // Verify server-only routing metadata never leaks onto the socket.
  expect(watcher.frames[0]).not.toHaveProperty("containerPaths");
  expect(watcher.frames[0]).not.toHaveProperty("origin");
  harness.stop();
});

test("container_deleted delivers container_children_changed to ancestor root without revealing parent to evicted child holder", async () => {
  const harness = createSubtreeCoverageHarness({
    authorizeContainerAccess: async (_userId, ids) =>
      ids.map((id) => ({
        containerId: id,
        pathContainerIds:
          id === SUBTREE_IDS.folderX
            ? [SUBTREE_IDS.rootA, SUBTREE_IDS.parentA, SUBTREE_IDS.folderX]
            : [id],
        principalKeys: [],
      })),
  });
  const [rootWatcher, childOnlyWatcher] = await harness.openWatchers([
    ["root", [SUBTREE_IDS.rootA]],
    ["child", [SUBTREE_IDS.folderX]],
  ]);

  await harness.publishEvent({
    containerId: SUBTREE_IDS.folderX,
    type: "access_changed",
  });
  await harness.publishEvent({
    ancestorIds: [SUBTREE_IDS.rootA, SUBTREE_IDS.parentA],
    containerId: SUBTREE_IDS.folderX,
    parentId: SUBTREE_IDS.parentA,
    type: "container_deleted",
  });

  expect(rootWatcher.frames).toEqual([
    { containerIds: [SUBTREE_IDS.parentA], type: "container_children_changed" },
  ]);
  expect(childOnlyWatcher.frames).toEqual([
    { containerIds: [SUBTREE_IDS.folderX], type: "resync_required" },
  ]);
  harness.stop();
});
