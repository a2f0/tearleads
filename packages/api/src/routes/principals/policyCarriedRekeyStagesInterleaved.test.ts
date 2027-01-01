import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import {
  expectCarriedRekeyStageStatus,
  openCarriedRekeyStage,
  uploadCarriedRekeyStageChunkRequest,
} from "../../../test/helpers/containers/carriedRekeyStages";
import { buildContainerGrantRequest } from "../../../test/helpers/containers/containerGrantMutation";
import { buildRekeyRequest } from "../../../test/helpers/containers/containerMutationRotations";
import { buildGroupGrantRequestWithBundle } from "../../../test/helpers/containers/containerShareRequests";
import { deriveRotatedContainerState } from "../../../test/helpers/containers/pureApiContainerOps";
import { withStoredContainerMutation } from "../../../test/helpers/containers/storedContainerMutation";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { putGroupPrincipalPolicy } from "../../../test/helpers/principals/groupPolicyContainerCommits";
import {
  commitAndCapturePreparedPolicy,
  expectExactPreparedPolicyReplay,
} from "../../../test/helpers/principals/policyRotationFixture";
import {
  createSignedPrincipalState,
  getDefaultOrganizationId,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";
import { deriveVerifiedSuccessorPolicy } from "../../../test/helpers/principals/principalPolicyFixture";
import { postContainerMutationAs } from "../../../test/helpers/principals/principalRouteFixtures";
import { getCurrentContainerKeyEpoch } from "../../access/read/containerKekStore";

async function unwrapContainerState(
  response: Parameters<typeof kekStateFromContainerResponse>[0],
) {
  return {
    bundle: await accessManifestFromContainerResponse(response),
    containerId: response.containerId,
    kekState: await kekStateFromContainerResponse(response),
  };
}

test("interleaved direct -> staged -> direct principal policy commit schedules parent-first and replays identically", async () => {
  const owner = createTestUser();
  const grantee = createTestUser();
  await registerAndAuthenticateUsers(owner, grantee);

  const root = await bootstrapRoot(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const top = await unwrapContainerState(
    await createChildContainer({ parent: root, signer: owner }),
  );
  const sibling = await unwrapContainerState(
    await createChildContainer({ parent: root, signer: owner }),
  );
  const intermediate = await unwrapContainerState(
    await createChildContainer({
      parent: { bundle: top.bundle, kekState: top.kekState },
      parentPath: [root.bundle],
      signer: owner,
    }),
  );
  const grandchild = await unwrapContainerState(
    await createChildContainer({
      parent: { bundle: intermediate.bundle, kekState: intermediate.kekState },
      parentPath: [root.bundle, top.bundle],
      signer: owner,
    }),
  );
  const leaf = await unwrapContainerState(
    await createChildContainer({
      parent: { bundle: grandchild.bundle, kekState: grandchild.kekState },
      parentPath: [root.bundle, top.bundle, intermediate.bundle],
      signer: owner,
    }),
  );

  // Direct user grant on `leaf` makes `intermediate` an owed carried level.
  const leafShare = await postContainerMutationAs(
    owner,
    `/containers/${leaf.containerId}/share`,
    await buildContainerGrantRequest({
      parentKekState: grandchild.kekState,
      previous: leaf.bundle,
      previousContainerPath: [
        root.bundle,
        top.bundle,
        intermediate.bundle,
        grandchild.bundle,
        leaf.bundle,
      ],
      previousKekState: leaf.kekState,
      recipient: grantee,
      signer: owner,
    }),
  );
  expect(leafShare.status).toBe(200);

  // Group G holds direct grants on `top`, `grandchild` (skipping `intermediate`),
  // and unrelated `sibling`, granted together in policy v2 at a stable keyEpoch.
  const groupId = crypto.randomUUID();
  const groupKem = generateKemSeedAndKeyPair();
  const initialGroup = await putGroupPrincipalPolicy({
    actor: owner,
    principalId: groupId,
    principalKem: groupKem,
  });
  const grantedBoth = await putGroupPrincipalPolicy({
    actor: owner,
    grants: [
      { accessLevel: "write", containerId: top.containerId },
      { accessLevel: "write", containerId: grandchild.containerId },
      { accessLevel: "write", containerId: sibling.containerId },
    ],
    keyEpoch: initialGroup.policy.keyEpoch,
    members: initialGroup.policy.projection.map((member) => ({
      userId: member.userId,
    })),
    prepareContainerMutations: async ({ policy, reference }) => {
      const buildGrant = (
        target: typeof top,
        parentKekState: typeof root.kekState,
        previousContainerPath: Parameters<
          typeof buildGroupGrantRequestWithBundle
        >[0]["previousContainerPath"],
      ) =>
        buildGroupGrantRequestWithBundle({
          accessLevel: "write",
          parentKekState,
          previous: target.bundle,
          previousContainerPath,
          previousKekState: target.kekState,
          principalPolicy: policy,
          principalReference: reference,
          signer: owner,
        });
      const topGrant = await buildGrant(top, root.kekState, [
        root.bundle,
        top.bundle,
      ]);
      const grandchildGrant = await buildGrant(
        grandchild,
        intermediate.kekState,
        [root.bundle, topGrant.bundle, intermediate.bundle, grandchild.bundle],
      );
      const siblingGrant = await buildGrant(sibling, root.kekState, [
        root.bundle,
        sibling.bundle,
      ]);
      return [topGrant.request, grandchildGrant.request, siblingGrant.request];
    },
    prevStateHash: initialGroup.stateHash,
    principalId: groupId,
    principalKem: groupKem,
    projection: [...initialGroup.policy.projection],
    version: initialGroup.policy.version + 1,
  });
  const topSharedRes = grantedBoth.containerMutations[0];
  const grandchildSharedRes = grantedBoth.containerMutations[1];
  const siblingSharedRes = grantedBoth.containerMutations[2];
  invariant(
    topSharedRes && grandchildSharedRes && siblingSharedRes,
    "expected all three group grant mutations",
  );
  const topShared = await unwrapContainerState(
    await withStoredContainerMutation(topSharedRes),
  );
  const grandchildShared = await unwrapContainerState(
    await withStoredContainerMutation(grandchildSharedRes),
  );
  const siblingShared = await unwrapContainerState(
    await withStoredContainerMutation(siblingSharedRes),
  );

  // Rotate Group G's key epoch: `top` and `grandchild` are inline direct
  // rematerializations; `intermediate` sits between them in the stage.
  const currentPolicy = grantedBoth.policy;
  const signedNext = await createSignedPrincipalState({
    grants: [...currentPolicy.grants],
    keyEpoch: currentPolicy.keyEpoch + 1,
    members: currentPolicy.projection.map((member) => ({
      userId: member.userId,
    })),
    prevStateHash: currentPolicy.stateHash,
    principalId: groupId,
    principalKem: generateKemSeedAndKeyPair(),
    principalType: "group",
    projection: [...currentPolicy.projection],
    signerUserId: owner.userId,
    signerUserKeyFingerprint: owner.fingerprint,
    signingPrivateKey: owner.signing.signingPrivateKey,
    version: currentPolicy.version + 1,
  });
  const nextPolicy = await deriveVerifiedSuccessorPolicy({
    currentPolicy,
    previousHistory: [
      {
        grants: currentPolicy.grants,
        projection: currentPolicy.projection,
        state: currentPolicy.state,
      },
    ],
    signedState: signedNext,
  });

  const buildPolicyRekey = (
    target: typeof topShared,
    parentKekState: typeof root.kekState,
    previousContainerPath: Parameters<
      typeof buildRekeyRequest
    >[0]["previousContainerPath"],
  ) =>
    buildRekeyRequest({
      parentKekState,
      previous: target.bundle,
      previousContainerPath,
      previousKekState: target.kekState,
      replacementPrincipalPolicy: nextPolicy,
      signer: owner,
    });

  const topRekeyReq = await buildPolicyRekey(topShared, root.kekState, [
    root.bundle,
    topShared.bundle,
  ]);
  const topRotated = await deriveRotatedContainerState({
    parentBundle: root.bundle,
    parentKekState: root.kekState,
    paths: [[root.bundle, topShared.bundle]],
    previous: topShared.bundle,
    replacementPrincipalPolicy: nextPolicy,
    request: topRekeyReq,
  });

  const intermediatePath = [
    root.bundle,
    topRotated.bundle,
    intermediate.bundle,
  ];
  const intermediateRekeyReq = await buildPolicyRekey(
    intermediate,
    topRotated.kekState,
    intermediatePath,
  );
  const intermediateRotated = await deriveRotatedContainerState({
    parentBundle: topRotated.bundle,
    parentKekState: topRotated.kekState,
    paths: [intermediatePath],
    previous: intermediate.bundle,
    replacementPrincipalPolicy: nextPolicy,
    request: intermediateRekeyReq,
  });

  const grandchildRekeyReq = await buildPolicyRekey(
    grandchildShared,
    intermediateRotated.kekState,
    [
      root.bundle,
      topRotated.bundle,
      intermediateRotated.bundle,
      grandchildShared.bundle,
    ],
  );

  const siblingRekeyReq = await buildPolicyRekey(siblingShared, root.kekState, [
    root.bundle,
    siblingShared.bundle,
  ]);

  const stage = await expectCarriedRekeyStageStatus(
    await openCarriedRekeyStage(owner.token, {
      expectedContainerIds: [intermediate.containerId],
      organizationId,
      targetKind: "principal_policy",
      targetPrincipalId: groupId,
    }),
    201,
  );
  await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(owner.token, stage.stageId, [
      { containerId: intermediate.containerId, request: intermediateRekeyReq },
    ]),
    200,
  );

  // Submit unrelated `sibling` AFTER `grandchild` in inline order `[top, grandchild, sibling]`.
  const { committedBody, originalRequest } =
    await commitAndCapturePreparedPolicy((request) =>
      submitOrganizationGroupPolicyCommit({
        actor: owner,
        groupId,
        groupPolicy: {
          ...signedNext,
          carriedRekeyStageId: stage.stageId,
          containerMutations: [
            topRekeyReq,
            grandchildRekeyReq,
            siblingRekeyReq,
          ],
        },
        organizationId,
        request,
      }),
    );
  // Exact topological parent-first order preserving inline submission order:
  // top (inline) -> intermediate (staged) -> grandchild (inline) -> sibling (inline).
  expect(
    committedBody.groupPolicy.containerMutations.map(
      (item) => item.containerId,
    ),
  ).toEqual([
    top.containerId,
    intermediate.containerId,
    grandchild.containerId,
    sibling.containerId,
  ]);
  const [intermediateEpoch, grandchildEpoch] = await Promise.all([
    getCurrentContainerKeyEpoch(intermediate.containerId, db),
    getCurrentContainerKeyEpoch(grandchild.containerId, db),
  ]);
  expect(intermediateEpoch?.parentContainerKeyEpochId).toBe(
    topRotated.kekState.containerKeyEpochId,
  );
  expect(grandchildEpoch?.parentContainerKeyEpochId).toBe(
    intermediateRotated.kekState.containerKeyEpochId,
  );

  // Exact replay after stage deletion returns the identical interleaved acknowledgements.
  await expectExactPreparedPolicyReplay(originalRequest, committedBody);
}, 120_000);
