import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { principalStatePayloads } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import {
  CONTAINER_PROJECTION_STATE_INVALID_ERROR_CODE,
  DOCUMENT_PROJECTION_ERROR_CODES,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { buildRevokeRequest } from "../../../test/helpers/containers/containerMutationRotations";
import {
  buildBareRekeyMutation,
  fetchContainerProjection,
} from "../../../test/helpers/containers/pureApiContainerOps";
import { createPureApiDocument } from "../../../test/helpers/documents/pureApiDocumentOps";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { deleteGroupRequest } from "../../../test/helpers/organizations/organizationGroup";
import { getDefaultOrganizationId } from "../../../test/helpers/organizations/organizationMembership";
import {
  getPolicy,
  registerAndAuthenticateUsers,
} from "../../../test/helpers/principalPolicyReadFixtures";
import { loadVerifiedPrincipalPolicy } from "../../../test/helpers/principals/principalPolicy";
import { expectPublicProjectionPolicyEvidence } from "../../../test/helpers/principals/projectionPolicyEvidenceAssertions";
import {
  grantRootThroughRotatedReadGroup,
  signGroupSuccessor,
  submitSuccessor,
} from "../../../test/helpers/principals/rotatedReadGroupGrant";
import { recoverRegisteredRootKek } from "../../../test/helpers/registeredRootKek";
import {
  decodeServedContainerProjection,
  decodeServedContainerProjectionItem,
  decodeServedDocumentProjectionItem,
  queryContainerWriterProjectionRequest,
  queryDocumentWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { clearAccessManifestVerificationMarkers } from "../../../test/helpers/verificationMarkers";
import { clearProjectionDirectoryBindingsCache } from "../../workflows/principals/projection/projectionDirectoryBindings";

test("container and document projections preserve deleted-group evidence and reject tampered historical directories", async () => {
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
  const document = await createPureApiDocument({
    containerId: root.kekState.containerId,
    owner,
  });
  const rootProj = await fetchContainerProjection(
    owner,
    root.kekState.containerId,
  );
  const revokeRequest = await buildRevokeRequest({
    parentKekState: null,
    previous: rootProj.bundle,
    previousContainerPath: rootProj.path,
    previousKekState: rootProj.kekState,
    revokedGrant: { subjectId: granted.groupId, subjectType: "group" },
    signer: owner,
  });
  revokeRequest.principalPolicyRefs = revokeRequest.principalPolicyRefs.filter(
    (ref) => ref.principalId !== granted.groupId,
  );
  const successor = await signGroupSuccessor({
    actor: owner,
    current: await loadVerifiedPrincipalPolicy(db, "group", granted.groupId),
    grants: [],
  });
  await submitSuccessor({
    actor: owner,
    containerMutation: revokeRequest,
    groupId: granted.groupId,
    organizationId,
    successor,
  });

  const deleted = await deleteGroupRequest({
    actor: owner,
    groupId: granted.groupId,
    organizationId,
  });
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  expect((await getPolicy(owner, "group", granted.groupId)).status).toBe(403);
  await clearAccessManifestVerificationMarkers();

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

  const ownerProjRes = await queryContainerWriterProjectionRequest(
    root.kekState.containerId,
    owner.token,
  );
  expect(ownerProjRes.status).toBe(200);
  const previousProjection = decodeServedContainerProjection(
    await ownerProjRes.json(),
  );
  expectPublicProjectionPolicyEvidence(previousProjection.policyEvidence);
  const historicalDirectoryHash =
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
  const plannedRekey = await buildBareRekeyMutation(
    owner,
    root.kekState.containerId,
  );
  expect(plannedRekey.request).toBeDefined();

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
