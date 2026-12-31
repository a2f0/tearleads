import { expect, test } from "bun:test";
import { buildRevokeRequest } from "../../../../test/helpers/containers/containerMutationRotations";
import {
  expectMutationSuccess,
  grantUserAccess,
  postMutation,
  storedContainerFixture,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import {
  postDocumentPurge,
  requestDocumentPurgeProof,
} from "../../../../test/helpers/documents/documentPurge";
import { assertPurgePolicyPages } from "../../../../test/helpers/documents/documentPurgePolicyPages";
import { createChildContainer } from "../../../../test/helpers/keyingWriterProjectionChild";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocument,
} from "../../../../test/helpers/keyingWriterProjectionKit";
import { addUserToAdminGroup } from "../../../../test/helpers/organizations/organizationAdmin";
import { deleteGroupRequest } from "../../../../test/helpers/organizations/organizationGroup";
import {
  grantRootThroughRotatedReadGroup,
  revokeRootRotatedReadGroup,
} from "../../../../test/helpers/principals/rotatedReadGroupGrant";
import { recoverRegisteredRootKek } from "../../../../test/helpers/registeredRootKek";
import { registeredUser } from "../../../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../../../test/helpers/servedWriterProjection";
import { clearAccessManifestVerificationMarkers } from "../../../../test/helpers/verificationMarkers";

test("purge proof access uses the exact historical group membership", async () => {
  const owner = await registeredUser();
  const laterAdmin = await registeredUser();
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  const created = await createDocument({ owner, root });
  const purgeResponse = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root,
  });
  expect(purgeResponse.status).toBe(200);

  await addUserToAdminGroup({
    actor: owner,
    member: laterAdmin,
    organizationId,
  });

  const formerAdminProof = await requestDocumentPurgeProof(
    created.id,
    owner.token,
  );
  expect(formerAdminProof.status).toBe(200);
  const initialProof = await assertPurgePolicyPages(purgeResponse, owner);
  const retainedProof = await assertPurgePolicyPages(formerAdminProof, owner);
  expect(retainedProof.policyEvidence).toEqual(initialProof.policyEvidence);

  const laterAdminProof = await requestDocumentPurgeProof(
    created.id,
    laterAdmin.token,
  );
  expect(laterAdminProof.status).toBe(403);
});

test("purge proof remains available to a later-revoked replica", async () => {
  const owner = await registeredUser();
  const replicaOwner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const child = storedContainerFixture(
    await createChildContainer({ parent: root, signer: owner }),
    root,
  );
  const sharedChild = await grantUserAccess({
    accessLevel: "write",
    ancestors: [root.bundle],
    container: child,
    parentKekState: root.kekState,
    recipient: replicaOwner,
    signer: owner,
  });
  const sharedPath = [root.bundle, sharedChild.bundle];
  const created = await createDocument({
    containerPath: sharedPath,
    owner: replicaOwner,
    root: sharedChild,
  });
  const purgeResponse = await postDocumentPurge({
    authorizingContainerPath: sharedPath,
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner,
    root: sharedChild,
  });
  expect(purgeResponse.status).toBe(200);
  const revoked = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${child.kekState.containerId}/revoke`,
      request: await buildRevokeRequest({
        parentKekState: root.kekState,
        previous: sharedChild.bundle,
        previousContainerPath: sharedPath,
        previousKekState: sharedChild.kekState,
        revokedUser: replicaOwner,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  const proofResponse = await requestDocumentPurgeProof(
    created.id,
    replicaOwner.token,
  );
  expect(proofResponse.status).toBe(200);
  const proof = await assertPurgePolicyPages(proofResponse, replicaOwner);
  const revokedHash = revoked.accessManifest.manifestHash;
  expect(
    proof.documentContainerManifestHistory.some(
      (bundle) => bundle.manifestHash === revokedHash,
    ),
  ).toBe(false);
});

test("purge proof preserves historical signer membership after group deletion", async () => {
  const owner = await registeredUser();
  const writer = await registeredUser();
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  const granted = await grantRootThroughRotatedReadGroup({
    accessLevel: "admin",
    actor: owner,
    reader: writer,
    root,
  });
  const created = await createDocument({ owner: writer, root: granted.root });
  const purgeResponse = await postDocumentPurge({
    documentId: created.id,
    documentManifestHash: created.manifestHash,
    owner: writer,
    root: granted.root,
  });
  expect(purgeResponse.status).toBe(200);

  await revokeRootRotatedReadGroup({
    actor: owner,
    groupId: granted.groupId,
    removedMemberUserId: writer.userId,
    root: granted.root,
  });
  const deleteResponse = await deleteGroupRequest({
    actor: owner,
    groupId: granted.groupId,
    organizationId,
  });
  expect(deleteResponse.status).toBe(200);

  // Model a new API process: historical verification must use the retained
  // signed public snapshot, not cached full policy material erased on delete.
  await clearAccessManifestVerificationMarkers();
  const freshProjectionResponse = await queryContainerWriterProjectionRequest(
    root.kekState.containerId,
    owner.token,
  );
  expect(
    freshProjectionResponse.status,
    await freshProjectionResponse.clone().text(),
  ).toBe(200);
  decodeServedContainerProjection(await freshProjectionResponse.json());

  const proofResponse = await requestDocumentPurgeProof(
    created.id,
    writer.token,
  );
  expect(proofResponse.status).toBe(200);
  await assertPurgePolicyPages(proofResponse, writer);
});
