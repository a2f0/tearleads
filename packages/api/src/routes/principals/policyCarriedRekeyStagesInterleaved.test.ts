import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import { isCommitOrganizationGroupPolicyResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  carriedRekeyStageHeaders,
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
import { putGroupPrincipalPolicy } from "../../../test/helpers/principals/groupPolicyContainerCommits";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principals/principalHistoryRequest";
import {
  createSignedPrincipalState,
  getDefaultOrganizationId,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";
import { deriveVerifiedSuccessorPolicy } from "../../../test/helpers/principals/principalPolicyFixture";
import { registerUser } from "../../../test/helpers/registerUser";
import { getCurrentContainerKeyEpoch } from "../../access/read/containerKekStore";
import { routeApp } from "../../routeApp";

test("interleaved direct -> staged -> direct principal policy commit schedules parent-first and replays identically", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const grantee = createTestUser();
  await registerUser(grantee);
  await authenticate(grantee);

  const root = await bootstrapRoot(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const top = await createChildContainer({ parent: root, signer: owner });
  const topBundle = await accessManifestFromContainerResponse(top);
  const topKek = await kekStateFromContainerResponse(top);
  const sibling = await createChildContainer({ parent: root, signer: owner });
  const siblingBundle = await accessManifestFromContainerResponse(sibling);
  const siblingKek = await kekStateFromContainerResponse(sibling);
  const intermediate = await createChildContainer({
    parent: { bundle: topBundle, kekState: topKek },
    parentPath: [root.bundle],
    signer: owner,
  });
  const intermediateBundle =
    await accessManifestFromContainerResponse(intermediate);
  const intermediateKek = await kekStateFromContainerResponse(intermediate);
  const grandchild = await createChildContainer({
    parent: { bundle: intermediateBundle, kekState: intermediateKek },
    parentPath: [root.bundle, topBundle],
    signer: owner,
  });
  const grandchildBundle =
    await accessManifestFromContainerResponse(grandchild);
  const grandchildKek = await kekStateFromContainerResponse(grandchild);
  const leaf = await createChildContainer({
    parent: { bundle: grandchildBundle, kekState: grandchildKek },
    parentPath: [root.bundle, topBundle, intermediateBundle],
    signer: owner,
  });
  const leafBundle = await accessManifestFromContainerResponse(leaf);

  // Direct user grant on `leaf` makes `intermediate` an owed carried level.
  const leafShare = await routeApp.request(
    `/containers/${leaf.containerId}/share`,
    {
      body: JSON.stringify(
        await buildContainerGrantRequest({
          parentKekState: grandchildKek,
          previous: leafBundle,
          previousContainerPath: [
            root.bundle,
            topBundle,
            intermediateBundle,
            grandchildBundle,
            leafBundle,
          ],
          previousKekState: await kekStateFromContainerResponse(leaf),
          recipient: grantee,
          signer: owner,
        }),
      ),
      headers: carriedRekeyStageHeaders(owner.token),
      method: "POST",
    },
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
      const topGrant = await buildGroupGrantRequestWithBundle({
        accessLevel: "write",
        parentKekState: root.kekState,
        previous: topBundle,
        previousContainerPath: [root.bundle, topBundle],
        previousKekState: topKek,
        principalPolicy: policy,
        principalReference: reference,
        signer: owner,
      });
      const grandchildGrant = await buildGroupGrantRequestWithBundle({
        accessLevel: "write",
        parentKekState: intermediateKek,
        previous: grandchildBundle,
        previousContainerPath: [
          root.bundle,
          topGrant.bundle,
          intermediateBundle,
          grandchildBundle,
        ],
        previousKekState: grandchildKek,
        principalPolicy: policy,
        principalReference: reference,
        signer: owner,
      });
      const siblingGrant = await buildGroupGrantRequestWithBundle({
        accessLevel: "write",
        parentKekState: root.kekState,
        previous: siblingBundle,
        previousContainerPath: [root.bundle, siblingBundle],
        previousKekState: siblingKek,
        principalPolicy: policy,
        principalReference: reference,
        signer: owner,
      });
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
  const topShared = await withStoredContainerMutation(topSharedRes);
  const grandchildShared =
    await withStoredContainerMutation(grandchildSharedRes);
  const siblingShared = await withStoredContainerMutation(siblingSharedRes);
  const topSharedBundle = await accessManifestFromContainerResponse(topShared);
  const topSharedKek = await kekStateFromContainerResponse(topShared);
  const grandchildSharedBundle =
    await accessManifestFromContainerResponse(grandchildShared);
  const grandchildSharedKek =
    await kekStateFromContainerResponse(grandchildShared);
  const siblingSharedBundle =
    await accessManifestFromContainerResponse(siblingShared);
  const siblingSharedKek = await kekStateFromContainerResponse(siblingShared);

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

  const topRekeyReq = await buildRekeyRequest({
    parentKekState: root.kekState,
    previous: topSharedBundle,
    previousContainerPath: [root.bundle, topSharedBundle],
    previousKekState: topSharedKek,
    replacementPrincipalPolicy: nextPolicy,
    signer: owner,
  });
  const topRotated = await deriveRotatedContainerState({
    parentBundle: root.bundle,
    parentKekState: root.kekState,
    paths: [[root.bundle, topSharedBundle]],
    previous: topSharedBundle,
    replacementPrincipalPolicy: nextPolicy,
    request: topRekeyReq,
  });

  const intermediatePath = [root.bundle, topRotated.bundle, intermediateBundle];
  const intermediateRekeyReq = await buildRekeyRequest({
    parentKekState: topRotated.kekState,
    previous: intermediateBundle,
    previousContainerPath: intermediatePath,
    previousKekState: intermediateKek,
    replacementPrincipalPolicy: nextPolicy,
    signer: owner,
  });
  const intermediateRotated = await deriveRotatedContainerState({
    parentBundle: topRotated.bundle,
    parentKekState: topRotated.kekState,
    paths: [intermediatePath],
    previous: intermediateBundle,
    replacementPrincipalPolicy: nextPolicy,
    request: intermediateRekeyReq,
  });

  const grandchildRekeyReq = await buildRekeyRequest({
    parentKekState: intermediateRotated.kekState,
    previous: grandchildSharedBundle,
    previousContainerPath: [
      root.bundle,
      topRotated.bundle,
      intermediateRotated.bundle,
      grandchildSharedBundle,
    ],
    previousKekState: grandchildSharedKek,
    replacementPrincipalPolicy: nextPolicy,
    signer: owner,
  });

  const siblingRekeyReq = await buildRekeyRequest({
    parentKekState: root.kekState,
    previous: siblingSharedBundle,
    previousContainerPath: [root.bundle, siblingSharedBundle],
    previousKekState: siblingSharedKek,
    replacementPrincipalPolicy: nextPolicy,
    signer: owner,
  });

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
  let originalRequest: { path: string; init: RequestInit } | undefined;
  const committed = await submitOrganizationGroupPolicyCommit({
    actor: owner,
    groupId,
    groupPolicy: {
      ...signedNext,
      carriedRekeyStageId: stage.stageId,
      containerMutations: [topRekeyReq, grandchildRekeyReq, siblingRekeyReq],
    },
    organizationId,
    request: (path, init) => {
      originalRequest = { init, path };
      return requestPreparedPrincipalPolicy(path, init);
    },
  });
  expect(committed.status, (await committed.clone().text()).slice(0, 300)).toBe(
    200,
  );
  const committedBody: unknown = await committed.json();
  invariant(
    isCommitOrganizationGroupPolicyResponse(committedBody) && originalRequest,
    "expected interleaved commit response",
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
  const replayed = await requestPreparedPrincipalPolicy(
    originalRequest.path,
    originalRequest.init,
  );
  expect(replayed.status, (await replayed.clone().text()).slice(0, 300)).toBe(
    200,
  );
  expect(await replayed.json()).toEqual(committedBody);
}, 120_000);
