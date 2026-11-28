import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  containerDocumentSyncTombstones,
  containerMetadataDocuments,
  containers,
  documents,
  organizationRosterEntries,
  organizations,
} from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { organizationRosterProfileContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  listContainerDocumentLane,
  listContainerDocumentPage,
  readContainerDocumentLaneResults,
  requestContainerDocumentLanes,
} from "../../../test/helpers/containerDocumentLaneQuery";
import { storeChildContainerAccessManifest } from "../../../test/helpers/containerManifests";
import { createCurrentDocumentProjection } from "../../../test/helpers/currentProtocolProjection";
import { expectedDiscoveryId } from "../../../test/helpers/discoveryTimestamp";
import { addMemberGroupUser } from "../../../test/helpers/organizationMember";
import { registerUser } from "../../../test/helpers/registerUser";

async function getContainerOrganizationId(containerId: string) {
  const [container] = await db
    .select({ organizationId: containers.organizationId })
    .from(containers)
    .where(eq(containers.id, containerId))
    .limit(1);

  invariant(container, "expected container row");
  return container.organizationId;
}

test("POST /containers/documents/query lists current manifest-linked documents", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);

  const createdDocument = await createCurrentDocumentProjection({
    containerIds: [owner.rootContainerId],
    createdByFingerprint: await toFingerprint(owner.signing.signingPublicKey),
    epoch: 2,
    manifestHash: `document-manifest:${crypto.randomUUID()}`,
    organizationId: await getContainerOrganizationId(owner.rootContainerId),
  });

  expect(
    await listContainerDocumentPage(owner.token, {
      containerId: owner.rootContainerId,
    }),
  ).toEqual({
    hasMore: false,
    items: [
      expect.objectContaining({
        currentAccessEpoch: 2,
        currentAccessStateHash: createdDocument.manifestHash,
        id: createdDocument.id,
        linkedContainerIds: [owner.rootContainerId],
      }),
    ],
    nextWatermark: {
      id: expectedDiscoveryId(),
      updatedAt: expect.any(String),
    },
    tombstones: [],
  });
});

test("POST /containers/documents/query hides roster profile documents", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);

  const profileDocument = await createCurrentDocumentProjection({
    containerIds: [owner.rootContainerId],
    createdByFingerprint: await toFingerprint(owner.signing.signingPublicKey),
    epoch: 1,
    manifestHash: `document-manifest:${crypto.randomUUID()}`,
    organizationId: await getContainerOrganizationId(owner.rootContainerId),
  });

  await db
    .update(organizationRosterEntries)
    .set({ profileDocumentId: profileDocument.id })
    .where(eq(organizationRosterEntries.userId, owner.userId));

  expect(
    await listContainerDocumentPage(owner.token, {
      containerId: owner.rootContainerId,
    }),
  ).toEqual({
    hasMore: false,
    items: [],
    nextWatermark: null,
    tombstones: [],
  });
});

