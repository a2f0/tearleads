import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerSyncTombstones,
  containers,
} from "@tearleads/api-shared/schema";
import { eq, inArray } from "drizzle-orm";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  createChild,
  shareWithUser,
  test,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import {
  requestSingleContainerParentLane as listContainersForUser,
  readContainerParentLanePage as readLanePage,
} from "../../../../test/helpers/containers/containerParentLaneQuery";
import { arrangeOwnerRoot } from "../../../../test/helpers/containers/createFixtures";
import {
  expectLaneBaselineContains,
  expectSingleContainerTombstoneDelta,
  expectWatermarkMatchesFirstTombstone,
} from "../../../../test/helpers/containers/laneFixtures";
import {
  createChildUnder,
  moveContainer,
  postContainerMove,
} from "../../../../test/helpers/containers/mutationFixtures";

test("POST /containers/:containerId/move validates destination manifest heads", async () => {
  const { child: source, owner, recipient, root } = await arrangeRootChild();
  const grandchild = await createChildUnder({
    ancestors: [root.bundle],
    parent: source,
    signer: owner,
  });
  const destination = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const preMoveUpdatedAt = new Date("2026-05-05T00:00:00.000Z");
  await db
    .update(containers)
    .set({ updatedAt: preMoveUpdatedAt })
    .where(
      inArray(containers.id, [source.containerId, grandchild.containerId]),
    );

  const updatedDestination = await shareWithUser({
    ancestors: [root.bundle],
    head: destination,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  });

  const { response: staleResponse } = await postContainerMove({
    destinationAncestors: [root.bundle],
    destinationParent: destination,
    head: source,
    previousAncestors: [root.bundle],
    signer: owner,
  });
  expect(staleResponse.status).toBe(409);

  const moved = await moveContainer({
    destinationAncestors: [root.bundle],
    destinationParent: updatedDestination,
    head: source,
    previousAncestors: [root.bundle],
    signer: owner,
  });

  expect(moved.parentId).toBe(destination.containerId);
  expect(moved.containerKek.parentContainerKeyEpochId).toBe(
    updatedDestination.containerKek.containerKeyEpochId,
  );

  const movedRows = await db
    .select({
      depth: containers.depth,
      id: containers.id,
      parentId: containers.parentId,
      updatedAt: containers.updatedAt,
    })
    .from(containers)
    .where(
      inArray(containers.id, [
        destination.containerId,
        source.containerId,
        grandchild.containerId,
      ]),
    );
  const movedRowsById = new Map(movedRows.map((row) => [row.id, row]));
  expect(movedRowsById.get(destination.containerId)).toMatchObject({
    depth: 1,
    parentId: root.kekState.containerId,
  });
  expect(movedRowsById.get(source.containerId)).toMatchObject({
    depth: 2,
    parentId: destination.containerId,
  });
  expect(movedRowsById.get(grandchild.containerId)).toMatchObject({
    depth: 3,
    parentId: source.containerId,
  });

  const movedSourceUpdatedAt = movedRowsById
    .get(source.containerId)
    ?.updatedAt.toISOString();
  const movedGrandchildUpdatedAt = movedRowsById
    .get(grandchild.containerId)
    ?.updatedAt.toISOString();
  expect(movedSourceUpdatedAt).toBe(movedGrandchildUpdatedAt);
  expect(movedSourceUpdatedAt).not.toBe(preMoveUpdatedAt.toISOString());
});

test("POST /containers/:containerId/move relocates a folder into a system (Trash) container and back out", async () => {
  // The client "Move to Trash" folder action is a container move whose
  // destination is the Trash system container. The move workflow only guards the
  // MOVED container's system slot (a system container itself cannot be moved); it
  // deliberately does NOT guard the destination's slot, so a normal folder can be
  // re-parented under Trash. This locks that in — a destination-slot guard would
  // silently break folder trashing — and confirms the round trip (restore) works.
  const { owner, root } = await arrangeOwnerRoot();
  const trash = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  // Stamp the destination as a system container. The slot is a server-opaque
  // column, not part of the signed manifest, so the move request built against
  // trash's manifest stays valid.
  const trashSystemSlot = "sys_v1_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  await db
    .update(containers)
    .set({ systemSlot: trashSystemSlot })
    .where(eq(containers.id, trash.containerId));
  const folder = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const restoreTarget = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  const trashBundle = accessManifestFromResponse(trash);

  const trashed = await moveContainer({
    destinationAncestors: [root.bundle],
    destinationParent: trash,
    head: folder,
    previousAncestors: [root.bundle],
    signer: owner,
  });
  expect(trashed.parentId).toBe(trash.containerId);

  const [trashedRow] = await db
    .select({ depth: containers.depth, parentId: containers.parentId })
    .from(containers)
    .where(eq(containers.id, folder.containerId));
  expect(trashedRow).toMatchObject({ depth: 2, parentId: trash.containerId });

  // Restore: move the trashed folder back out to a normal folder. Content under a
  // system container is not pinned there, so the same move endpoint pulls it back.
  const restored = await moveContainer({
    destinationAncestors: [root.bundle],
    destinationParent: restoreTarget,
    head: trashed,
    previousAncestors: [root.bundle, trashBundle],
    signer: owner,
  });
  expect(restored.parentId).toBe(restoreTarget.containerId);
});

