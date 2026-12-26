import { expect } from "bun:test";
import {
  derivePrincipalRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
  organizationRosterProfileContainerSystemSlot,
} from "@tearleads/crypto";
import { storeLegacyDirectUserGrantMutation } from "../../../test/helpers/containerManifests";
import {
  asVerifiedContainerManifest,
  buildRekeyRequest,
  buildRevokeRequest,
} from "../../../test/helpers/containerMutationRotations";
import {
  accessManifestFromResponse,
  createChild,
  expectMutationSuccess,
  kekStateFromResponse,
  postMutation,
  revokeUser,
  test,
} from "../../../test/helpers/containerMutationRoutes";
import {
  buildGrantRequest,
  buildGroupGrantRequest,
} from "../../../test/helpers/containerShareRequests";
import {
  arrangeOwnerRoot,
  createCompositeContainer,
  postCompositeCreate,
} from "../../../test/helpers/containers/createFixtures";
import {
  findRootAdminGrant,
  postContainerMove,
  postContainerRekey,
  postContainerUserGrant,
  rekeyContainer,
} from "../../../test/helpers/containers/mutationFixtures";
import { putGroupPrincipalPolicy } from "../../../test/helpers/groupPolicyContainerCommits";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { buildGroupMembershipContainerMutations } from "../../../test/helpers/organizationMembershipGrants";
import { registeredUser } from "../../../test/helpers/registerUser";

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

const ROSTER_POLICY_ERROR =
  "Organization roster profiles container must stay under the organization root with no direct grants other than the Admins group at admin";

test("roster-profile container allows rekey under root and rejects move or direct user grant", async () => {
  const { organizationId, owner, root } = await arrangeOwnerRoot();
  const recipient = await registeredUser();
  const rosterSlot =
    organizationRosterProfileContainerSystemSlot(organizationId);
  const { container: roster } = await createCompositeContainer({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
    systemSlot: rosterSlot,
  });

  // Rekeying a compliant roster-profile container under root succeeds.
  const rekeyed = await rekeyContainer({
    ancestors: [root.bundle],
    head: roster,
    parentKekState: root.kekState,
    signer: owner,
  });
  expect(rekeyed.manifestHead.epoch).toBe(2);

  // Moving any system container or creating one beneath a non-root child is
  // rejected by container manifest verification before persistence.
  const destination = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const destinationBundle = accessManifestFromResponse(destination);
  const { response: moveResponse } = await postContainerMove({
    destinationAncestors: [root.bundle],
    destinationParent: destination,
    head: rekeyed,
    previousAncestors: [root.bundle],
    signer: owner,
  });
  expect(moveResponse.status).toBe(400);

  const { response: nonRootCreateResponse } = await postCompositeCreate({
    parent: destinationBundle,
    parentContainerPath: [root.bundle, destinationBundle],
    parentKekState: kekStateFromResponse(destination),
    signer: owner,
    systemSlot: rosterSlot,
  });
  expect(nonRootCreateResponse.status).toBe(400);

  // Adding a non-Admins direct grant on the roster-profile container fails 403.
  const shareResponse = await postContainerUserGrant({
    accessLevel: "read",
    ancestors: [root.bundle],
    head: rekeyed,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  });
  expect(shareResponse.status).toBe(403);
  expect(await shareResponse.json()).toEqual({ error: ROSTER_POLICY_ERROR });
});

test("a pre-existing roster-profile container with multiple stray direct grants recovers via sequential revokes", async () => {
  const { organizationId, owner, root } = await arrangeOwnerRoot();
  const firstRecipient = await registeredUser();
  const secondRecipient = await registeredUser();
  const { container: roster } = await createCompositeContainer({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
    systemSlot: organizationRosterProfileContainerSystemSlot(organizationId),
  });
  const rosterBundle = accessManifestFromResponse(roster);
  const firstGrantRequest = await buildGrantRequest({
    parentKekState: root.kekState,
    previous: rosterBundle,
    previousContainerPath: [root.bundle, rosterBundle],
    previousKekState: kekStateFromResponse(roster),
    recipient: firstRecipient,
    signer: owner,
  });
  const firstViolating = await storeLegacyDirectUserGrantMutation({
    containerManifestHistory: [rosterBundle],
    parent: root.bundle,
    parentKekState: root.kekState,
    previous: rosterBundle,
    request: firstGrantRequest,
    signer: owner,
  });
  const secondGrantRequest = await buildGrantRequest({
    parentKekState: root.kekState,
    previous: firstViolating.bundle,
    previousContainerPath: [root.bundle, firstViolating.bundle],
    previousKekState: firstViolating.kekState,
    recipient: secondRecipient,
    signer: owner,
  });
  // Seed two stray direct user grants directly, simulating pre-policy state.
  const twoStrayGrants = await storeLegacyDirectUserGrantMutation({
    containerManifestHistory: [rosterBundle, firstViolating.bundle],
    parent: root.bundle,
    parentKekState: root.kekState,
    previous: firstViolating.bundle,
    request: secondGrantRequest,
    signer: owner,
  });

  // Rekeying while stray direct grants remain is rejected with 403.
  const blockedRekeyTwo = await postMutation({
    path: `/containers/${roster.containerId}/rekey`,
    request: await buildRekeyRequest({
      parentKekState: root.kekState,
      previous: twoStrayGrants.bundle,
      previousContainerPath: [root.bundle, twoStrayGrants.bundle],
      previousKekState: twoStrayGrants.kekState,
      signer: owner,
    }),
    token: owner.token,
  });
  expect({
    body: await blockedRekeyTwo.json(),
    status: blockedRekeyTwo.status,
  }).toEqual({
    body: { error: ROSTER_POLICY_ERROR },
    status: 403,
  });

  // Revoking the first stray grant shrinks the non-compliant set (2 -> 1)
  // and succeeds rather than wedging the container.
  const firstRevoke = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${roster.containerId}/revoke`,
      request: await buildRevokeRequest({
        parentKekState: root.kekState,
        previous: twoStrayGrants.bundle,
        previousContainerPath: [root.bundle, twoStrayGrants.bundle],
        previousKekState: twoStrayGrants.kekState,
        revokedUser: firstRecipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );

  // Rekeying is still blocked while the second stray grant remains.
  const { response: blockedRekeyOne } = await postContainerRekey({
    ancestors: [root.bundle],
    head: firstRevoke,
    parentKekState: root.kekState,
    signer: owner,
  });
  expect(blockedRekeyOne.status).toBe(403);
  expect(await blockedRekeyOne.json()).toEqual({ error: ROSTER_POLICY_ERROR });

  // Revoking the final stray grant restores compliance so rekeys succeed.
  const secondRevoke = await revokeUser({
    ancestors: [root.bundle],
    head: firstRevoke,
    parentKekState: root.kekState,
    revokedUser: secondRecipient,
    signer: owner,
  });
  const recoveredRekey = await rekeyContainer({
    ancestors: [root.bundle],
    head: secondRevoke,
    parentKekState: root.kekState,
    signer: owner,
  });
  expect(recoveredRekey.manifestHead.epoch).toBe(6);
});
