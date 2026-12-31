import { expect } from "bun:test";
import {
  derivePrincipalRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
  organizationRosterProfileContainerSystemSlot,
} from "@tearleads/crypto";
import {
  asVerifiedContainerManifest,
  buildRevokeRequest,
} from "../../../../test/helpers/containers/containerMutationRotations";
import {
  postMutation,
  test,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import { buildGroupGrantRequest } from "../../../../test/helpers/containers/containerShareRequests";
import {
  arrangeOwnerRoot,
  postCompositeCreate,
} from "../../../../test/helpers/containers/createFixtures";
import { findRootAdminGrant } from "../../../../test/helpers/containers/mutationFixtures";
import { bootstrapRoot } from "../../../../test/helpers/keyingWriterProjectionKit";
import { buildGroupMembershipContainerMutations } from "../../../../test/helpers/organizations/organizationMembershipGrants";
import { putGroupPrincipalPolicy } from "../../../../test/helpers/principals/groupPolicyContainerCommits";

test("Admins rotation rekeys its built-in grant without changing access", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const { adminGrant, adminPolicy } = findRootAdminGrant(root);
  const rotatedAdminGroup = await putGroupPrincipalPolicy({
    actor: owner,
    keyEpoch: adminPolicy.keyEpoch + 1,
    prevStateHash: adminPolicy.stateHash,
    principalId: adminPolicy.principalId,
    principalKem: generateKemSeedAndKeyPair(),
    prepareContainerMutations: ({ policy }) =>
      buildGroupMembershipContainerMutations({
        actor: owner,
        nextPolicy: policy,
      }),
    signedAt: "2026-04-30T00:00:30.000Z",
    version: adminPolicy.version + 1,
  });
  const reshared = await bootstrapRoot(owner);
  const resharedManifest = asVerifiedContainerManifest(reshared.bundle);

  expect(resharedManifest.state.directGrants).toContainEqual(adminGrant);
  expect(resharedManifest.state.referencedPrincipalHeads).toEqual([
    rotatedAdminGroup.reference,
  ]);
  expect(reshared.kekState.containerKeyEpochId).not.toBe(
    root.kekState.containerKeyEpochId,
  );
  expect(reshared.kekState.recipientTargets).toEqual([
    {
      recipientKind: "group",
      recipientId: adminGrant.subjectId,
      recipientKeyEpochId: derivePrincipalRecipientKeyEpochId(
        rotatedAdminGroup.reference,
      ),
      recipientKeyFingerprint: rotatedAdminGroup.reference.keyFingerprint,
    },
  ]);
});

for (const accessLevel of ["read", "write"] as const) {
  test(`POST /containers/:containerId/share rejects changing a built-in admin grant to ${accessLevel}`, async () => {
    const { owner, root } = await arrangeOwnerRoot();
    const { adminPolicy, adminReference, rootManifest } =
      findRootAdminGrant(root);
    const request = await buildGroupGrantRequest({
      accessLevel,
      parentKekState: null,
      previous: root.bundle,
      previousContainerPath: [root.bundle],
      previousKekState: root.kekState,
      principalPolicy: adminPolicy,
      principalReference: adminReference,
      signer: owner,
    });

    const response = await postMutation({
      path: `/containers/${rootManifest.state.containerId}/share`,
      request,
      token: owner.token,
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error:
        "Group grant changes require a matching signed principal grant index",
    });
  });
}

test("POST /containers/:containerId/revoke rejects built-in grants", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const { adminGrant, rootManifest } = findRootAdminGrant(root);
  const revokeRequest = await buildRevokeRequest({
    parentKekState: null,
    previous: root.bundle,
    previousContainerPath: [root.bundle],
    previousKekState: root.kekState,
    revokedGrant: {
      subjectId: adminGrant.subjectId,
      subjectType: adminGrant.subjectType,
    },
    signer: owner,
  });

  const response = await postMutation({
    path: `/containers/${rootManifest.state.containerId}/revoke`,
    request: revokeRequest,
    token: owner.token,
  });

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Group grants must be revoked atomically with principal rotation",
  });
});

test("roster-profile container slot is rejected as a child of the organization root", async () => {
  const { organizationId, owner, root } = await arrangeOwnerRoot();
  const rosterSlot =
    organizationRosterProfileContainerSystemSlot(organizationId);
  const { response } = await postCompositeCreate({
    parent: root.bundle,
    parentContainerPath: [root.bundle],
    parentKekState: root.kekState,
    signer: owner,
    systemSlot: rosterSlot,
  });
  expect(response.status).toBe(400);
});
