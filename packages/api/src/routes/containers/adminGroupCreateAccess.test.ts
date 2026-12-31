import { expect } from "bun:test";
import {
  isContainerCreateWithMetadataDocumentResponse,
  isPrincipalPolicyStaleErrorResponse,
} from "@tearleads/validators/response";
import invariant from "invariant";
import { test } from "../../../test/helpers/containers/containerMutationRoutes";
import {
  arrangeOwnerRoot,
  postCompositeCreate,
} from "../../../test/helpers/containers/createFixtures";
import { findRootAdminGrant } from "../../../test/helpers/containers/mutationFixtures";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { registeredUser } from "../../../test/helpers/registerUser";

test("POST /containers/with-metadata-document accepts owner create after Admins policy advances", async () => {
  const { organizationId, owner } = await arrangeOwnerRoot();
  const peer = await registeredUser();

  await addUserToAdminGroup({ actor: owner, member: peer, organizationId });
  const root = await bootstrapRoot(owner);

  const { containerId, response } = await postCompositeCreate({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  expect(response.status).toBe(200);
  const body = await response.json();
  invariant(
    isContainerCreateWithMetadataDocumentResponse(body),
    "expected container response",
  );
  expect(body.container.containerId).toBe(containerId);
});

test("POST /containers/with-metadata-document returns current Admins policy when submitted policy is stale", async () => {
  const { organizationId, owner, root: staleRoot } = await arrangeOwnerRoot();
  const peer = await registeredUser();
  const { adminPolicy: staleAdminPolicy } = findRootAdminGrant(staleRoot);

  await addUserToAdminGroup({ actor: owner, member: peer, organizationId });
  const currentRoot = await bootstrapRoot(owner);
  const { adminPolicy: currentAdminPolicy } = findRootAdminGrant(currentRoot);

  const { response } = await postCompositeCreate({
    parent: currentRoot.bundle,
    parentKekState: currentRoot.kekState,
    principalPolicies: [staleAdminPolicy],
    signer: owner,
  });

  expect(response.status).toBe(409);
  const body = await response.json();
  invariant(
    isPrincipalPolicyStaleErrorResponse(body),
    "expected stale principal policy response",
  );
  expect(body.error).toBe("Principal policy is stale");
  expect(body.principalHeads).toHaveLength(1);
  expect(body.principalHeads[0]?.principalId).toBe(
    staleAdminPolicy.principalId,
  );
  expect(body.principalHeads[0]?.version).toBe(currentAdminPolicy.version);
});