test("POST /containers/:containerId/move emits tombstones when inherited access is lost", async () => {
  const { child: oldParent, owner, recipient, root } = await arrangeRootChild();
  const sharedOldParent = await shareWithUser({
    ancestors: [root.bundle],
    head: oldParent,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  });
  const sharedOldParentBundle = accessManifestFromResponse(sharedOldParent);
  const source = await createChildUnder({
    ancestors: [root.bundle],
    parent: sharedOldParent,
    signer: owner,
  });
  const destination = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const formerChild = await createChildUnder({
    ancestors: [root.bundle, sharedOldParentBundle],
    parent: source,
    signer: owner,
  });

  const recipientBaseline = await expectLaneBaselineContains({
    containerId: source.containerId,
    parentId: oldParent.containerId,
    token: recipient.token,
  });

  const movedAway = await moveContainer({
    destinationAncestors: [root.bundle],
    destinationParent: destination,
    head: source,
    previousAncestors: [root.bundle, sharedOldParentBundle],
    signer: owner,
  });

  const recipientDelta = await expectSingleContainerTombstoneDelta({
    containerId: source.containerId,
    depth: 2,
    laneParentId: oldParent.containerId,
    reason: "access_revoked",
    token: recipient.token,
    tombstoneParentId: oldParent.containerId,
    watermark: recipientBaseline.nextWatermark,
  });
  expectWatermarkMatchesFirstTombstone(recipientDelta);

  const [historicalRemoval] = await db
    .select()
    .from(containerSyncTombstones)
    .where(eq(containerSyncTombstones.containerId, source.containerId));
  if (!historicalRemoval) throw new Error("Expected the loss to be recorded");
  const destinationBundle = accessManifestFromResponse(destination);
  const movedBundle = accessManifestFromResponse(movedAway);
  await moveContainer({
    destinationAncestors: [root.bundle],
    destinationParent: destination,
    head: formerChild,
    previousAncestors: [root.bundle, destinationBundle, movedBundle],
    signer: owner,
  });
  await moveContainer({
    destinationAncestors: [root.bundle],
    destinationParent: sharedOldParent,
    head: movedAway,
    previousAncestors: [root.bundle, destinationBundle],
    signer: owner,
  });
  expect(
    await db
      .select()
      .from(containerSyncTombstones)
      .where(eq(containerSyncTombstones.id, historicalRemoval.id)),
  ).toHaveLength(1);
  // Test the same restored live folder with an old device's later-clock hint.
  await db
    .update(containerSyncTombstones)
    .set({ updatedAt: new Date("2099-01-01") })
    .where(eq(containerSyncTombstones.id, historicalRemoval.id));
  const restored = await readLanePage(
    await listContainersForUser({
      parentId: oldParent.containerId,
      token: recipient.token,
      limit: 1,
      watermark: recipientBaseline.nextWatermark,
    }),
  );
  expect(restored.items).toEqual([
    expect.objectContaining({
      id: source.containerId,
      restorationId: expect.stringMatching(/^[a-f0-9]{64}$/u),
    }),
  ]);
  // An ordinary edit republishes the folder, while the access loss retains
  // the same identity. A later loss of the same folder gets a new identity.
  const readRestoration = async () =>
    (
      await readLanePage(
        await listContainersForUser({
          parentId: oldParent.containerId,
          token: recipient.token,
        }),
      )
    ).items.find((row) => row.id === source.containerId)?.restorationId;
  await db
    .update(containers)
    .set({ updatedAt: new Date("2099-02-01") })
    .where(eq(containers.id, source.containerId));
  expect(await readRestoration()).toBe(restored.items[0]?.restorationId);
  await db
    .update(containerSyncTombstones)
    .set({ updatedAt: new Date("2099-02-02") })
    .where(eq(containerSyncTombstones.id, historicalRemoval.id));
  const nextLoss = await readRestoration();
  expect(nextLoss).toMatch(/^[a-f0-9]{64}$/u);
  expect(nextLoss).not.toBe(restored.items[0]?.restorationId);
  const children = await readLanePage(
    await listContainersForUser({
      parentId: source.containerId,
      token: recipient.token,
    }),
  );
  expect(children.items.map((row) => row.id)).not.toContain(
    formerChild.containerId,
  );
  expect(restored.tombstones).toEqual([]);
  expect(restored.hasMore).toBe(false);
});