test("POST /containers/documents/query serves bound roster profile documents to admins listing the roster profile container and withholds them from read/write callers", async () => {
  const owner = createTestUser();
  const reader = createTestUser();
  const writer = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  await registerUser(reader);
  await authenticate(reader);
  await registerUser(writer);
  await authenticate(writer);
  const organizationId = await getContainerOrganizationId(
    owner.rootContainerId,
  );
  await addMemberGroupUser({
    actor: owner,
    memberUserId: reader.userId,
    organizationId,
  });
  await addMemberGroupUser({
    actor: owner,
    memberUserId: writer.userId,
    organizationId,
  });

  const [rootHead] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(eq(accessManifestHeads.objectId, owner.rootContainerId));
  invariant(rootHead, "expected root manifest head");

  // Store a Roster Profiles container with synthetic read and write grants to
  // prove listing still withholds bound roster profiles from non-admin callers
  // as defense-in-depth even when container access exists.
  const rosterContainerId = crypto.randomUUID();
  const metadataDocumentId = crypto.randomUUID();
  const rosterSlot =
    organizationRosterProfileContainerSystemSlot(organizationId);
  await db.insert(containers).values({
    depth: 1,
    id: rosterContainerId,
    organizationId,
    parentId: owner.rootContainerId,
    systemSlot: rosterSlot,
  });
  await storeChildContainerAccessManifest({
    childContainerId: rosterContainerId,
    dependencyManifestHashes: [rootHead.manifestHash],
    directGrants: [
      {
        accessLevel: "read",
        subjectId: reader.userId,
        subjectType: "user",
      },
      {
        accessLevel: "write",
        subjectId: writer.userId,
        subjectType: "user",
      },
    ],
    metadataDocumentId,
    organizationId,
    owner,
    parentContainerId: owner.rootContainerId,
    parentManifestHash: rootHead.manifestHash,
    referencedPrincipalHeads: [],
    systemSlot: rosterSlot,
  });
  const ownerFingerprint = await toFingerprint(owner.signing.signingPublicKey);
  await createCurrentDocumentProjection({
    containerIds: [rosterContainerId],
    createdByFingerprint: ownerFingerprint,
    documentId: metadataDocumentId,
    epoch: 1,
    manifestHash: `document-manifest:${crypto.randomUUID()}`,
    organizationId,
  });
  await db.insert(containerMetadataDocuments).values({
    containerId: rosterContainerId,
    documentId: metadataDocumentId,
  });
  const profileDocument = await createCurrentDocumentProjection({
    containerIds: [rosterContainerId],
    createdByFingerprint: ownerFingerprint,
    epoch: 1,
    manifestHash: `document-manifest:${crypto.randomUUID()}`,
    organizationId,
  });
  await db
    .update(organizationRosterEntries)
    .set({ profileDocumentId: profileDocument.id })
    .where(eq(organizationRosterEntries.userId, owner.userId));

  // Admin listing the Roster Profiles container discovers the bound profile
  // while the container's own metadata document stays excluded.
  const adminPage = await listContainerDocumentPage(owner.token, {
    containerId: rosterContainerId,
  });
  expect(adminPage.items.map((item) => item.id)).toEqual([profileDocument.id]);

  // Read-level and write-level callers listing the same container see no bound
  // roster profiles.
  const readerPage = await listContainerDocumentPage(reader.token, {
    containerId: rosterContainerId,
  });
  expect(readerPage.items).toEqual([]);
  const writerPage = await listContainerDocumentPage(writer.token, {
    containerId: rosterContainerId,
  });
  expect(writerPage.items).toEqual([]);
});

test("POST /containers/documents/query serves the organization profile document", async () => {
  // The org profile document is intentionally NOT hidden (unlike roster profile
  // and container metadata documents): it lives in a Members-granted metadata
  // container and must reach active members so they can decrypt the org display
  // name. Serving it through generic discovery — gated by the container's own
  // read-access check — is how that happens.
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);

  const profileDocument = await createCurrentDocumentProjection({
    containerIds: [owner.rootContainerId],
    createdByFingerprint: await toFingerprint(owner.signing.signingPublicKey),
    epoch: 1,
    manifestHash: `document-manifest:${crypto.randomUUID()}`,
    organizationId: await getContainerOrganizationId(owner.rootContainerId),
  });

  await db
    .update(organizations)
    .set({ profileDocumentId: profileDocument.id })
    .where(
      eq(
        organizations.id,
        await getContainerOrganizationId(owner.rootContainerId),
      ),
    );

  const page = await listContainerDocumentPage(owner.token, {
    containerId: owner.rootContainerId,
  });
  expect(page.items.map((item) => item.id)).toContain(profileDocument.id);
});

test("POST /containers/documents/query rejects users without manifest access", async () => {
  const owner = createTestUser();
  const otherUser = createTestUser();

  await registerUser(owner);
  await authenticate(owner);
  await registerUser(otherUser);
  await authenticate(otherUser);

  expect(
    await listContainerDocumentLane(otherUser.token, {
      containerId: owner.rootContainerId,
    }),
  ).toEqual({
    failure: { error: "Forbidden", status: 403 },
    laneId: "lane-0",
  });
});

