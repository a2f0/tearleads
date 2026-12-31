import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { principalHistoryProgress } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { and, eq } from "drizzle-orm";
import { postOrganizationGroup } from "../../../test/helpers/organizations/groupRouteFixtures";
import { prepareUserForAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { createGroupRequest } from "../../../test/helpers/organizations/organizationGroup";
import { submitPolicyCommitRequest } from "../../../test/helpers/principals/compoundPolicyFixtures";
import {
  buildOrganizationGroupPolicyCommitRequest,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";
import {
  registerAndAuthenticateWithOrganization,
  registerUser,
} from "../../../test/helpers/registerUser";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";

async function authorityProgressVersions(adminGroupId: string) {
  const rows = await db
    .select({ version: principalHistoryProgress.version })
    .from(principalHistoryProgress)
    .where(
      and(
        eq(principalHistoryProgress.principalType, "group"),
        eq(principalHistoryProgress.principalId, adminGroupId),
        eq(principalHistoryProgress.verificationKind, "authority"),
      ),
    );
  return rows.map(({ version }) => version).sort();
}

async function createGovernedGroup(actor: TestUser, organizationId: string) {
  const groupId = crypto.randomUUID();
  // The raw route: a 202 preparation round would fail the status check.
  return postOrganizationGroup({
    actor,
    body: await createGroupRequest({
      actor,
      groupId,
      includeActorAsAdmin: false,
      name: `Governed ${groupId}`,
    }),
    organizationId,
    raw: true,
  });
}

async function setupPendingAdminPromotion() {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const admin = createTestUser();
  await registerUser(admin);
  const prepared = await prepareUserForAdminGroup({
    actor,
    member: admin,
    organizationId,
  });
  return { actor, organizationId, prepared };
}

test("each stored Admins head publishes its strict authority progress", async () => {
  const { actor, organizationId, prepared } =
    await setupPendingAdminPromotion();
  expect(await authorityProgressVersions(prepared.adminGroupId)).toEqual([1]);
  expect((await createGovernedGroup(actor, organizationId)).status).toBe(200);

  const committed = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: prepared.adminGroupId,
    groupPolicy: prepared.request,
    organizationId,
    request: (path, init) => routeApp.request(path, init),
  });
  expect(committed.status).toBe(200);
  expect(await authorityProgressVersions(prepared.adminGroupId)).toEqual([
    1, 2,
  ]);
  expect((await createGovernedGroup(actor, organizationId)).status).toBe(200);
});

test("a lost Admins authority hint costs the successor one preparation round", async () => {
  const { actor, organizationId, prepared } =
    await setupPendingAdminPromotion();
  await db
    .delete(principalHistoryProgress)
    .where(
      and(
        eq(principalHistoryProgress.principalId, prepared.adminGroupId),
        eq(principalHistoryProgress.verificationKind, "authority"),
      ),
    );
  // One signed body, resent byte for byte as the client's 202 loop does.
  const requestBody = await buildOrganizationGroupPolicyCommitRequest({
    actor,
    groupPolicy: prepared.request,
    organizationId,
  });
  const statuses: number[] = [];
  const commit = async () => {
    const response = await submitPolicyCommitRequest({
      body: requestBody,
      groupId: prepared.adminGroupId,
      organizationId,
      token: actor.token,
    });
    statuses.push(response.status);
    return response;
  };
  // The rolled-back attempt prepares the committed predecessor only.
  expect((await commit()).status).toBe(202);
  expect(
    (await getCurrentPrincipalState("group", prepared.adminGroupId, db))
      ?.version,
  ).toBe(1);
  expect(await authorityProgressVersions(prepared.adminGroupId)).toEqual([1]);
  expect((await commit()).status).toBe(200);
  expect(statuses).toEqual([202, 200]);
  expect(
    (await getCurrentPrincipalState("group", prepared.adminGroupId, db))
      ?.version,
  ).toBe(2);
  expect(await authorityProgressVersions(prepared.adminGroupId)).toEqual([
    1, 2,
  ]);
  expect((await createGovernedGroup(actor, organizationId)).status).toBe(200);
});
