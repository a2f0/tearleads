import { expect } from "bun:test";
import {
  derivePrincipalRecipientKeyEpochId,
  generateKemSeedAndKeyPair,
} from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { organizationRosterProfileContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { isContainerCreateWithMetadataDocumentResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containerCreateRequests";
import {
  organizationIdForContainer,
  storeLegacyDirectUserGrantMutation,
} from "../../../test/helpers/containerManifests";
import {
  asVerifiedContainerManifest,
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
} from "../../../test/helpers/containerMutationRotations";
import {
  accessManifestFromResponse,
  createChild,
  expectMutationSuccess,
  kekStateFromResponse,
  postJson,
  postMutation,
  test,
} from "../../../test/helpers/containerMutationRoutes";
import {
  buildGrantRequest,
  buildGroupGrantRequest,
} from "../../../test/helpers/containerShareRequests";
import { putGroupPrincipalPolicy } from "../../../test/helpers/groupPolicyContainerCommits";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { buildGroupMembershipContainerMutations } from "../../../test/helpers/organizationMembershipGrants";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import { withStoredContainerMutation } from "../../../test/helpers/storedContainerMutation";

test("Admins rotation rekeys its built-in grant without changing access", async () => {
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const root = await bootstrapRoot(owner);
  const rootManifest = asVerifiedContainerManifest(root.bundle);
  const adminGrant = rootManifest.state.directGrants.find(
    (grant) => grant.subjectType === "group" && grant.accessLevel === "admin",
  );
  invariant(adminGrant, "expected root admin group grant");
  const adminPolicy = root.principalPolicies?.find(
    (policy) =>
      policy.principalType === adminGrant.subjectType &&
      policy.principalId === adminGrant.subjectId,
  );
  invariant(adminPolicy, "expected root admin group policy");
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
    const owner = createTestUser();
    await registerAndAuthenticate(owner);
    const root = await bootstrapRoot(owner);
    const rootManifest = asVerifiedContainerManifest(root.bundle);
    const adminGrant = rootManifest.state.directGrants.find(
      (grant) => grant.subjectType === "group" && grant.accessLevel === "admin",
    );
    invariant(adminGrant, "expected root admin group grant");
    const adminReference = rootManifest.state.referencedPrincipalHeads.find(
      (reference) =>
        reference.principalType === adminGrant.subjectType &&
        reference.principalId === adminGrant.subjectId,
    );
    invariant(adminReference, "expected root admin group reference");
    const adminPolicy = root.principalPolicies?.find(
      (policy) =>
        policy.principalType === adminGrant.subjectType &&
        policy.principalId === adminGrant.subjectId,
    );
    invariant(adminPolicy, "expected root admin group policy");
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
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const root = await bootstrapRoot(owner);
  const rootManifest = asVerifiedContainerManifest(root.bundle);
  const adminGrant = rootManifest.state.directGrants.find(
    (grant) => grant.subjectType === "group" && grant.accessLevel === "admin",
  );
  invariant(adminGrant, "expected root admin group grant");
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
  const owner = createTestUser();
  const recipient = createTestUser();
  await registerAndAuthenticate(owner);
  await registerAndAuthenticate(recipient);
  const root = await bootstrapRoot(owner);
  const organizationId = await organizationIdForContainer(
    owner.rootContainerId,
  );
  const rosterSlot =
    organizationRosterProfileContainerSystemSlot(organizationId);

  const rosterCreateRequest = await buildCreateRequest({
    containerId: crypto.randomUUID(),
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
    systemSlot: rosterSlot,
  });
  const rosterCreateResponse = await postJson({
    path: "/containers/with-metadata-document",
    request: await withMetadataDocumentForCreate({
      container: rosterCreateRequest,
      parent: root.bundle,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(rosterCreateResponse.status).toBe(200);
  const rosterCreateBody = await rosterCreateResponse.json();
  if (!isContainerCreateWithMetadataDocumentResponse(rosterCreateBody)) {
    throw new Error("Expected composite container create response");
  }
  const roster = await withStoredContainerMutation(rosterCreateBody.container);

  // Rekeying a compliant roster-profile container under root succeeds.
  const rekeyed = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${roster.containerId}/rekey`,
      request: await buildRekeyRequest({
        parentKekState: root.kekState,
        previous: accessManifestFromResponse(roster),
        previousContainerPath: [
          root.bundle,
          accessManifestFromResponse(roster),
        ],
        previousKekState: kekStateFromResponse(roster),
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  expect(rekeyed.manifestHead.epoch).toBe(2);

  const rekeyedBundle = accessManifestFromResponse(rekeyed);
  const rekeyedKek = kekStateFromResponse(rekeyed);

  // Moving any system container or creating one beneath a non-root child is
  // rejected by container manifest verification before persistence.
  const destination = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const destinationBundle = accessManifestFromResponse(destination);
  const destinationKek = kekStateFromResponse(destination);
  const moveResponse = await postMutation({
    path: `/containers/${roster.containerId}/move`,
    request: await buildMoveRequest({
      destinationParent: destinationBundle,
      destinationParentKekState: destinationKek,
      destinationParentPath: [root.bundle, destinationBundle],
      previous: rekeyedBundle,
      previousContainerPath: [root.bundle, rekeyedBundle],
      previousKekState: rekeyedKek,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(moveResponse.status).toBe(400);

  const nonRootCreateResponse = await postJson({
    path: "/containers/with-metadata-document",
    request: await withMetadataDocumentForCreate({
      container: await buildCreateRequest({
        containerId: crypto.randomUUID(),
        parent: destinationBundle,
        parentContainerPath: [root.bundle, destinationBundle],
        parentKekState: destinationKek,
        signer: owner,
        systemSlot: rosterSlot,
      }),
      parent: destinationBundle,
      parentContainerPath: [root.bundle, destinationBundle],
      signer: owner,
    }),
    token: owner.token,
  });
  expect(nonRootCreateResponse.status).toBe(400);

  // Adding a non-Admins direct grant on the roster-profile container fails 403.
  const shareResponse = await postMutation({
    path: `/containers/${roster.containerId}/share`,
    request: await buildGrantRequest({
      parentKekState: root.kekState,
      previous: rekeyedBundle,
      previousContainerPath: [root.bundle, rekeyedBundle],
      previousKekState: rekeyedKek,
      recipient,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(shareResponse.status).toBe(403);
  expect(await shareResponse.json()).toEqual({ error: ROSTER_POLICY_ERROR });
});

test("a pre-existing roster-profile container with multiple stray direct grants recovers via sequential revokes", async () => {
  const owner = createTestUser();
  const firstRecipient = createTestUser();
  const secondRecipient = createTestUser();
  await registerAndAuthenticate(owner);
  await registerAndAuthenticate(firstRecipient);
  await registerAndAuthenticate(secondRecipient);
  const root = await bootstrapRoot(owner);
  const organizationId = await organizationIdForContainer(
    owner.rootContainerId,
  );
  const rosterResp = await postJson({
    path: "/containers/with-metadata-document",
    request: await withMetadataDocumentForCreate({
      container: await buildCreateRequest({
        containerId: crypto.randomUUID(),
        parent: root.bundle,
        parentKekState: root.kekState,
        signer: owner,
        systemSlot:
          organizationRosterProfileContainerSystemSlot(organizationId),
      }),
      parent: root.bundle,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(rosterResp.status).toBe(200);
  const rosterRespBody = await rosterResp.json();
  if (!isContainerCreateWithMetadataDocumentResponse(rosterRespBody)) {
    throw new Error("Expected composite container create response");
  }
  const roster = await withStoredContainerMutation(rosterRespBody.container);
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
  const afterFirstRevokeBundle = accessManifestFromResponse(firstRevoke);
  const afterFirstRevokeKek = kekStateFromResponse(firstRevoke);

  // Rekeying is still blocked while the second stray grant remains.
  const blockedRekeyOne = await postMutation({
    path: `/containers/${roster.containerId}/rekey`,
    request: await buildRekeyRequest({
      parentKekState: root.kekState,
      previous: afterFirstRevokeBundle,
      previousContainerPath: [root.bundle, afterFirstRevokeBundle],
      previousKekState: afterFirstRevokeKek,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(blockedRekeyOne.status).toBe(403);
  expect(await blockedRekeyOne.json()).toEqual({ error: ROSTER_POLICY_ERROR });

  // Revoking the final stray grant restores compliance so rekeys succeed.
  const secondRevoke = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${roster.containerId}/revoke`,
      request: await buildRevokeRequest({
        parentKekState: root.kekState,
        previous: afterFirstRevokeBundle,
        previousContainerPath: [root.bundle, afterFirstRevokeBundle],
        previousKekState: afterFirstRevokeKek,
        revokedUser: secondRecipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  const recoveredRekey = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${roster.containerId}/rekey`,
      request: await buildRekeyRequest({
        parentKekState: root.kekState,
        previous: accessManifestFromResponse(secondRevoke),
        previousContainerPath: [
          root.bundle,
          accessManifestFromResponse(secondRevoke),
        ],
        previousKekState: kekStateFromResponse(secondRevoke),
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  expect(recoveredRekey.manifestHead.epoch).toBe(6);
});
