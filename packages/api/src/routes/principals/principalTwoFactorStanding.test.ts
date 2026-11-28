import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationRosterEntries,
  organizations,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { ORGANIZATION_TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addMemberGroupUser } from "../../../test/helpers/organizationMember";
import { prepareOrganizationPolicyAdvance } from "../../../test/helpers/organizationPolicyOutcome";
import { principalHistoryPreparationFixture } from "../../../test/helpers/principalHistoryPreparation";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principalHistoryRequest";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { enableTwoFactorForTest } from "../../../test/helpers/twoFactor";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";
import { getPrincipalPolicyForStateWithExecutor } from "../../workflows/principals/getCurrentPrincipalPolicy";
import { issueProjectionPolicyHistoryGrant } from "../../workflows/principals/projectionPolicyHistoryGrant";

async function expectTwoFactorRequired(
  response: Response,
  organizationId: string,
): Promise<void> {
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({
    code: ORGANIZATION_TWO_FACTOR_ERROR_CODES.required,
    organizationId,
  });
}

test("principal policy reads, writes, envelopes, and history enforce organization two-factor standing", async () => {
  const admin = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(admin);
  const member = createTestUser();
  await registerAndAuthenticateWithOrganization(member);
  await addMemberGroupUser({
    actor: admin,
    memberUserId: member.userId,
    organizationId,
  });

  const [orgRow] = await db
    .select({
      adminGroupId: organizations.adminGroupId,
      memberGroupId: organizations.memberGroupId,
    })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  if (!orgRow) throw new Error("Expected organization row");

  const root = await bootstrapRoot(admin);
  const doc = await createDocument({ owner: admin, root });
  const preparedOrgAdvance = await prepareOrganizationPolicyAdvance(
    admin,
    organizationId,
  );
  const adminGroupState = await getCurrentPrincipalState(
    "group",
    orgRow.adminGroupId,
    db,
  );
  if (!adminGroupState) throw new Error("Expected admin group state");
  const adminGroupBundle = await getPrincipalPolicyForStateWithExecutor(
    db,
    adminGroupState,
  );
  const compoundCommitBody = {
    groupPolicy: {
      encryptedPayload: adminGroupBundle.currentPayload,
      grants: adminGroupBundle.currentGrants,
      memberEnvelopes: adminGroupBundle.currentMemberEnvelopes.envelopes,
      projection: adminGroupBundle.currentProjection,
      state: adminGroupBundle.currentState,
    },
    organizationPolicy: preparedOrgAdvance.body,
  };
  const memberPolicyBefore = await requestPreparedPrincipalPolicy(
    `/principals/group/${orgRow.memberGroupId}/policy`,
    { headers: { Authorization: `Bearer ${admin.token}` } },
  );
  expect(memberPolicyBefore.status).toBe(200);
  const memberGroupStateHash = (await memberPolicyBefore.json()).currentState
    .stateHash as string;

  const historyFixture = await principalHistoryPreparationFixture({
    versions: 1,
  });
  const containerHistoryGrant = issueProjectionPolicyHistoryGrant({
    organizationId,
    objectKind: "container",
    objectId: root.kekState.containerId,
    userId: admin.userId,
    head: historyFixture.head,
  });
  const documentHistoryGrant = issueProjectionPolicyHistoryGrant({
    organizationId,
    objectKind: "document",
    objectId: doc.id,
    userId: admin.userId,
    head: historyFixture.head,
  });
  const orgHistoryGrant = issueProjectionPolicyHistoryGrant({
    organizationId,
    objectKind: "organization",
    objectId: organizationId,
    userId: admin.userId,
    head: historyFixture.head,
  });

  const setReq = await routeApp.request(
    `/organizations/${organizationId}/roster/${member.userId}/two-factor`,
    {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ required: true }),
    },
  );
  expect(setReq.status).toBe(200);
  await db
    .update(organizationRosterEntries)
    .set({ twoFactorRequired: true })
    .where(
      and(
        eq(organizationRosterEntries.organizationId, organizationId),
        eq(organizationRosterEntries.userId, admin.userId),
      ),
    );

  await authenticate(member);
  await authenticate(admin);

  await expectTwoFactorRequired(
    await requestPreparedPrincipalPolicy(
      `/principals/organization/${organizationId}/policy`,
      { headers: { Authorization: `Bearer ${member.token}` } },
    ),
    organizationId,
  );
  await expectTwoFactorRequired(
    await requestPreparedPrincipalPolicy(
      `/principals/group/${orgRow.memberGroupId}/policy`,
      { headers: { Authorization: `Bearer ${member.token}` } },
    ),
    organizationId,
  );
  await expectTwoFactorRequired(
    await routeApp.request(
      `/principals/group/${orgRow.memberGroupId}/policy/member-envelopes?${new URLSearchParams(
        { stateHash: memberGroupStateHash },
      )}`,
      { headers: { Authorization: `Bearer ${member.token}` } },
    ),
    organizationId,
  );
  await expectTwoFactorRequired(
    await routeApp.request(preparedOrgAdvance.path, {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${admin.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(preparedOrgAdvance.body),
    }),
    organizationId,
  );
  await expectTwoFactorRequired(
    await routeApp.request(
      `/organizations/${organizationId}/groups/${orgRow.adminGroupId}/policy-commit`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${admin.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(compoundCommitBody),
      },
    ),
    organizationId,
  );
  for (const grant of [
    orgHistoryGrant,
    containerHistoryGrant,
    documentHistoryGrant,
  ]) {
    await expectTwoFactorRequired(
      await requestPreparedPrincipalPolicy(
        `/principals/history?${new URLSearchParams({ grant })}`,
        { headers: { Authorization: `Bearer ${admin.token}` } },
      ),
      organizationId,
    );
  }

  // Positive control: once two-factor is enabled, all of these succeed.
  await enableTwoFactorForTest(member.token);
  await enableTwoFactorForTest(admin.token);

  expect(
    (
      await requestPreparedPrincipalPolicy(
        `/principals/organization/${organizationId}/policy`,
        { headers: { Authorization: `Bearer ${member.token}` } },
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await requestPreparedPrincipalPolicy(
        `/principals/group/${orgRow.memberGroupId}/policy`,
        { headers: { Authorization: `Bearer ${member.token}` } },
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await routeApp.request(
        `/principals/group/${orgRow.memberGroupId}/policy/member-envelopes?${new URLSearchParams(
          { stateHash: memberGroupStateHash },
        )}`,
        { headers: { Authorization: `Bearer ${member.token}` } },
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await routeApp.request(
        `/organizations/${organizationId}/groups/${orgRow.adminGroupId}/policy-commit`,
        {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${admin.token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(compoundCommitBody),
        },
      )
    ).status,
  ).toBe(200);
  expect(
    (
      await routeApp.request(preparedOrgAdvance.path, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${admin.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(preparedOrgAdvance.body),
      })
    ).status,
  ).toBe(200);
  for (const grant of [
    orgHistoryGrant,
    containerHistoryGrant,
    documentHistoryGrant,
  ]) {
    expect(
      (
        await requestPreparedPrincipalPolicy(
          `/principals/history?${new URLSearchParams({ grant })}`,
          { headers: { Authorization: `Bearer ${admin.token}` } },
        )
      ).status,
    ).toBe(200);
  }
});
