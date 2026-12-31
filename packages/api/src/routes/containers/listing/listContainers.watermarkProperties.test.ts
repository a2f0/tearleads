import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  containerSyncTombstones,
  containers,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq, inArray } from "drizzle-orm";
import { storeChildContainerAccessManifest } from "../../../../test/helpers/containers/containerManifests";
import {
  readContainerParentLanePage,
  requestContainerParentLanes,
} from "../../../../test/helpers/containers/containerParentLaneQuery";
import {
  discoveryTimestampValue,
  fixtureDiscoveryOrder,
} from "../../../../test/helpers/discoveryTimestamp";
import {
  expectWatermarksExhaustChanges,
  mixedDiscoveryChanges,
} from "../../../../test/helpers/discoveryWatermarkProperties";
import { registerAndAuthenticateWithOrganization } from "../../../../test/helpers/registerUser";

const CHANGES = mixedDiscoveryChanges("10000000");

test("container discovery watermarks exhaust every mixed change exactly once", async () => {
  const owner = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(owner);
  const [rootHead] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(eq(accessManifestHeads.objectId, owner.rootContainerId))
    .limit(1);
  if (!rootHead) throw new Error("Expected registered root container");

  for (const change of CHANGES.toReversed()) {
    if (change.kind === "tombstone") continue;
    await db.insert(containers).values({
      depth: 1,
      id: change.id,
      organizationId,
      parentId: owner.rootContainerId,
      updatedAt: discoveryTimestampValue(change.updatedAt),
    });
    await storeChildContainerAccessManifest({
      childContainerId: change.id,
      dependencyManifestHashes: [rootHead.manifestHash],
      metadataDocumentId: crypto.randomUUID(),
      organizationId,
      owner,
      parentContainerId: owner.rootContainerId,
      parentManifestHash: rootHead.manifestHash,
    });
  }
  await db.insert(containerSyncTombstones).values(
    CHANGES.toReversed()
      .filter((change) => change.kind === "tombstone")
      .map((change) => ({
        containerId: change.id,
        depth: 1,
        organizationId,
        parentId: owner.rootContainerId,
        reason: "deleted" as const,
        updatedAt: discoveryTimestampValue(change.updatedAt),
        userId: owner.userId,
      })),
  );
  const ids = CHANGES.map((change) => change.id);
  await db
    .update(containers)
    .set({ discoveryOrder: fixtureDiscoveryOrder(containers.updatedAt) })
    .where(inArray(containers.id, ids));
  await db
    .update(containerSyncTombstones)
    .set({
      discoveryOrder: fixtureDiscoveryOrder(containerSyncTombstones.updatedAt),
    })
    .where(inArray(containerSyncTombstones.containerId, ids));

  const laneId = "watermark-properties";
  await expectWatermarksExhaustChanges({
    changes: CHANGES,
    requestPage: async (limit, watermark) => {
      const response = await requestContainerParentLanes(owner.token, [
        { laneId, limit, parentId: owner.rootContainerId, watermark },
      ]);
      expect(response.status).toBe(200);
      const page = await readContainerParentLanePage(response, laneId);
      return {
        changes: [
          ...page.items,
          ...page.tombstones.map((tombstone) => ({
            id: tombstone.containerId,
            updatedAt: tombstone.updatedAt,
          })),
        ],
        hasMore: page.hasMore,
        nextWatermark: page.nextWatermark,
      };
    },
  });
});
