import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { principalStatePayloads } from "@tearleads/api-shared/schema";
import { buildMaterializedContainerRekeyPlan } from "@tearleads/client-sdk";
import { createTestUser } from "@tearleads/test-utils";
import {
  CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
  DOCUMENT_PROJECTION_ERROR_CODES,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { createAncestorSdkContext } from "../../../test/helpers/ancestorSdkRepair";
import {
  COLD_DOCUMENT_TEXT,
  coldRematerializeEncryptedDocument,
  createEncryptedColdDocument,
} from "../../../test/helpers/coldSdkRematerialization";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { deleteGroupRequest } from "../../../test/helpers/organizationGroup";
import { getDefaultOrganizationId } from "../../../test/helpers/organizationMembership";
import { loadVerifiedPrincipalPolicy } from "../../../test/helpers/principalPolicy";
import {
  getPolicy,
  registerAndAuthenticateUsers,
} from "../../../test/helpers/principalPolicyReadFixtures";
import { expectPublicProjectionPolicyEvidence } from "../../../test/helpers/projectionPolicyEvidenceAssertions";
import { recoverRegisteredRootKek } from "../../../test/helpers/registeredRootKek";
import {
  grantRootThroughRotatedReadGroup,
  signGroupSuccessor,
  submitSuccessor,
} from "../../../test/helpers/rotatedReadGroupGrant";
import {
  decodeServedContainerProjectionItem,
  decodeServedDocumentProjectionItem,
  queryContainerWriterProjectionRequest,
  queryDocumentWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { clearAccessManifestVerificationMarkers } from "../../../test/helpers/verificationMarkers";
import { clearProjectionDirectoryBindingsCache } from "../../workflows/principals/projectionDirectoryBindings";

test("a fresh SDK verifies container history after its group is deleted", async () => {
  const owner = createTestUser();
  const reader = createTestUser();
  await registerAndAuthenticateUsers(owner, reader);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  const granted = await grantRootThroughRotatedReadGroup({
    actor: owner,
    reader,
    root,
  });
  const document = await createEncryptedColdDocument({
    containerId: root.kekState.containerId,
    organizationId,
    owner,
    knownUsers: [reader],
  });
  const writer = await createAncestorSdkContext(owner, organizationId, reader);
  try {
    const successor = await signGroupSuccessor({
      actor: owner,
      current: await loadVerifiedPrincipalPolicy(db, "group", granted.groupId),
      grants: [],
    });
    writer.common.apiClient.revokeContainerResult = async (_id, request) => {
      request.principalPolicyRefs = request.principalPolicyRefs.filter(
        (ref) => ref.principalId !== granted.groupId,
      );
      return {
        ok: true,
        data: await submitSuccessor({
          actor: owner,
          containerMutation: request,
          groupId: granted.groupId,
          organizationId,
          successor,
        }),
      };
    };
    expect(
      await writer.containers.revokeRemoteContainer({
        ...writer.mutation,
        containerId: root.kekState.containerId,
        revokedSubject: { subjectType: "group", subjectId: granted.groupId },
      }),
    ).not.toBeNull();
  } finally {
    writer.close();
  }
  const deleted = await deleteGroupRequest({
    actor: owner,
    groupId: granted.groupId,
    organizationId,
  });
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect((await getPolicy(owner, "group", granted.groupId)).status).toBe(403);
  await clearAccessManifestVerificationMarkers();

  const recovered = await coldRematerializeEncryptedDocument({
    documentId: document.documentId,
    organizationId,
    owner,
    reader: owner,
    knownUsers: [reader],
  });
  expect(recovered.recoveredText).toBe(COLD_DOCUMENT_TEXT);
  expect(recovered.updateIds).toContain(document.updateId);
  const denied = await queryContainerWriterProjectionRequest(
    root.kekState.containerId,
    reader.token,
  );
  expect(denied.status).toBe(200);
  expect(
    decodeServedContainerProjectionItem(await denied.json()),
  ).toMatchObject({
    containerId: root.kekState.containerId,
    failure: expect.objectContaining({ status: 403 }),
  });
  let historicalDirectoryHash: string | undefined;
  const cold = await createAncestorSdkContext(owner, organizationId, reader);
  try {
    const previousProjection =
      await cold.common.apiClient.getContainerWriterProjection(
        root.kekState.containerId,
      );
    if (!previousProjection) throw new Error("Expected a readable projection");
    expectPublicProjectionPolicyEvidence(previousProjection.policyEvidence);
    historicalDirectoryHash =
      previousProjection.policyEvidence.organizationPayloads.find(
        ({ reference }) =>
          reference.stateHash !==
          previousProjection.policyEvidence.organization?.head.stateHash,
      )?.reference.stateHash;
    expect(
      previousProjection.policyEvidence.groups.some(
        (group) => group.head.principalId === granted.groupId,
      ),
    ).toBe(true);
    const materialized = await buildMaterializedContainerRekeyPlan({
      ...cold.common,
      previousProjection,
    });
    expect(materialized.plan.request).toBeDefined();
  } finally {
    cold.close();
  }
  // Only the historical directory is damaged. Current access still succeeds,
  // then the new evidence loader must map its failure to a coded conflict.
  if (!historicalDirectoryHash)
    throw new Error("Expected a bound historical directory");
  await db
    .update(principalStatePayloads)
    .set({ ciphertext: "invalid-directory" })
    .where(
      and(
        eq(principalStatePayloads.principalId, organizationId),
        eq(principalStatePayloads.stateHash, historicalDirectoryHash),
      ),
    );
  // Exercise a cold loader: the warm memo still holds valid immutable proofs.
  clearProjectionDirectoryBindingsCache();
  const containerConflict = await queryContainerWriterProjectionRequest(
    root.kekState.containerId,
    owner.token,
  );
  expect(containerConflict.status, await containerConflict.clone().text()).toBe(
    200,
  );
  expect(
    decodeServedContainerProjectionItem(await containerConflict.json()),
  ).toMatchObject({
    containerId: root.kekState.containerId,
    failure: {
      code: CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
      error: "Projection directory payload hash mismatch",
      status: 409,
    },
  });

  const documentConflict = await queryDocumentWriterProjectionRequest(
    document.documentId,
    owner.token,
  );
  expect(documentConflict.status, await documentConflict.clone().text()).toBe(
    200,
  );
  expect(
    decodeServedDocumentProjectionItem(await documentConflict.json()),
  ).toMatchObject({
    documentId: document.documentId,
    failure: {
      code: DOCUMENT_PROJECTION_ERROR_CODES.stateInvalid,
      error: "Projection directory payload hash mismatch",
      status: 409,
    },
  });
}, 30_000);
