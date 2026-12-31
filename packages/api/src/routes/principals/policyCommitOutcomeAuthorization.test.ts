import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { withGroupMembershipContainerMutations } from "../../../test/helpers/organizations/organizationMembershipGrants";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principals/principalHistoryRequest";
import {
  createPolicyTestGroup,
  createSignedPrincipalState,
  getDefaultOrganizationId,
  loadVerifiedPrincipalPolicy,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";

test("compound outcome replay checks the requester's current organization authority", async () => {
  const actor = createTestUser();
  const successor = createTestUser();
  await registerAndAuthenticateUsers(actor, successor);
  const organizationId = await getDefaultOrganizationId(successor.userId);
  const adminGroupId = await addUserToAdminGroup({
    actor: successor,
    member: actor,
    organizationId,
  });
  const groupId = crypto.randomUUID();
  await createPolicyTestGroup(successor.userId, groupId);
  const groupPolicy = await createSignedPrincipalState({
    principalType: "group",
    principalId: groupId,
    signerUserId: actor.userId,
    signerUserKeyFingerprint: actor.fingerprint,
    signingPrivateKey: actor.signing.signingPrivateKey,
    members: [{ userId: actor.userId }],
  });
  let original: { path: string; init: RequestInit } | undefined;
  const committed = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId,
    groupPolicy,
    organizationId,
    request: (path, init) => {
      original = { path, init };
      return requestPreparedPrincipalPolicy(path, init);
    },
  });
  expect(committed.status).toBe(200);
  await committed.arrayBuffer();
  const admins = await loadVerifiedPrincipalPolicy(db, "group", adminGroupId);
  const changedAdmins = await createSignedPrincipalState({
    principalType: "group",
    principalId: adminGroupId,
    groupName: "Admins",
    signerUserId: successor.userId,
    signerUserKeyFingerprint: successor.fingerprint,
    signingPrivateKey: successor.signing.signingPrivateKey,
    members: [{ userId: successor.userId }],
    projection: [{ userId: successor.userId, role: "admin" }],
    grants: admins.grants,
    prevStateHash: admins.stateHash,
    version: admins.version + 1,
    keyEpoch: admins.keyEpoch + 1,
  });
  const demoted = await submitOrganizationGroupPolicyCommit({
    actor: successor,
    groupId: adminGroupId,
    groupPolicy: await withGroupMembershipContainerMutations({
      actor: successor,
      currentPolicy: admins,
      signedState: changedAdmins,
    }),
    organizationId,
  });
  const demotionBody = await demoted.json();
  expect({ status: demoted.status, error: demotionBody.error }).toEqual({
    status: 200,
    error: undefined,
  });
  if (!original) throw new Error("Missing original compound request");
  const replay = await requestPreparedPrincipalPolicy(
    original.path,
    original.init,
  );
  expect(replay.status).toBe(403);
  expect(await replay.json()).toEqual({ error: "Organization admin required" });
});
