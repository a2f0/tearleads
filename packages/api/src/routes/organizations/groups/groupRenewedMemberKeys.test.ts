import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { generateUserDeviceKeys } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { commitDeviceChange } from "../../../../test/helpers/auth/userDeviceChain";
import { createGroupRequest } from "../../../../test/helpers/organizations/organizationGroup";
import { joinOrg } from "../../../../test/helpers/organizations/organizationMembership";
import { registerAndAuthenticateUsers } from "../../../../test/helpers/principalPolicyReadFixtures";
import { registeredProjection } from "../../../../test/helpers/principals/policyProjection";
import {
  buildOrganizationGroupDeletionRequest,
  buildOrganizationGroupPolicyCommitRequest,
  getDefaultOrganizationId,
  loadVerifiedPrincipalPolicy,
} from "../../../../test/helpers/principals/principalPolicy";
import { requestAfterPrincipalPreparation } from "../../../../test/helpers/principals/principalPreparationRequest";
import { signGroupSuccessor } from "../../../../test/helpers/principals/rotatedReadGroupGrant";
import { rootSignIn } from "../../../../test/helpers/signIn";
import { getCurrentPrincipalState } from "../../../access/read/principalStateStore";

/** Replaces the user's device, which gives them a new key. */
async function renewKey(user: TestUser): Promise<void> {
  await commitDeviceChange(user, {
    add: generateUserDeviceKeys(),
    removeDeviceId: user.device.deviceId,
    signedAt: "2026-05-13T00:00:00.000Z",
  });
  user.token = await rootSignIn(user);
}

async function send(
  actor: TestUser,
  method: string,
  path: string,
  body: unknown,
): Promise<Response> {
  return requestAfterPrincipalPreparation(path, {
    method,
    headers: {
      Authorization: `Bearer ${actor.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function expectNamed(response: Response, users: readonly TestUser[]) {
  expect(response.status, await response.clone().text()).toBe(409);
  const { userIds, ...rest } = (await response.json()) as {
    userIds: string[];
  };
  expect(rest).toMatchObject({
    code: "user_key_epoch_stale",
    error: expect.stringContaining("user key epoch is stale"),
  });
  expect(userIds.toSorted()).toEqual(users.map((it) => it.userId).toSorted());
}

test("a refused group change names everybody who has a newer key", async () => {
  const owner = createTestUser();
  const [bob, carol, dave] = [
    createTestUser(),
    createTestUser(),
    createTestUser(),
  ];
  await registerAndAuthenticateUsers(owner, bob, carol, dave);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  for (const member of [bob, carol, dave]) {
    await joinOrg(organizationId, owner, member);
  }
  const groups = `/organizations/${organizationId}/groups`;
  const groupId = crypto.randomUUID();
  const creation = () =>
    createGroupRequest({
      actor: owner,
      additionalMembers: [bob, carol, dave],
      groupId,
      name: "Family",
    });

  const early = await creation();
  await renewKey(bob);
  await renewKey(carol);
  await expectNamed(await send(owner, "POST", groups, early), [bob, carol]);
  expect(await getCurrentPrincipalState("group", groupId, db)).toBeNull();
  const created = await send(owner, "POST", groups, await creation());
  expect(created.status, await created.clone().text()).toBe(200);

  const current = await loadVerifiedPrincipalPolicy(db, "group", groupId);
  const successor = await signGroupSuccessor({
    actor: owner,
    current,
    grants: current.grants,
    projection: await registeredProjection([
      { userId: owner.userId, role: "admin" },
      { userId: dave.userId, role: "member" },
    ]),
  });
  const removal = await buildOrganizationGroupPolicyCommitRequest({
    actor: owner,
    groupPolicy: successor.request,
    organizationId,
  });
  await renewKey(dave);
  const commitPath = `${groups}/${groupId}/policy-commit`;
  await expectNamed(await send(owner, "PUT", commitPath, removal), [dave]);

  const deletion = await buildOrganizationGroupDeletionRequest({
    actor: owner,
    groupId,
    organizationId,
  });
  await renewKey(owner);
  const groupPath = `${groups}/${groupId}`;
  await expectNamed(await send(owner, "DELETE", groupPath, deletion), [owner]);
  expect(await getCurrentPrincipalState("group", groupId, db)).not.toBeNull();
});
