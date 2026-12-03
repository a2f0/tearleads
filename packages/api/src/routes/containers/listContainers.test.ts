import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  containerSyncTombstones,
  containers,
} from "@tearleads/api-shared/schema";
import {
  type AccessEvent,
  type ContainerAccessManifestState,
  type ContainerCreateAccessEventBody,
  computeAccessEventBodyHash,
  computeAccessEventHash,
  computeAccessManifestHash,
  deriveContainerAccessManifest,
  type KeyingCanonicalJson,
  signAccessEvent,
  type UnsignedAccessEvent,
  type VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  readContainerParentLanePage,
  requestContainerParentLanes,
} from "../../../test/helpers/containerParentLaneQuery";
import {
  loadRegisteredContainerRoots,
  rootWatermark,
} from "../../../test/helpers/listContainerRoots";
import { registerUser } from "../../../test/helpers/registerUser";
import { storeVerifiedAccessManifest } from "../../access/write/accessManifestStore";

const AT = "2026-05-05T00:00:00.000Z";
const CONTACTS_SLOT = "sys_v1_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

async function signContainerEvent(input: {
  body: ContainerCreateAccessEventBody;
  containerId: string;
  organizationId: string;
  signerKeyFingerprint: string;
  signerPrivateKey: Uint8Array;
  signerUserId: string;
}): Promise<{ event: AccessEvent; eventHash: string }> {
  const unsigned: UnsignedAccessEvent = {
    version: 1,
    eventId: crypto.randomUUID(),
    eventType: "container.create",
    objectKind: "container",
    objectId: input.containerId,
    organizationId: input.organizationId,
    previousManifestHash: null,
    dependencyManifestHashes: [input.body.parentManifestHash as string],
    bodyHash: await computeAccessEventBodyHash(
      input.body as unknown as KeyingCanonicalJson,
    ),
    signerUserId: input.signerUserId,
    signerDeviceId: `signing-key:${input.signerKeyFingerprint}`,
    signerKeyFingerprint: input.signerKeyFingerprint,
    signedAt: AT,
  };
  const event = await signAccessEvent(unsigned, input.signerPrivateKey);

  return {
    event,
    eventHash: await computeAccessEventHash(event),
  };
}

async function storeChildContainerAccessManifest(input: {
  childContainerId: string;
  directGrants?: ContainerCreateAccessEventBody["directGrants"];
  metadataDocumentId: string;
  organizationId: string;
  owner: ReturnType<typeof createTestUser>;
  parentContainerId: string;
  parentManifestHash: string;
}) {
  const containerKeyEpochId = crypto.randomUUID();
  const directGrants = input.directGrants ?? [];
  const referencedUserDeviceHeads = directGrants
    .filter((grant) => grant.subjectType === "user")
    .map((grant) => ({
      userId: grant.subjectId,
      userDeviceStateHash: "0".repeat(64),
      userKeyEpoch: 1,
      keyFingerprint: "1".repeat(64),
    }));
  const body: ContainerCreateAccessEventBody = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    systemSlot: null,
    eventType: "container.create",
    parentContainerId: input.parentContainerId,
    parentManifestHash: input.parentManifestHash,
    metadataDocumentId: input.metadataDocumentId,
    containerKeyEpochId,
    directGrants,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads,
  };
  const { event, eventHash } = await signContainerEvent({
    body,
    containerId: input.childContainerId,
    organizationId: input.organizationId,
    signerKeyFingerprint: input.owner.fingerprint,
    signerPrivateKey: input.owner.signing.signingPrivateKey,
    signerUserId: input.owner.userId,
  });
  const state: ContainerAccessManifestState = {
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    systemSlot: null,
    version: 1,
    containerId: input.childContainerId,
    organizationId: input.organizationId,
    epoch: 1,
    previousManifestHash: null,
    eventHash,
    parentContainerId: input.parentContainerId,
    parentManifestHash: input.parentManifestHash,
    metadataDocumentId: input.metadataDocumentId,
    containerKeyEpochId,
    directGrants: body.directGrants,
    referencedPrincipalHeads: body.referencedPrincipalHeads,
    referencedUserDeviceHeads: body.referencedUserDeviceHeads,
  };
  const manifest = await deriveContainerAccessManifest(state);
  const manifestHash = await computeAccessManifestHash(manifest);
  const verifiedManifest: VerifiedContainerAccessManifest = {
    event: {
      event,
      body: body as unknown as KeyingCanonicalJson,
      eventHash,
    },
    manifest,
    manifestHash,
    state,
  } as VerifiedContainerAccessManifest;

  await storeVerifiedAccessManifest({ verifiedManifest }, db);
}

