import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerSyncTombstones,
  containers,
  documents,
} from "@tearleads/api-shared/schema";
import { isContainerDeleteResponse } from "@tearleads/validators/response";
import { eq, inArray } from "drizzle-orm";
import { deleteContainerAs } from "../../../../test/helpers/containers/containerDelete";
import { userRecipientKey } from "../../../../test/helpers/containers/containerGrantMutation";
import { asVerifiedContainerManifest } from "../../../../test/helpers/containers/containerMutationRotations";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  createChild,
  kekStateFromResponse,
  shareWithUser,
  TEST_CONTACTS_SYSTEM_SLOT,
  test,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import {
  arrangeOwnerRoot,
  createCompositeContainer,
  loadContainerMetadataBinding,
} from "../../../../test/helpers/containers/createFixtures";
import {
  expectLaneBaselineContains,
  expectSingleContainerTombstoneDelta,
} from "../../../../test/helpers/containers/laneFixtures";
import { createChildUnder } from "../../../../test/helpers/containers/mutationFixtures";
import {
  currentDocumentLinkRows,
  seedCurrentDocumentLink,
} from "../../../../test/helpers/documents/currentDocumentLinks";
import { expectDocumentAccessHistoryAbsent } from "../../../../test/helpers/documents/documentAccessHistory";
import * as grants from "../../../../test/helpers/organizations/organizationGrantChanges";
import {
  addOrganizationMember,
  getDefaultOrganizationId,
} from "../../../../test/helpers/organizations/organizationMembership";
import { shareWithNewGroup } from "../../../../test/helpers/principals/groupPolicyContainerCommits";
import { registeredUser } from "../../../../test/helpers/registerUser";

test("POST /containers/:containerId/delete reserves the retired metadata ID", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  // A plain user folder (no systemSlot): system containers cannot be deleted.
  const { containerId, metadataDocumentId } = await createCompositeContainer({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  // The folder's OWN metadata document must not block deletion of the
  // otherwise-empty folder. Regression: this returned 409 "Container has linked
  // documents" because the metadata-document link was counted as user content.
  const deleteResponse = await deleteContainerAs(containerId, owner);
  expect(deleteResponse.status).toBe(200);
  expect(isContainerDeleteResponse(await deleteResponse.json())).toBe(true);
  await grants.expectLatestChange(
    asVerifiedContainerManifest(root.bundle).state.organizationId,
  );

  await expectDocumentAccessHistoryAbsent(metadataDocumentId);
  expect(
    await db
      .select({ id: containers.id })
      .from(containers)
      .where(eq(containers.id, containerId)),
  ).toEqual([]);
  expect(await loadContainerMetadataBinding(containerId)).toEqual({
    containerId,
    documentId: metadataDocumentId,
  });
  expect(await currentDocumentLinkRows(metadataDocumentId)).toEqual([]);
  expect(
    await db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, metadataDocumentId)),
  ).toEqual([]);
});

