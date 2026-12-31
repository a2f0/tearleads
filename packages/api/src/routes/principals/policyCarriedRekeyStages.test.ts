import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  carriedRekeyStages,
  principalPolicyMutationAcknowledgements,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  isCommitOrganizationGroupPolicyResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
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
import {
  fetchContainerProjection,
  rekeyPureApiContainer,
} from "../../../test/helpers/containers/pureApiContainerOps";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { prepareRotation } from "../../../test/helpers/principals/policyRotationFixture";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principals/principalHistoryRequest";
import {
  getDefaultOrganizationId,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";
import { registerUser } from "../../../test/helpers/registerUser";
import { getCurrentContainerKeyEpoch } from "../../access/read/containerKekStore";
import { routeApp } from "../../routeApp";

test("principal policy commit promotes a carried-rekey stage, deletes it, and replays exact acknowledgements", async () => {
  const grantee = createTestUser();
  await registerUser(grantee);
  await authenticate(grantee);

  let tree: {
    lower: string;
    upper: string;
    upperBundle: Awaited<
      ReturnType<typeof accessManifestFromContainerResponse>
    >;
    upperKek: Awaited<ReturnType<typeof kekStateFromContainerResponse>>;
  } | null = null;
  const prepared = await prepareRotation({
    beforeSigning: async (owner, root) => {
      const upper = await createChildContainer({ parent: root, signer: owner });
      const upperBundle = await accessManifestFromContainerResponse(upper);
      const upperKek = await kekStateFromContainerResponse(upper);
      const lower = await createChildContainer({
        parent: { bundle: upperBundle, kekState: upperKek },
        parentPath: [root.bundle],
        signer: owner,
      });
      const lowerBundle = await accessManifestFromContainerResponse(lower);
      const granted = await routeApp.request(
        `/containers/${lower.containerId}/share`,
        {
          body: JSON.stringify(
            await buildContainerGrantRequest({
              parentKekState: upperKek,
              previous: lowerBundle,
              previousContainerPath: [root.bundle, upperBundle, lowerBundle],
              previousKekState: await kekStateFromContainerResponse(lower),
              recipient: grantee,
              signer: owner,
            }),
          ),
          headers: carriedRekeyStageHeaders(owner.token),
          method: "POST",
        },
      );
      expect(granted.status).toBe(200);
      tree = {
        lower: lower.containerId,
        upper: upper.containerId,
        upperBundle,
        upperKek,
      };
      return root;
    },
  });
  invariant(tree, "expected tree");
  const { upper, upperBundle, upperKek } = tree;
  const organizationId = await getDefaultOrganizationId(prepared.owner.userId);
  const groupId = prepared.nextPolicy.principalId;

  const carriedUpper = await buildRekeyRequest({
    parentKekState: prepared.rootRekey.kekState,
    previous: upperBundle,
    previousContainerPath: [prepared.rootRekey.bundle, upperBundle],
    previousKekState: upperKek,
    replacementPrincipalPolicy: prepared.nextPolicy,
    signer: prepared.owner,
  });

  const commitPolicyWithStage = (
    stageId: string,
    containerMutations = prepared.containerMutations,
    request?: typeof requestPreparedPrincipalPolicy,
  ) =>
    submitOrganizationGroupPolicyCommit({
      actor: prepared.owner,
      groupId,
      groupPolicy: {
        ...prepared.signed,
        carriedRekeyStageId: stageId,
        containerMutations,
      },
      organizationId,
      ...(request ? { request } : {}),
    });

  // Open stage bound to `principal_policy`; promoting before upload fails 409 incomplete.
  const stage = await expectCarriedRekeyStageStatus(
    await openCarriedRekeyStage(prepared.owner.token, {
      expectedContainerIds: [upper],
      organizationId,
      targetKind: "principal_policy",
      targetPrincipalId: groupId,
    }),
    201,
  );
  const incompleteCommit = await commitPolicyWithStage(stage.stageId);
  expect(incompleteCommit.status).toBe(409);
  expect(await incompleteCommit.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.incomplete,
    missingContainerIds: [upper],
  });

  const uploadedBody = await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(
      prepared.owner.token,
      stage.stageId,
      [{ containerId: upper, request: carriedUpper }],
    ),
    200,
  );
  // Pre-commit inspection recognizes the speculative next version of the target
  // group policy and does not falsely mark `upper` stale.
  expect(uploadedBody.missingContainerIds).toEqual([]);
  expect(uploadedBody.staleContainerIds).toEqual([]);

  // Concurrently advance `upper` so policy commit returns 409 stale with staleContainerIds.
  expect(await rekeyPureApiContainer(prepared.owner, upper)).not.toBeNull();
  const staleCommit = await commitPolicyWithStage(stage.stageId);
  expect(staleCommit.status).toBe(409);
  expect(await staleCommit.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.stale,
    staleContainerIds: [upper],
  });

  // Re-sign `upper` from its new head and replace the staged entry.
  const refreshedUpperProj = await fetchContainerProjection(
    prepared.owner,
    upper,
  );
  const refreshedCarriedUpper = await buildRekeyRequest({
    parentKekState: prepared.rootRekey.kekState,
    previous: refreshedUpperProj.bundle,
    previousContainerPath: [
      prepared.rootRekey.bundle,
      refreshedUpperProj.bundle,
    ],
    previousKekState: refreshedUpperProj.kekState,
    replacementPrincipalPolicy: prepared.nextPolicy,
    signer: prepared.owner,
  });
  const refreshedUpload = await expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(
      prepared.owner.token,
      stage.stageId,
      [{ containerId: upper, request: refreshedCarriedUpper }],
    ),
    200,
  );
  expect(refreshedUpload.staleContainerIds).toEqual([]);

  // Mutual exclusion: cannot combine `carriedRekeyStageId` with inline carried rekeys.
  const mixed = await commitPolicyWithStage(stage.stageId, [
    ...prepared.containerMutations,
    carriedUpper,
  ]);
  expect(mixed.status).toBe(400);

  // Target mismatch: committing with a stage targeting a container rotation returns 409.
  const wrongTargetStage = await expectCarriedRekeyStageStatus(
    await openCarriedRekeyStage(prepared.owner.token, {
      expectedContainerIds: [upper],
      organizationId,
      targetContainerId: prepared.root.kekState.containerId,
      targetKind: "container_rotation",
    }),
    201,
  );
  const mismatched = await commitPolicyWithStage(wrongTargetStage.stageId);
  expect(mismatched.status).toBe(409);
  expect(await mismatched.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.targetMismatch,
  });

  // Promote the `principal_policy` stage atomically with the direct rematerializations.
  let originalRequest: { path: string; init: RequestInit } | undefined;
  const committed = await commitPolicyWithStage(
    stage.stageId,
    prepared.containerMutations,
    (path, init) => {
      originalRequest = { init, path };
      return requestPreparedPrincipalPolicy(path, init);
    },
  );
  expect(committed.status, (await committed.clone().text()).slice(0, 300)).toBe(
    200,
  );
  const committedBody: unknown = await committed.json();
  invariant(
    isCommitOrganizationGroupPolicyResponse(committedBody) && originalRequest,
    "expected committed policy response",
  );
  expect(
    committedBody.groupPolicy.containerMutations.map(
      (item) => item.containerId,
    ),
  ).toContain(upper);
  const upperEpoch = await getCurrentContainerKeyEpoch(upper, db);
  expect(upperEpoch?.parentContainerKeyEpochId).toBe(
    prepared.rootRekey.kekState.containerKeyEpochId,
  );
  // Stage was atomically deleted inside the commit transaction.
  expect(
    await db
      .select({ id: carriedRekeyStages.id })
      .from(carriedRekeyStages)
      .where(eq(carriedRekeyStages.id, stage.stageId)),
  ).toEqual([]);

  // Exact replay succeeds even though the stage row has already been deleted.
  const replayed = await requestPreparedPrincipalPolicy(
    originalRequest.path,
    originalRequest.init,
  );
  expect(replayed.status, (await replayed.clone().text()).slice(0, 300)).toBe(
    200,
  );
  expect(await replayed.json()).toEqual(committedBody);

  // Deleting a staged acknowledgement breaks exact replay (fails closed 409).
  await db
    .delete(principalPolicyMutationAcknowledgements)
    .where(eq(principalPolicyMutationAcknowledgements.containerId, upper));
  const tamperedReplay = await requestPreparedPrincipalPolicy(
    originalRequest.path,
    originalRequest.init,
  );
  expect(tamperedReplay.status).toBe(409);
}, 60_000);