test("POST /containers/documents/query supports watermark resume", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const organizationId = await getContainerOrganizationId(
    owner.rootContainerId,
  );
  const createdByFingerprint = await toFingerprint(
    owner.signing.signingPublicKey,
  );
  const olderUpdatedAt = new Date("2026-05-05T00:00:00.000Z");
  const newerUpdatedAt = new Date("2026-05-05T00:00:01.000Z");

  const olderDocument = await createCurrentDocumentProjection({
    containerIds: [owner.rootContainerId],
    createdByFingerprint,
    epoch: 1,
    manifestHash: `document-manifest:${crypto.randomUUID()}`,
    organizationId,
  });
  const newerDocument = await createCurrentDocumentProjection({
    containerIds: [owner.rootContainerId],
    createdByFingerprint,
    epoch: 2,
    manifestHash: `document-manifest:${crypto.randomUUID()}`,
    organizationId,
  });
  await db
    .update(documents)
    .set({ updatedAt: olderUpdatedAt })
    .where(eq(documents.id, olderDocument.id));
  await db
    .update(documents)
    .set({ updatedAt: newerUpdatedAt })
    .where(eq(documents.id, newerDocument.id));

  const firstBody = await listContainerDocumentPage(owner.token, {
    containerId: owner.rootContainerId,
    limit: 1,
  });
  expect(firstBody).toEqual({
    hasMore: true,
    items: [
      expect.objectContaining({
        id: olderDocument.id,
        updatedAt: olderUpdatedAt.toISOString(),
      }),
    ],
    nextWatermark: {
      id: expectedDiscoveryId(),
      updatedAt: olderUpdatedAt.toISOString(),
    },
    tombstones: [],
  });

  expect(
    await listContainerDocumentPage(owner.token, {
      containerId: owner.rootContainerId,
      watermark: firstBody.nextWatermark,
    }),
  ).toEqual({
    hasMore: false,
    items: [
      expect.objectContaining({
        id: newerDocument.id,
        updatedAt: newerUpdatedAt.toISOString(),
      }),
    ],
    nextWatermark: {
      id: expectedDiscoveryId(),
      updatedAt: newerUpdatedAt.toISOString(),
    },
    tombstones: [],
  });
});

test("POST /containers/documents/query returns unlink tombstones by watermark order", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const tombstoneUpdatedAt = new Date("2026-05-05T00:05:00.000Z");
  const tombstonedDocumentId = crypto.randomUUID();

  await db.insert(containerDocumentSyncTombstones).values({
    containerId: owner.rootContainerId,
    documentId: tombstonedDocumentId,
    updatedAt: tombstoneUpdatedAt,
  });

  expect(
    await listContainerDocumentPage(owner.token, {
      containerId: owner.rootContainerId,
    }),
  ).toEqual({
    hasMore: false,
    items: [],
    nextWatermark: {
      id: expectedDiscoveryId(),
      updatedAt: tombstoneUpdatedAt.toISOString(),
    },
    tombstones: [
      {
        containerId: owner.rootContainerId,
        documentId: tombstonedDocumentId,
        updatedAt: tombstoneUpdatedAt.toISOString(),
      },
    ],
  });
  // Relinking a document supersedes its persisted unlink hint. Replaying
  // this lane should not put a readable placement into periodic verification.
  await createCurrentDocumentProjection({
    containerIds: [owner.rootContainerId],
    documentId: tombstonedDocumentId,
    createdByFingerprint: await toFingerprint(owner.signing.signingPublicKey),
    organizationId: await getContainerOrganizationId(owner.rootContainerId),
  });
  const relinked = await listContainerDocumentPage(owner.token, {
    containerId: owner.rootContainerId,
  });
  expect(relinked.items.map((item) => item.id)).toEqual([tombstonedDocumentId]);
  expect(relinked.tombstones).toEqual([]);
});

test("POST /containers/documents/query rejects malformed watermarks", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);

  const response = await requestContainerDocumentLanes(owner.token, [
    {
      containerId: owner.rootContainerId,
      watermark: { id: crypto.randomUUID(), updatedAt: "not-a-date" },
    },
  ]);

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Invalid request" });
});

test("POST /containers/documents/query isolates each lane's access decision", async () => {
  const owner = createTestUser();
  const otherUser = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  await registerUser(otherUser);
  await authenticate(otherUser);
  const ownDocument = await createCurrentDocumentProjection({
    containerIds: [owner.rootContainerId],
    createdByFingerprint: await toFingerprint(owner.signing.signingPublicKey),
    epoch: 1,
    manifestHash: `document-manifest:${crypto.randomUUID()}`,
    organizationId: await getContainerOrganizationId(owner.rootContainerId),
  });
  const missingContainerId = crypto.randomUUID();

  const results = await readContainerDocumentLaneResults(
    await requestContainerDocumentLanes(owner.token, [
      { containerId: otherUser.rootContainerId, laneId: "foreign" },
      { containerId: missingContainerId, laneId: "missing" },
      { containerId: owner.rootContainerId, laneId: "own" },
    ]),
  );

  // Results keep request order; one rejected lane never hides the others.
  expect(results.map((result) => result.laneId)).toEqual([
    "foreign",
    "missing",
    "own",
  ]);
  expect(results[0]).toEqual({
    failure: { error: "Forbidden", status: 403 },
    laneId: "foreign",
  });
  expect(results[1]).toEqual({
    failure: {
      code: "container_not_found",
      error: expect.any(String),
      status: 404,
    },
    laneId: "missing",
  });
  const own = results[2];
  invariant(own && "page" in own, "expected the readable lane to list");
  expect(own.page.items.map((item) => item.id)).toEqual([ownDocument.id]);
});