test("POST parent-lanes/query returns the manifest-backed root lane", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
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
  const owner = createTestUser();
  const otherUser = createTestUser();

  await registerUser(owner);
  await authenticate(owner);
  await registerUser(otherUser);
  await authenticate(otherUser);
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
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const roots = await loadRegisteredContainerRoots(owner);

  const [rootContainer] = await db
    .select({ organizationId: containers.organizationId })
    .from(containers)
    .where(eq(containers.id, owner.rootContainerId))
    .limit(1);
  const [rootHead] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(eq(accessManifestHeads.objectId, owner.rootContainerId))
    .limit(1);
  if (!rootContainer || !rootHead) {
    throw new Error("Expected registered root container");
  }

  const childContainerId = crypto.randomUUID();
  const childMetadataDocumentId = crypto.randomUUID();
  await db.insert(containers).values({
    systemSlot: CONTACTS_SLOT,
    depth: 1,
    id: childContainerId,
    organizationId: rootContainer.organizationId,
    parentId: owner.rootContainerId,
  });
  await storeChildContainerAccessManifest({
    childContainerId,
    metadataDocumentId: childMetadataDocumentId,
    organizationId: rootContainer.organizationId,
    owner,
    parentContainerId: owner.rootContainerId,
    parentManifestHash: rootHead.manifestHash,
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
          systemSlot: CONTACTS_SLOT,
          id: childContainerId,
          metadataDocumentId: childMetadataDocumentId,
          parentId: owner.rootContainerId,
        }),
      ],
    }),
  );
});

test("root parent lane includes directly granted non-root containers", async () => {
  const owner = createTestUser();
  const recipient = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  await registerUser(recipient);
  await authenticate(recipient);

  const [rootContainer] = await db
    .select({ organizationId: containers.organizationId })
    .from(containers)
    .where(eq(containers.id, owner.rootContainerId))
    .limit(1);
  const [rootHead] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(eq(accessManifestHeads.objectId, owner.rootContainerId))
    .limit(1);
  if (!rootContainer || !rootHead) {
    throw new Error("Expected registered root container");
  }

  const childContainerId = crypto.randomUUID();
  const childMetadataDocumentId = crypto.randomUUID();
  await db.insert(containers).values({
    depth: 1,
    id: childContainerId,
    organizationId: rootContainer.organizationId,
    parentId: owner.rootContainerId,
  });
  await storeChildContainerAccessManifest({
    childContainerId,
    directGrants: [
      {
        accessLevel: "read",
        subjectId: recipient.userId,
        subjectType: "user",
      },
    ],
    metadataDocumentId: childMetadataDocumentId,
    organizationId: rootContainer.organizationId,
    owner,
    parentContainerId: owner.rootContainerId,
    parentManifestHash: rootHead.manifestHash,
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
          metadataDocumentId: childMetadataDocumentId,
          parentId: owner.rootContainerId,
        }),
      ]),
    }),
  );
});

test("parent-lanes/query keeps root and child tombstones scoped per result", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);

  const [rootContainer] = await db
    .select({ organizationId: containers.organizationId })
    .from(containers)
    .where(eq(containers.id, owner.rootContainerId))
    .limit(1);
  if (!rootContainer) {
    throw new Error("Expected registered root container");
  }

  const tombstoneContainerId = crypto.randomUUID();
  const parentOnlyTombstoneContainerId = crypto.randomUUID();
  await db.insert(containerSyncTombstones).values([
    {
      containerId: tombstoneContainerId,
      depth: 1,
      organizationId: rootContainer.organizationId,
      parentId: owner.rootContainerId,
      reason: "access_revoked",
      rootDiscoveryVisible: true,
      updatedAt: new Date("2026-05-05T00:00:01.000Z"),
      userId: owner.userId,
    },
    {
      containerId: parentOnlyTombstoneContainerId,
      depth: 1,
      organizationId: rootContainer.organizationId,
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
  const rootLaneBody = body.results[0]?.page;
  expect(rootLaneBody.tombstones).toContainEqual({
    containerId: tombstoneContainerId,
    depth: 1,
    parentId: owner.rootContainerId,
    reason: "access_revoked",
    updatedAt: "2026-05-05T00:00:01.000Z",
  });
  expect(rootLaneBody.tombstones).not.toContainEqual({
    containerId: parentOnlyTombstoneContainerId,
    depth: 1,
    parentId: owner.rootContainerId,
    reason: "access_revoked",
    updatedAt: "2026-05-05T00:00:02.000Z",
  });

  const parentLaneBody = body.results[1]?.page;
  expect(parentLaneBody.tombstones).toContainEqual({
    containerId: tombstoneContainerId,
    depth: 1,
    parentId: owner.rootContainerId,
    reason: "access_revoked",
    updatedAt: "2026-05-05T00:00:01.000Z",
  });
  expect(parentLaneBody.tombstones).toContainEqual({
    containerId: parentOnlyTombstoneContainerId,
    depth: 1,
    parentId: owner.rootContainerId,
    reason: "access_revoked",
    updatedAt: "2026-05-05T00:00:02.000Z",
  });
});
