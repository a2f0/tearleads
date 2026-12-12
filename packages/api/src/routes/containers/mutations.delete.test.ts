import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containerMetadataDocuments,
  containerSyncTombstones,
  containers,
  documents,
} from "@tearleads/api-shared/schema";
import type { TestUser } from "@tearleads/test-utils";
import { isContainerDeleteResponse } from "@tearleads/validators/response";
import { eq, inArray } from "drizzle-orm";
import {
  buildCreateRequest,
  buildMetadataDocumentCreateRequest,
} from "../../../test/helpers/containerCreateRequests";
import { userRecipientKey } from "../../../test/helpers/containerGrantMutation";
import { asVerifiedContainerManifest } from "../../../test/helpers/containerMutationRotations";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  createChild,
  deleteContainerForUser,
  kekStateFromResponse,
  postJson,
  shareWithUser,
  TEST_CONTACTS_SYSTEM_SLOT,
  test,
} from "../../../test/helpers/containerMutationRoutes";
import { readSingleContainerParentLane as readLane } from "../../../test/helpers/containerParentLaneQuery";
import {
  currentDocumentLinkRows,
  seedCurrentDocumentLink,
} from "../../../test/helpers/currentDocumentLinks";
import { expectDocumentAccessHistoryAbsent } from "../../../test/helpers/documentAccessHistory";
import { shareWithNewGroup } from "../../../test/helpers/groupPolicyContainerCommits";
import {
  bootstrapRoot,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import * as grants from "../../../test/helpers/organizationGrantChanges";
import {
  addOrganizationMember,
  getDefaultOrganizationId,
} from "../../../test/helpers/organizationMembership";
import { registeredUser } from "../../../test/helpers/registerUser";

/** A plain user folder (no systemSlot) under the root, with its metadata document. */
async function createFolder(owner: TestUser, root: StoredRootFixture) {
  const containerId = crypto.randomUUID();
  const containerRequest = await buildCreateRequest({
    containerId,
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const metadataDocumentRequest = await buildMetadataDocumentCreateRequest({
    containerId,
    containerRequest,
    parent: root.bundle,
    signer: owner,
  });
  const created = await postJson({
    path: "/containers/with-metadata-document",
    request: {
      container: containerRequest,
      metadataDocument: metadataDocumentRequest,
    },
    token: owner.token,
  });
  expect(created.status).toBe(200);
  const metadataDocumentId = (
    containerRequest.body as { readonly metadataDocumentId: string }
  ).metadataDocumentId;
  return { containerId, metadataDocumentId };
}

test("DELETE /containers/:id reserves the retired metadata ID", async () => {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  // A plain user folder (no systemSlot): system containers cannot be deleted.
  const { containerId, metadataDocumentId } = await createFolder(owner, root);

  // The folder's OWN metadata document must not block deletion of the
  // otherwise-empty folder. Regression: this returned 409 "Container has linked
  // documents" because the metadata-document link was counted as user content.
  const deleteResponse = await deleteContainerForUser({
    containerId,
    token: owner.token,
  });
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
  expect(
    await db
      .select({ documentId: containerMetadataDocuments.documentId })
      .from(containerMetadataDocuments)
      .where(eq(containerMetadataDocuments.containerId, containerId)),
  ).toEqual([{ documentId: metadataDocumentId }]);
  expect(await currentDocumentLinkRows(metadataDocumentId)).toEqual([]);
  expect(
    await db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, metadataDocumentId)),
  ).toEqual([]);
});

test("DELETE /containers/:id still rejects a metadata folder holding a user document", async () => {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const { containerId } = await createFolder(owner, root);

  // A real user document linked into the folder must still block deletion — the
  // metadata-document exclusion must not weaken the guard for actual content.
  const userDocumentId = crypto.randomUUID();
  await db.insert(documents).values({
    id: userDocumentId,
    createdByFingerprint: owner.fingerprint,
  });
  await seedCurrentDocumentLink({ containerId, documentId: userDocumentId });

  const blocked = await deleteContainerForUser({
    containerId,
    token: owner.token,
  });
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

test("DELETE /containers/:containerId removes a leaf and stores deleted tombstones for every reader", async () => {
  const { groupMember, groupSharedChild, owner, recipient, root } =
    await arrangeLeafSharedWithUserAndGroup();

  const deleteResponse = await deleteContainerForUser({
    containerId: groupSharedChild.containerId,
    token: owner.token,
  });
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
    expect.arrayContaining([
      {
        containerId: groupSharedChild.containerId,
        parentId: root.kekState.containerId,
        reason: "deleted",
        rootDiscoveryVisible: true,
        userId: owner.userId,
      },
      {
        containerId: groupSharedChild.containerId,
        parentId: root.kekState.containerId,
        reason: "deleted",
        rootDiscoveryVisible: true,
        userId: recipient.userId,
      },
      {
        containerId: groupSharedChild.containerId,
        parentId: root.kekState.containerId,
        reason: "deleted",
        rootDiscoveryVisible: true,
        userId: groupMember.userId,
      },
    ]),
  );
});

test("DELETE /containers/:containerId emits deleted tombstones to direct and group readers", async () => {
  const { groupMember, groupSharedChild, owner, recipient, root } =
    await arrangeLeafSharedWithUserAndGroup();

  const recipientBaseline = await readLane({ token: recipient.token });
  expect(
    recipientBaseline.items.map((container: { id: string }) => container.id),
  ).toContain(groupSharedChild.containerId);

  const groupMemberBaseline = await readLane({ token: groupMember.token });
  expect(
    groupMemberBaseline.items.map((container: { id: string }) => container.id),
  ).toContain(groupSharedChild.containerId);

  const deleteResponse = await deleteContainerForUser({
    containerId: groupSharedChild.containerId,
    token: owner.token,
  });
  expect(deleteResponse.status).toBe(200);

  const recipientDelta = await readLane({
    token: recipient.token,
    watermark: recipientBaseline.nextWatermark,
  });
  expect(recipientDelta.items).toEqual([]);
  expect(recipientDelta.tombstones).toEqual([
    {
      containerId: groupSharedChild.containerId,
      depth: 1,
      parentId: root.kekState.containerId,
      reason: "deleted",
      updatedAt: expect.any(String),
    },
  ]);

  const groupMemberDelta = await readLane({
    token: groupMember.token,
    watermark: groupMemberBaseline.nextWatermark,
  });
  expect(groupMemberDelta.items).toEqual([]);
  expect(groupMemberDelta.tombstones).toEqual([
    {
      containerId: groupSharedChild.containerId,
      depth: 1,
      parentId: root.kekState.containerId,
      reason: "deleted",
      updatedAt: expect.any(String),
    },
  ]);
});

test("DELETE /containers/:containerId rejects system roots, child-bearing containers, and non-admin users", async () => {
  const { child: parent, owner, recipient, root } = await arrangeRootChild();
  const child = await createChild({
    parent: accessManifestFromResponse(parent),
    parentContainerPath: [root.bundle, accessManifestFromResponse(parent)],
    parentKekState: kekStateFromResponse(parent),
    signer: owner,
  });
  const sharedChild = await shareWithUser({
    ancestors: [root.bundle, accessManifestFromResponse(parent)],
    head: child,
    parentKekState: kekStateFromResponse(parent),
    recipient,
    signer: owner,
  });

  const rootContainerDelete = await deleteContainerForUser({
    containerId: root.kekState.containerId,
    token: owner.token,
  });
  expect(rootContainerDelete.status).toBe(400);
  await expect(rootContainerDelete.json()).resolves.toEqual({
    error: "Root container cannot be deleted",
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
  const builtinContactsDelete = await deleteContainerForUser({
    containerId: builtinContacts.containerId,
    token: owner.token,
  });
  expect(builtinContactsDelete.status).toBe(400);
  await expect(builtinContactsDelete.json()).resolves.toEqual({
    error: "System container cannot be deleted",
  });

  const parentDelete = await deleteContainerForUser({
    containerId: parent.containerId,
    token: owner.token,
  });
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
  const documentBearingDelete = await deleteContainerForUser({
    containerId: child.containerId,
    token: owner.token,
  });
  expect(documentBearingDelete.status).toBe(409);
  await expect(documentBearingDelete.json()).resolves.toEqual({
    error: "Container has linked documents",
  });

  const recipientDelete = await deleteContainerForUser({
    containerId: sharedChild.containerId,
    token: recipient.token,
  });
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
