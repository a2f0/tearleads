import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { accessManifestHeads, containers } from "@tearleads/api-shared/schema";
import type { ContainerCreateAccessEventBody } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { ListContainersResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { storeChildContainerAccessManifest } from "../containerManifests";
import {
  firstContainerTombstone,
  readSingleContainerParentLane,
} from "../containerParentLaneQuery";
import { expectedDiscoveryId } from "../discoveryTimestamp";

type LaneWatermark = { readonly id: string; readonly updatedAt: string } | null;

async function loadRootContainerHead(rootContainerId: string) {
  const [rootContainer] = await db
    .select({ organizationId: containers.organizationId })
    .from(containers)
    .where(eq(containers.id, rootContainerId))
    .limit(1);
  const [rootHead] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(eq(accessManifestHeads.objectId, rootContainerId))
    .limit(1);
  if (!rootContainer || !rootHead) {
    throw new Error("Expected registered root container");
  }
  return {
    manifestHash: rootHead.manifestHash,
    organizationId: rootContainer.organizationId,
  };
}

/** Inserts a depth-1 child container row under `owner`'s root and stores its signed manifest. */
export async function seedRootChildManifest(input: {
  readonly directGrants?:
    | ContainerCreateAccessEventBody["directGrants"]
    | undefined;
  readonly owner: TestUser;
  readonly referencedUserDeviceHeads?:
    | ContainerCreateAccessEventBody["referencedUserDeviceHeads"]
    | undefined;
  readonly systemSlot?: string | null | undefined;
}) {
  const { manifestHash, organizationId } = await loadRootContainerHead(
    input.owner.rootContainerId,
  );
  const childContainerId = crypto.randomUUID();
  const metadataDocumentId = crypto.randomUUID();
  const directGrants = input.directGrants ?? [];
  const referencedUserDeviceHeads =
    input.referencedUserDeviceHeads ??
    directGrants
      .filter((grant) => grant.subjectType === "user")
      .map((grant) => ({
        userId: grant.subjectId,
        userDeviceStateHash: "0".repeat(64),
        userKeyEpoch: 1,
        keyFingerprint: "1".repeat(64),
      }));

  await db.insert(containers).values({
    ...(input.systemSlot === undefined ? {} : { systemSlot: input.systemSlot }),
    depth: 1,
    id: childContainerId,
    organizationId,
    parentId: input.owner.rootContainerId,
  });
  await storeChildContainerAccessManifest({
    childContainerId,
    dependencyManifestHashes: [manifestHash],
    directGrants,
    metadataDocumentId,
    organizationId,
    owner: input.owner,
    parentContainerId: input.owner.rootContainerId,
    parentManifestHash: manifestHash,
    referencedUserDeviceHeads,
    ...(input.systemSlot === undefined ? {} : { systemSlot: input.systemSlot }),
  });

  return { childContainerId, metadataDocumentId, organizationId };
}

/** Reads a single parent lane and asserts it includes `containerId` with a discovery watermark. */
export async function expectLaneBaselineContains(input: {
  readonly containerId: string;
  readonly parentId?: string | null | undefined;
  readonly token: string;
}): Promise<ListContainersResponse> {
  const page = await readSingleContainerParentLane({
    ...(input.parentId === undefined ? {} : { parentId: input.parentId }),
    token: input.token,
  });
  expect(page.items.map((container) => container.id)).toContain(
    input.containerId,
  );
  expect(page.nextWatermark).toEqual({
    id: expectedDiscoveryId(),
    updatedAt: expect.any(String),
  });
  return page;
}

/** Reads a single parent lane delta and asserts one container tombstone and absence from `items`. */
export async function expectSingleContainerTombstoneDelta(input: {
  readonly containerId: string;
  readonly depth: number;
  readonly laneParentId?: string | null | undefined;
  readonly reason: "access_revoked" | "deleted";
  readonly token: string;
  readonly tombstoneParentId: string;
  readonly watermark: LaneWatermark;
}): Promise<ListContainersResponse> {
  const delta = await readSingleContainerParentLane({
    ...(input.laneParentId === undefined
      ? {}
      : { parentId: input.laneParentId }),
    token: input.token,
    watermark: input.watermark,
  });
  expect(delta.items.map((container) => container.id)).not.toContain(
    input.containerId,
  );
  expect(delta.tombstones).toEqual([
    {
      containerId: input.containerId,
      depth: input.depth,
      parentId: input.tombstoneParentId,
      reason: input.reason,
      updatedAt: expect.any(String),
    },
  ]);
  return delta;
}

export function expectWatermarkMatchesFirstTombstone(
  delta: ListContainersResponse,
): void {
  expect(delta.nextWatermark).toEqual({
    id: expectedDiscoveryId(),
    updatedAt: firstContainerTombstone(delta).updatedAt,
  });
}
