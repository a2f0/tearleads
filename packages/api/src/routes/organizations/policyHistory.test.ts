import { expect, test } from "bun:test";
import {
  type ApiDatabase,
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import { principalStatePayloads } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  type OrganizationPolicyHistoryResponse,
  OrganizationPolicyHistoryResponseSchema,
  PrincipalPolicySnapshotPageResponseSchema,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  createGroupRequest,
  deleteGroupRequest,
} from "../../../test/helpers/organizationGroup";
import { addMemberGroupUser } from "../../../test/helpers/organizationMember";
import { getDefaultOrganizationId } from "../../../test/helpers/organizationMembership";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { requestAfterPrincipalPreparation } from "../../../test/helpers/principalPreparationRequest";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";
import { requireDirectOrganizationAccess } from "../../workflows/organizations/access";
import { runGetOrganizationPolicyHistoryWorkflow } from "../../workflows/organizations/policyHistory";

function getHistory(
  actor: TestUser,
  organizationId: string,
  stateHash: string,
) {
  return routeApp.request(
    `/organizations/${organizationId}/policy-history?${new URLSearchParams({ stateHash })}`,
    { headers: { Authorization: `Bearer ${actor.token}` } },
  );
}

/** Statements that reading a page costs beyond its access check. */
async function historyStatements(
  actor: TestUser,
  organizationId: string,
  stateHash: string,
) {
  const access = { statements: 0 };
  const workflow = { statements: 0 };
  const countedDb: ApiDatabase = {
    ...db,
    transaction: (operation) =>
      db.transaction(async (tx) => {
        await withDatabaseStatementCounter(access, () =>
          requireDirectOrganizationAccess({
            executor: tx,
            organizationId,
            userId: actor.userId,
          }),
        );
        return withDatabaseStatementCounter(workflow, () => operation(tx));
      }),
  };
  await runGetOrganizationPolicyHistoryWorkflow(countedDb, {
    organizationId,
    requesterUserId: actor.userId,
    stateHash,
  });
  // The workflow checks access again; the rest is what reading history costs.
  expect(access.statements).toBeGreaterThan(0);
  return workflow.statements - access.statements;
}

async function membersFromSources(
  actor: TestUser,
  history: OrganizationPolicyHistoryResponse,
) {
  const members = [];
  for (const { grant } of history.evidence.groups) {
    const response = await routeApp.request(
      `/principals/history?${new URLSearchParams({ grant })}`,
      { headers: { Authorization: `Bearer ${actor.token}` } },
    );
    expect(response.status, await response.clone().text()).toBe(200);
    members.push(
      ...PrincipalPolicySnapshotPageResponseSchema.parse(await response.json())
        .currentProjection,
    );
  }
  return members;
}

test("history returns exact existing evidence without plaintext names, including deleted groups", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const groupId = crypto.randomUUID();
  const creation = await requestAfterPrincipalPreparation(
    `/organizations/${organizationId}/groups`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await createGroupRequest({
          actor: owner,
          groupId,
          name: "Confidential team name",
          includeActorAsAdmin: false,
        }),
      ),
    },
  );
  expect(creation.status, await creation.clone().text()).toBe(200);
  const target = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  if (!target) throw new Error("Expected organization policy");
  const deleted = await deleteGroupRequest({
    actor: owner,
    groupId,
    organizationId,
  });
  expect(deleted.status, await deleted.clone().text()).toBe(200);
  const deletedPayloads = await db
    .select()
    .from(principalStatePayloads)
    .where(eq(principalStatePayloads.principalId, groupId));
  expect(deletedPayloads).toHaveLength(0);
  const before = await db
    .select()
    .from(principalStatePayloads)
    .where(eq(principalStatePayloads.principalId, organizationId));
  const response = await getHistory(owner, organizationId, target.stateHash);
  expect(response.status, await response.clone().text()).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  const raw = await response.text();
  expect(raw).not.toContain("Confidential team name");
  const body = OrganizationPolicyHistoryResponseSchema.parse(JSON.parse(raw));
  expect(body.stateHash).toBe(target.stateHash);
  expect(body.evidence.organizationPayloads).toHaveLength(2);
  expect(
    body.evidence.groups.find((group) => group.head.principalId === groupId)
      ?.head.version,
  ).toBe(1);
  expect(
    body.evidence.groups.every(
      (group) =>
        !("currentPayload" in group) && !("currentMemberEnvelopes" in group),
    ),
  ).toBe(true);
  const after = await db
    .select()
    .from(principalStatePayloads)
    .where(eq(principalStatePayloads.principalId, organizationId));
  expect(after).toEqual(before);
  expect(
    await historyStatements(owner, organizationId, target.stateHash),
  ).toBeLessThanOrEqual(5);
});

