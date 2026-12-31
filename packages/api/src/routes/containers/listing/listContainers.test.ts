import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containerSyncTombstones } from "@tearleads/api-shared/schema";
import { organizationIdForContainer } from "../../../../test/helpers/containers/containerManifests";
import { TEST_CONTACTS_SYSTEM_SLOT } from "../../../../test/helpers/containers/containerMutationRoutes";
import {
  readContainerParentLanePage,
  requestContainerParentLanes,
} from "../../../../test/helpers/containers/containerParentLaneQuery";
import { seedRootChildManifest } from "../../../../test/helpers/containers/laneFixtures";
import {
  loadRegisteredContainerRoots,
  rootWatermark,
} from "../../../../test/helpers/containers/listContainerRoots";
import { registeredUser } from "../../../../test/helpers/registerUser";

test("POST parent-lanes/query returns the manifest-backed root lane", async () => {
  const owner = await registeredUser();
  const roots = await loadRegisteredContainerRoots(owner);

  const response = await requestContainerParentLanes(owner.token, [
    { laneId: "root", parentId: null },
  ]);

  expect(response.status).toBe(200);
  const responseBody = await response.json();
  expect(
    responseBody.results.map((result: { laneId: string }) => result.laneId),
  ).toEqual(["root"]);
  const listedContainers = responseBody.results[0]?.page;
  expect(listedContainers).toEqual({
    hasMore: false,
    items: roots.map((root) =>
      expect.objectContaining({
        depth: 0,
        id: root.id,
        parentId: null,
        metadataAccessEpoch: 1,
        ...(root.systemSlot ? { systemSlot: root.systemSlot } : {}),
      }),
    ),
    nextWatermark: rootWatermark(roots.at(-1)),
    tombstones: [],
  });
  for (const item of listedContainers.items) {
    expect(item.metadataAccessStateHash).toEqual(expect.any(String));
    expect(item.metadataDocumentId).toEqual(expect.any(String));
  }
});

test("parent-lanes/query only returns containers readable through current manifests", async () => {
  const owner = await registeredUser();
  const otherUser = await registeredUser();
  const otherRoots = await loadRegisteredContainerRoots(otherUser);

  const response = await requestContainerParentLanes(otherUser.token, [
    { laneId: "root", parentId: null },
  ]);

  expect(response.status).toBe(200);
  const listedContainers = await readContainerParentLanePage(response, "root");
  expect(
    listedContainers.items.map((container: { id: string }) => container.id),
  ).toEqual(otherRoots.map((root) => root.id));
  expect(
    listedContainers.items.map((container: { id: string }) => container.id),
  ).not.toContain(owner.rootContainerId);
});

test("parent-lanes/query keeps root and child lane pages independent", async () => {
  const owner = await registeredUser();
  const roots = await loadRegisteredContainerRoots(owner);
  const { childContainerId, metadataDocumentId } = await seedRootChildManifest({
    owner,
    systemSlot: TEST_CONTACTS_SYSTEM_SLOT,
  });

  const response = await requestContainerParentLanes(owner.token, [
    { laneId: "root", parentId: null },
    { laneId: "root-children", parentId: owner.rootContainerId },
  ]);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(
    body.results.map((result: { laneId: string }) => result.laneId),
  ).toEqual(["root", "root-children"]);
  const rootLanePage = body.results[0]?.page;
  expect(
    rootLanePage.items.map((container: { id: string }) => container.id),
  ).toEqual(roots.map((root) => root.id));

  expect(body.results[1]?.page).toEqual(
    expect.objectContaining({
      items: [
        expect.objectContaining({
          depth: 1,
          systemSlot: TEST_CONTACTS_SYSTEM_SLOT,
          id: childContainerId,
          metadataDocumentId,
          parentId: owner.rootContainerId,
        }),
      ],
    }),
  );
});

test("root parent lane includes directly granted non-root containers", async () => {
  const owner = await registeredUser();
  const recipient = await registeredUser();
  const { childContainerId, metadataDocumentId } = await seedRootChildManifest({
    directGrants: [
      {
        accessLevel: "read",
        subjectId: recipient.userId,
        subjectType: "user",
      },
    ],
    owner,
  });

  const response = await requestContainerParentLanes(recipient.token, [
    { laneId: "root", parentId: null },
  ]);
  expect(response.status).toBe(200);
  const body = await readContainerParentLanePage(response, "root");
  expect(
    body.items.map((container: { id: string }) => container.id),
  ).not.toContain(owner.rootContainerId);
  expect(body).toEqual(
    expect.objectContaining({
      items: expect.arrayContaining([
        expect.objectContaining({
          depth: 1,
          id: childContainerId,
          metadataDocumentId,
          parentId: owner.rootContainerId,
        }),
      ]),
    }),
  );
});

test("parent-lanes/query keeps root and child tombstones scoped per result", async () => {
  const owner = await registeredUser();
  const organizationId = await organizationIdForContainer(
    owner.rootContainerId,
  );

  const tombstoneContainerId = crypto.randomUUID();
  const parentOnlyTombstoneContainerId = crypto.randomUUID();
  await db.insert(containerSyncTombstones).values([
    {
      containerId: tombstoneContainerId,
      depth: 1,
      organizationId,
      parentId: owner.rootContainerId,
      reason: "access_revoked",
      rootDiscoveryVisible: true,
      updatedAt: new Date("2026-05-05T00:00:01.000Z"),
      userId: owner.userId,
    },
    {
      containerId: parentOnlyTombstoneContainerId,
      depth: 1,
      organizationId,
      parentId: owner.rootContainerId,
      reason: "access_revoked",
      rootDiscoveryVisible: false,
      updatedAt: new Date("2026-05-05T00:00:02.000Z"),
      userId: owner.userId,
    },
  ]);

  const response = await requestContainerParentLanes(owner.token, [
    { laneId: "root", parentId: null },
    { laneId: "root-children", parentId: owner.rootContainerId },
  ]);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(
    body.results.map((result: { laneId: string }) => result.laneId),
  ).toEqual(["root", "root-children"]);
  const rootOnlyTombstone = {
    containerId: tombstoneContainerId,
    depth: 1,
    parentId: owner.rootContainerId,
    reason: "access_revoked",
    updatedAt: "2026-05-05T00:00:01.000Z",
  };
  const parentOnlyTombstone = {
    containerId: parentOnlyTombstoneContainerId,
    depth: 1,
    parentId: owner.rootContainerId,
    reason: "access_revoked",
    updatedAt: "2026-05-05T00:00:02.000Z",
  };

  const rootLaneBody = body.results[0]?.page;
  expect(rootLaneBody.tombstones).toContainEqual(rootOnlyTombstone);
  expect(rootLaneBody.tombstones).not.toContainEqual(parentOnlyTombstone);

  const parentLaneBody = body.results[1]?.page;
  expect(parentLaneBody.tombstones).toContainEqual(rootOnlyTombstone);
  expect(parentLaneBody.tombstones).toContainEqual(parentOnlyTombstone);
});
