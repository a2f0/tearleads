import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  organizationRosterEntries,
  organizations,
} from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { ORGANIZATION_TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { enableTwoFactorForTest } from "../../../test/helpers/auth/twoFactor";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addMemberGroupUser } from "../../../test/helpers/organizations/organizationMember";
import { prepareOrganizationPolicyAdvance } from "../../../test/helpers/organizations/organizationPolicyOutcome";
import { principalHistoryPreparationFixture } from "../../../test/helpers/principals/principalHistoryPreparation";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principals/principalHistoryRequest";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";
import { issueProjectionPolicyHistoryGrant } from "../../workflows/principals/projection/projectionPolicyHistoryGrant";
import { getPrincipalPolicyForStateWithExecutor } from "../../workflows/principals/reads/getCurrentPrincipalPolicy";

async function expectTwoFactorRequired(
  response: Response,
  organizationId: string,
  surface: string,
): Promise<void> {
  expect(response.status, surface).toBe(403);
  expect(await response.json(), surface).toMatchObject({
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

  const probeSurfaces = async (): Promise<
    ReadonlyArray<{ readonly name: string; readonly response: Response }>
  > => {
    const results: Array<{
      readonly name: string;
      readonly response: Response;
    }> = [
      {
        name: "GET organization policy",
        response: await requestPreparedPrincipalPolicy(
          `/principals/organization/${organizationId}/policy`,
          { headers: { Authorization: `Bearer ${member.token}` } },
        ),
      },
      {
        name: "GET member group policy",
        response: await requestPreparedPrincipalPolicy(
          `/principals/group/${orgRow.memberGroupId}/policy`,
          { headers: { Authorization: `Bearer ${member.token}` } },
        ),
      },
      {
        name: "GET member envelopes",
        response: await routeApp.request(
          `/principals/group/${orgRow.memberGroupId}/policy/member-envelopes?${new URLSearchParams(
            { stateHash: memberGroupStateHash },
          )}`,
          { headers: { Authorization: `Bearer ${member.token}` } },
        ),
      },
      {
        name: "PUT policy-commit",
        response: await routeApp.request(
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
      },
    ];
    for (const [name, grant] of [
      ["GET org history grant", orgHistoryGrant],
      ["GET container history grant", containerHistoryGrant],
      ["GET document history grant", documentHistoryGrant],
    ] as const) {
      results.push({
        name,
        response: await requestPreparedPrincipalPolicy(
          `/principals/history?${new URLSearchParams({ grant })}`,
          { headers: { Authorization: `Bearer ${admin.token}` } },
        ),
      });
    }
    return results;
  };

  for (const { name, response } of await probeSurfaces()) {
    await expectTwoFactorRequired(response, organizationId, name);
  }

  // Positive control: once two-factor is enabled, all of these succeed.
  await enableTwoFactorForTest(member);
  await enableTwoFactorForTest(admin);

  for (const { name, response } of await probeSurfaces()) {
    expect(response.status, name).toBe(200);
  }
});
