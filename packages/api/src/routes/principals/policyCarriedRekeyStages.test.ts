import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  carriedRekeyStages,
  principalPolicyMutationAcknowledgements,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import {
  CARRIED_REKEY_STAGE_ERROR_CODES,
  isCarriedRekeyStageStatusResponse,
  isCommitOrganizationGroupPolicyResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import { buildContainerGrantRequest } from "../../../test/helpers/containerGrantMutation";
import { buildRekeyRequest } from "../../../test/helpers/containerMutationRotations";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  kekStateFromContainerResponse,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { prepareRotation } from "../../../test/helpers/policyRotationFixture";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principalHistoryRequest";
import {
  getDefaultOrganizationId,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principalPolicy";
import { registerUser } from "../../../test/helpers/registerUser";
import { getCurrentContainerKeyEpoch } from "../../access/read/containerKekStore";
import { routeApp } from "../../routeApp";

function authHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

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
          headers: authHeaders(owner.token),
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

  // Open stage bound to `principal_policy` and upload `upper`.
  const created = await routeApp.request("/containers/carried-rekey-stages", {
    body: JSON.stringify({
      expectedContainerIds: [upper],
      organizationId,
      targetKind: "principal_policy",
      targetPrincipalId: groupId,
    }),
    headers: authHeaders(prepared.owner.token),
    method: "POST",
  });
  expect(created.status).toBe(201);
  const stage: unknown = await created.json();
  invariant(isCarriedRekeyStageStatusResponse(stage), "expected stage status");

  const uploaded = await routeApp.request(
    `/containers/carried-rekey-stages/${stage.stageId}/chunks`,
    {
      body: JSON.stringify({
        entries: [{ containerId: upper, request: carriedUpper }],
      }),
      headers: authHeaders(prepared.owner.token),
      method: "PUT",
    },
  );
  expect(uploaded.status).toBe(200);
  const uploadedBody: unknown = await uploaded.json();
  invariant(
    isCarriedRekeyStageStatusResponse(uploadedBody),
    "expected uploaded status",
  );
  // Pre-commit inspection recognizes the speculative next version of the target
  // group policy and does not falsely mark `upper` stale.
  expect(uploadedBody.missingContainerIds).toEqual([]);
  expect(uploadedBody.staleContainerIds).toEqual([]);

  // Mutual exclusion: cannot combine `carriedRekeyStageId` with inline carried rekeys.
  const mixed = await submitOrganizationGroupPolicyCommit({
    actor: prepared.owner,
    groupId,
    groupPolicy: {
      ...prepared.signed,
      carriedRekeyStageId: stage.stageId,
      containerMutations: [...prepared.containerMutations, carriedUpper],
    },
    organizationId,
  });
  expect(mixed.status).toBe(400);

  // Target mismatch: committing with a stage targeting a container rotation returns 409.
  const wrongTargetStageRes = await routeApp.request(
    "/containers/carried-rekey-stages",
    {
      body: JSON.stringify({
        expectedContainerIds: [upper],
        organizationId,
        targetContainerId: prepared.root.kekState.containerId,
        targetKind: "container_rotation",
      }),
      headers: authHeaders(prepared.owner.token),
      method: "POST",
    },
  );
  expect(wrongTargetStageRes.status).toBe(201);
  const wrongTargetStage: unknown = await wrongTargetStageRes.json();
  invariant(
    isCarriedRekeyStageStatusResponse(wrongTargetStage),
    "expected wrong target stage",
  );
  const mismatched = await submitOrganizationGroupPolicyCommit({
    actor: prepared.owner,
    groupId,
    groupPolicy: {
      ...prepared.signed,
      carriedRekeyStageId: wrongTargetStage.stageId,
      containerMutations: prepared.containerMutations,
    },
    organizationId,
  });
  expect(mismatched.status).toBe(409);
  expect(await mismatched.json()).toMatchObject({
    code: CARRIED_REKEY_STAGE_ERROR_CODES.targetMismatch,
  });

  // Promote the `principal_policy` stage atomically with the direct rematerializations.
  let originalRequest: { path: string; init: RequestInit } | undefined;
  const committed = await submitOrganizationGroupPolicyCommit({
    actor: prepared.owner,
    groupId,
    groupPolicy: {
      ...prepared.signed,
      carriedRekeyStageId: stage.stageId,
      containerMutations: prepared.containerMutations,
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