test("POST /containers/:containerId/delete still rejects a metadata folder holding a user document", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const { containerId } = await createCompositeContainer({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  // A real user document linked into the folder must still block deletion — the
  // metadata-document exclusion must not weaken the guard for actual content.
  const userDocumentId = crypto.randomUUID();
  await db.insert(documents).values({
    id: userDocumentId,
    createdByFingerprint: owner.fingerprint,
  });
  await seedCurrentDocumentLink({ containerId, documentId: userDocumentId });

  const blocked = await deleteContainerAs(containerId, owner);
  expect(blocked.status).toBe(409);
  await expect(blocked.json()).resolves.toEqual({
    error: "Container has linked documents",
  });
});

/** A root child shared with a user directly and with a group member. */
async function arrangeLeafSharedWithUserAndGroup() {
  const { child, owner, recipient, root } = await arrangeRootChild();
  const groupMember = await registeredUser();
  const sharedChild = await shareWithUser({
    ancestors: [root.bundle],
    head: child,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  });

  const recipientKey = await userRecipientKey(recipient);
  await addOrganizationMember({
    actor: owner,
    member: groupMember,
    organizationId: await getDefaultOrganizationId(owner.userId),
  });
  const { shared: groupSharedChild } = await shareWithNewGroup({
    ancestors: [root.bundle],
    containerManifestHistory: [
      accessManifestFromResponse(child),
      accessManifestFromResponse(sharedChild),
    ],
    head: sharedChild,
    members: [{ userId: groupMember.userId }],
    parentKekState: root.kekState,
    signer: owner,
    userRecipientKeys: [recipientKey],
  });
  return { groupMember, groupSharedChild, owner, recipient, root };
}

test("POST /containers/:containerId/delete removes a leaf and stores deleted tombstones for every reader", async () => {
  const { groupMember, groupSharedChild, owner, recipient, root } =
    await arrangeLeafSharedWithUserAndGroup();

  const deleteResponse = await deleteContainerAs(
    groupSharedChild.containerId,
    owner,
  );
  expect(deleteResponse.status).toBe(200);
  const deleteBody = await deleteResponse.json();
  expect(isContainerDeleteResponse(deleteBody)).toBe(true);
  expect(deleteBody).toEqual({
    containerId: groupSharedChild.containerId,
    deletedAt: expect.any(String),
  });

  const liveRows = await db
    .select({ id: containers.id })
    .from(containers)
    .where(eq(containers.id, groupSharedChild.containerId));
  expect(liveRows).toEqual([]);

  const tombstoneRows = await db
    .select({
      containerId: containerSyncTombstones.containerId,
      parentId: containerSyncTombstones.parentId,
      reason: containerSyncTombstones.reason,
      rootDiscoveryVisible: containerSyncTombstones.rootDiscoveryVisible,
      userId: containerSyncTombstones.userId,
    })
    .from(containerSyncTombstones)
    .where(
      eq(containerSyncTombstones.containerId, groupSharedChild.containerId),
    );
  expect(tombstoneRows).toEqual(
    expect.arrayContaining(
      [owner.userId, recipient.userId, groupMember.userId].map((userId) => ({
        containerId: groupSharedChild.containerId,
        parentId: root.kekState.containerId,
        reason: "deleted",
        rootDiscoveryVisible: true,
        userId,
      })),
    ),
  );
});

test("POST /containers/:containerId/delete emits deleted tombstones to direct and group readers", async () => {
  const { groupMember, groupSharedChild, owner, recipient, root } =
    await arrangeLeafSharedWithUserAndGroup();

  const readers = [recipient, groupMember];
  const baselines = await Promise.all(
    readers.map((reader) =>
      expectLaneBaselineContains({
        containerId: groupSharedChild.containerId,
        token: reader.token,
      }),
    ),
  );

  const deleteResponse = await deleteContainerAs(
    groupSharedChild.containerId,
    owner,
  );
  expect(deleteResponse.status).toBe(200);

  for (const [index, reader] of readers.entries()) {
    const delta = await expectSingleContainerTombstoneDelta({
      containerId: groupSharedChild.containerId,
      depth: 1,
      reason: "deleted",
      token: reader.token,
      tombstoneParentId: root.kekState.containerId,
      watermark: baselines[index]?.nextWatermark ?? null,
    });
    expect(delta.items).toEqual([]);
  }
});

test("POST /containers/:containerId/delete rejects system roots, child-bearing containers, and non-admin users", async () => {
  const { child: parent, owner, recipient, root } = await arrangeRootChild();
  const child = await createChildUnder({
    ancestors: [root.bundle],
    parent,
    signer: owner,
  });
  const sharedChild = await shareWithUser({
    ancestors: [root.bundle, accessManifestFromResponse(parent)],
    head: child,
    parentKekState: kekStateFromResponse(parent),
    recipient,
    signer: owner,
  });

  const rootContainerDelete = await deleteContainerAs(
    root.kekState.containerId,
    owner,
  );
  expect(rootContainerDelete.status).toBe(400);
  await expect(rootContainerDelete.json()).resolves.toEqual({
    error: "a root container cannot be deleted",
  });

  const builtinContacts = await createChild({
    parent: root.bundle,
    parentContainerPath: [root.bundle],
    parentKekState: root.kekState,
    signer: owner,
  });
  await db
    .update(containers)
    .set({ systemSlot: TEST_CONTACTS_SYSTEM_SLOT })
    .where(eq(containers.id, builtinContacts.containerId));
  const builtinContactsDelete = await deleteContainerAs(
    builtinContacts.containerId,
    owner,
  );
  expect(builtinContactsDelete.status).toBe(400);
  await expect(builtinContactsDelete.json()).resolves.toEqual({
    error: "System container cannot be deleted",
  });

  const parentDelete = await deleteContainerAs(parent.containerId, owner);
  expect(parentDelete.status).toBe(409);

  const linkedDocumentId = crypto.randomUUID();
  await db.insert(documents).values({
    id: linkedDocumentId,
    createdByFingerprint: owner.fingerprint,
  });
  await seedCurrentDocumentLink({
    containerId: child.containerId,
    documentId: linkedDocumentId,
  });
  const documentBearingDelete = await deleteContainerAs(
    child.containerId,
    owner,
  );
  expect(documentBearingDelete.status).toBe(409);
  await expect(documentBearingDelete.json()).resolves.toEqual({
    error: "Container has linked documents",
  });

  const recipientDelete = await deleteContainerAs(
    sharedChild.containerId,
    recipient,
  );
  expect(recipientDelete.status).toBe(403);

  const liveRows = await db
    .select({ id: containers.id })
    .from(containers)
    .where(inArray(containers.id, [parent.containerId, child.containerId]));
  expect(liveRows.map((row) => row.id).sort()).toEqual(
    [parent.containerId, child.containerId].sort(),
  );

  const tombstoneRows = await db
    .select({ containerId: containerSyncTombstones.containerId })
    .from(containerSyncTombstones)
    .where(eq(containerSyncTombstones.containerId, child.containerId));
  expect(tombstoneRows).toEqual([]);
});