test("a history page's statements do not grow with the groups it cites", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  for (let created = 0; created < 8; created++) {
    const response = await requestAfterPrincipalPreparation(
      `/organizations/${organizationId}/groups`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${owner.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          await createGroupRequest({
            actor: owner,
            groupId: crypto.randomUUID(),
            name: `Team ${created}`,
          }),
        ),
      },
    );
    expect(response.status, await response.clone().text()).toBe(200);
  }
  const head = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  if (!head) throw new Error("Expected organization policy");
  const page = await getHistory(owner, organizationId, head.stateHash);
  expect(page.status, await page.clone().text()).toBe(200);
  const { evidence } = OrganizationPolicyHistoryResponseSchema.parse(
    await page.json(),
  );
  expect(evidence.groups.length).toBeGreaterThanOrEqual(8);
  // Four statements, and one for each level of the organization's own proof
  // tree, which its number of versions sets.
  expect(
    await historyStatements(owner, organizationId, head.stateHash),
  ).toBeLessThanOrEqual(4 + Math.ceil(Math.log2(head.version)));
});

test("organization members may read history while outsiders and unauthenticated requests are refused", async () => {
  const owner = createTestUser();
  const member = createTestUser();
  const outsider = createTestUser();
  await registerAndAuthenticateUsers(owner, member, outsider);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  await addMemberGroupUser({
    actor: owner,
    memberUserId: member.userId,
    organizationId,
  });
  const state = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  if (!state) throw new Error("Expected organization policy");
  expect(
    (await getHistory(member, organizationId, state.stateHash)).status,
  ).toBe(200);
  expect(
    (await getHistory(outsider, organizationId, state.stateHash)).status,
  ).toBe(403);
  expect(
    (
      await routeApp.request(
        `/organizations/${organizationId}/policy-history?stateHash=x`,
      )
    ).status,
  ).toBe(401);
  expect((await getHistory(owner, organizationId, "unknown")).status).toBe(400);
  expect(
    (
      await routeApp.request(
        `/organizations/${organizationId}/policy-history`,
        { headers: { Authorization: `Bearer ${owner.token}` } },
      )
    ).status,
  ).toBe(400);
});

test("a requested organization head excludes later group membership versions", async () => {
  const owner = createTestUser();
  const laterMember = createTestUser();
  await registerAndAuthenticateUsers(owner, laterMember);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const before = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  if (!before) throw new Error("Expected organization policy");
  const original = OrganizationPolicyHistoryResponseSchema.parse(
    await (await getHistory(owner, organizationId, before.stateHash)).json(),
  );
  await addMemberGroupUser({
    actor: owner,
    memberUserId: laterMember.userId,
    organizationId,
  });
  const historical = OrganizationPolicyHistoryResponseSchema.parse(
    await (await getHistory(owner, organizationId, before.stateHash)).json(),
  );
  expect(historical).toEqual(original);
  expect(
    (await membersFromSources(owner, historical)).some(
      (member) => member.userId === laterMember.userId,
    ),
  ).toBe(false);
  const current = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  if (!current) throw new Error("Expected current organization policy");
  const latest = OrganizationPolicyHistoryResponseSchema.parse(
    await (await getHistory(owner, organizationId, current.stateHash)).json(),
  );
  expect(
    (await membersFromSources(owner, latest)).some(
      (member) => member.userId === laterMember.userId,
    ),
  ).toBe(true);
});
