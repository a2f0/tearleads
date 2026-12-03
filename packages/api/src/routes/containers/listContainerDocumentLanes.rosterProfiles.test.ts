import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifestHeads,
  containerDocumentSyncTombstones,
  containerMetadataDocuments,
  containers,
  documents,
  organizationRosterEntries,
} from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { organizationRosterProfileContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { isContainerMutationResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import { listContainerDocumentPage } from "../../../test/helpers/containerDocumentLaneQuery";
import {
  organizationIdForContainer,
  storeChildContainerAccessManifest,
} from "../../../test/helpers/containerManifests";
import { buildRevokeRequest } from "../../../test/helpers/containerMutationRotations";
import { createCurrentDocumentProjection } from "../../../test/helpers/currentProtocolProjection";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  buildRootGrantRequest,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addMemberGroupUser } from "../../../test/helpers/organizationMember";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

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
  const organizationId = await organizationIdForContainer(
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
  const directGrants = [
    {
      accessLevel: "read" as const,
      subjectId: reader.userId,
      subjectType: "user" as const,
    },
    {
      accessLevel: "write" as const,
      subjectId: writer.userId,
      subjectType: "user" as const,
    },
  ];
  // Pass reverse-sorted grants intentionally so storeChildContainerAccessManifest
  // is always exercised on non-canonical caller input rather than 50% of runs.
  if (reader.userId < writer.userId) {
    directGrants.reverse();
  }
  await storeChildContainerAccessManifest({
    childContainerId: rosterContainerId,
    dependencyManifestHashes: [rootHead.manifestHash],
    directGrants,
    metadataDocumentId,
    organizationId,
    owner,
    parentContainerId: owner.rootContainerId,
    parentManifestHash: rootHead.manifestHash,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [
      {
        keyFingerprint: await toFingerprint(reader.userEncryptionKem.publicKey),
        userDeviceStateHash: reader.userDeviceStateHash,
        userId: reader.userId,
        userKeyEpoch: reader.userKeyEpoch,
      },
      {
        keyFingerprint: await toFingerprint(writer.userEncryptionKem.publicKey),
        userDeviceStateHash: writer.userDeviceStateHash,
        userId: writer.userId,
        userKeyEpoch: writer.userKeyEpoch,
      },
    ],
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

  const unlinkedProfileDocId = crypto.randomUUID();
  await db.insert(documents).values({
    createdByFingerprint: ownerFingerprint,
    id: unlinkedProfileDocId,
  });
  await db
    .update(organizationRosterEntries)
    .set({ profileDocumentId: unlinkedProfileDocId })
    .where(eq(organizationRosterEntries.userId, reader.userId));
  await db.insert(containerDocumentSyncTombstones).values({
    containerId: rosterContainerId,
    documentId: unlinkedProfileDocId,
    updatedAt: new Date("2026-05-05T00:10:00.000Z"),
  });

  // Admin listing the Roster Profiles container discovers the bound profile
  // and bound-profile tombstone while the metadata document stays excluded.
  const adminPage = await listContainerDocumentPage(owner.token, {
    containerId: rosterContainerId,
  });
  expect(adminPage.items.map((item) => item.id)).toEqual([profileDocument.id]);
  expect(adminPage.tombstones.map((item) => item.documentId)).toEqual([
    unlinkedProfileDocId,
  ]);

  // Read-level and write-level callers listing the same container see neither
  // bound roster profiles nor bound roster-profile tombstones.
  const readerPage = await listContainerDocumentPage(reader.token, {
    containerId: rosterContainerId,
  });
  expect(readerPage.items).toEqual([]);
  expect(readerPage.tombstones).toEqual([]);
  const writerPage = await listContainerDocumentPage(writer.token, {
    containerId: rosterContainerId,
  });
  expect(writerPage.items).toEqual([]);
  expect(writerPage.tombstones).toEqual([]);
});

test("POST /containers/documents/query withholds roster profiles on inherited root read and replays after promotion to admin", async () => {
  const owner = createTestUser();
  const member = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  await registerUser(member);
  await authenticate(member);
  const organizationId = await organizationIdForContainer(
    owner.rootContainerId,
  );
  await addMemberGroupUser({
    actor: owner,
    memberUserId: member.userId,
    organizationId,
  });

  // Grant `member` read access on the organization root so they inherit read
  // access to a compliant Roster Profiles child (directGrants: []).
  const root = await bootstrapRoot(owner);
  const shareReadResponse = await routeApp.request(
    `/containers/${owner.rootContainerId}/share`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await buildRootGrantRequest({
          accessLevel: "read",
          previous: root.bundle,
          previousKekState: root.kekState,
          recipient: member,
          signer: owner,
        }),
      ),
    },
  );
  expect(shareReadResponse.status).toBe(200);
  const sharedRead = await shareReadResponse.json();
  invariant(isContainerMutationResponse(sharedRead), "expected shared root");
  const readRootBundle = await accessManifestFromContainerResponse(sharedRead);
  const readRootKekState = await kekStateFromContainerResponse(sharedRead);

  const [rootHead] = await db
    .select({ manifestHash: accessManifestHeads.manifestHash })
    .from(accessManifestHeads)
    .where(eq(accessManifestHeads.objectId, owner.rootContainerId));
  invariant(rootHead, "expected root manifest head");

  const rosterContainerId = crypto.randomUUID();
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
    directGrants: [],
    metadataDocumentId: crypto.randomUUID(),
    organizationId,
    owner,
    parentContainerId: owner.rootContainerId,
    parentManifestHash: rootHead.manifestHash,
    referencedPrincipalHeads: [],
    systemSlot: rosterSlot,
  });

  const ownerFingerprint = await toFingerprint(owner.signing.signingPublicKey);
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
  // Seed a newer non-profile tombstone so a non-admin listing produces a
  // sealed watermark positioned past `profileDocument`.
  await db.insert(containerDocumentSyncTombstones).values({
    containerId: rosterContainerId,
    documentId: crypto.randomUUID(),
    updatedAt: new Date("2026-05-05T00:20:00.000Z"),
  });

  const memberPage = await listContainerDocumentPage(member.token, {
    containerId: rosterContainerId,
  });
  expect(memberPage.items).toEqual([]);
  expect(memberPage.nextWatermark).not.toBeNull();

  // Promote `member` from read to admin on the organization root (revoke read,
  // then grant admin). Presenting the watermark sealed under the non-admin
  // scope must replay from the start and deliver the previously withheld
  // roster profile.
  const revokeReadResponse = await routeApp.request(
    `/containers/${owner.rootContainerId}/revoke`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await buildRevokeRequest({
          parentKekState: null,
          previous: readRootBundle,
          previousContainerPath: [readRootBundle],
          previousKekState: readRootKekState,
          revokedUser: member,
          signer: owner,
        }),
      ),
    },
  );
  expect(revokeReadResponse.status).toBe(200);
  const revokedRoot = await revokeReadResponse.json();
  invariant(isContainerMutationResponse(revokedRoot), "expected revoked root");
  const revokedRootBundle =
    await accessManifestFromContainerResponse(revokedRoot);
  const revokedRootKekState = await kekStateFromContainerResponse(revokedRoot);

  const shareAdminResponse = await routeApp.request(
    `/containers/${owner.rootContainerId}/share`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await buildRootGrantRequest({
          accessLevel: "admin",
          previous: revokedRootBundle,
          previousKekState: revokedRootKekState,
          recipient: member,
          signer: owner,
        }),
      ),
    },
  );
  expect(shareAdminResponse.status).toBe(200);

  const promotedPage = await listContainerDocumentPage(member.token, {
    containerId: rosterContainerId,
    watermark: memberPage.nextWatermark,
  });
  expect(promotedPage.items.map((item) => item.id)).toEqual([
    profileDocument.id,
  ]);
});
