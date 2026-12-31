import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizations } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import {
  deleteCurrentGroupPolicyState,
  injectTamperedGroupProjectionMember,
} from "../../../test/helpers/organizations/groupRouteFixtures";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { loadOrganizationGroups } from "../../../test/helpers/principals/principalPolicyFixture";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

async function expectIntegrityConflict(
  organizationId: string,
  user: TestUser,
): Promise<void> {
  const response = await routeApp.request(
    `/organizations/${organizationId}/read-model`,
    { headers: { Authorization: `Bearer ${user.token}` } },
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Organization access policy failed integrity verification",
  });
}

test("organization access rejects database-injected membership", async () => {
  const owner = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(owner);
  const outsider = createTestUser();
  await registerAndAuthenticateWithOrganization(outsider);
  const { memberGroupId } = await loadOrganizationGroups(organizationId);
  await injectTamperedGroupProjectionMember({
    groupId: memberGroupId,
    role: "member",
    userId: outsider.userId,
  });

  await expectIntegrityConflict(organizationId, outsider);
});

test("organization access rejects a repointed reserved Admins group", async () => {
  const owner = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(owner);
  const outsider = createTestUser();
  const outsiderOrganizationId =
    await registerAndAuthenticateWithOrganization(outsider);
  const { adminGroupId } = await loadOrganizationGroups(outsiderOrganizationId);

  await db
    .update(organizations)
    .set({ adminGroupId })
    .where(eq(organizations.id, organizationId));

  await expectIntegrityConflict(organizationId, outsider);
});

test("organization access rejects a replayed reserved group policy", async () => {
  const owner = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(owner);
  const member = createTestUser();
  await registerAndAuthenticateWithOrganization(member);
  const adminGroupId = await addUserToAdminGroup({
    actor: owner,
    member,
    organizationId,
  });
  await deleteCurrentGroupPolicyState(adminGroupId);

  await expectIntegrityConflict(organizationId, member);
});
