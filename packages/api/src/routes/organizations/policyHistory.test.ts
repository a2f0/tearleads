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
  PrincipalPolicyPageResponseSchema,
  PrincipalPolicySnapshotPageResponseSchema,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  createGroupRequest,
  deleteGroupRequest,
} from "../../../test/helpers/organizations/organizationGroup";
import { addMemberGroupUser } from "../../../test/helpers/organizations/organizationMember";
import { getDefaultOrganizationId } from "../../../test/helpers/organizations/organizationMembership";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { seedLongPrincipalHistory } from "../../../test/helpers/principals/longPrincipalHistory";
import { requestAfterPrincipalPreparation } from "../../../test/helpers/principals/principalPreparationRequest";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { routeApp } from "../../routeApp";
import { requireDirectOrganizationAccess } from "../../workflows/organizations/access";
import { runGetOrganizationPolicyHistoryWorkflow } from "../../workflows/organizations/policyHistory";

function getHistory(
  actor: TestUser,
  organizationId: string,
  stateHash: string,
  extra: Record<string, string> = {},
) {
  return routeApp.request(
    `/organizations/${organizationId}/policy-history?${new URLSearchParams({ stateHash, ...extra })}`,
    { headers: { Authorization: `Bearer ${actor.token}` } },
  );
}

async function createOrganizationGroup(input: {
  actor: TestUser;
  groupId: string;
  includeActorAsAdmin?: boolean;
  name: string;
  organizationId: string;
}) {
  const response = await requestAfterPrincipalPreparation(
    `/organizations/${input.organizationId}/groups`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.actor.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await createGroupRequest({
          actor: input.actor,
          groupId: input.groupId,
          includeActorAsAdmin: input.includeActorAsAdmin,
          name: input.name,
        }),
      ),
    },
  );
  expect(response.status, await response.clone().text()).toBe(200);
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
  await createOrganizationGroup({
    actor: owner,
    groupId,
    includeActorAsAdmin: false,
    name: "Confidential team name",
    organizationId,
  });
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
    await createOrganizationGroup({
      actor: owner,
      groupId: crypto.randomUUID(),
      name: `Team ${created}`,
      organizationId,
    });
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

test("afterVersion returns only delta organization directories and validates cursors", async () => {
  const owner = createTestUser();
  const member = createTestUser();
  await registerAndAuthenticateUsers(owner, member);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  await addMemberGroupUser({
    actor: owner,
    memberUserId: member.userId,
    organizationId,
  });
  const firstGroupId = crypto.randomUUID();
  const secondGroupId = crypto.randomUUID();
  await createOrganizationGroup({
    actor: owner,
    groupId: firstGroupId,
    name: "Alpha",
    organizationId,
  });
  await createOrganizationGroup({
    actor: owner,
    groupId: secondGroupId,
    name: "Beta",
    organizationId,
  });
  const head = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  if (!head) throw new Error("Expected organization policy");
  expect(head.version).toBeGreaterThanOrEqual(4);

  const deltaResponse = await getHistory(
    member,
    organizationId,
    head.stateHash,
    {
      afterVersion: String(head.version - 1),
    },
  );
  expect(deltaResponse.status, await deltaResponse.clone().text()).toBe(200);
  const delta = OrganizationPolicyHistoryResponseSchema.parse(
    await deltaResponse.json(),
  );
  expect(
    delta.evidence.organizationPayloads.map((row) => row.reference.version),
  ).toEqual([head.version]);
  expect(delta.beforeVersion).toBe(head.version + 1);
  expect(delta.nextBeforeVersion).toBeNull();
  expect(
    delta.evidence.groups.some(
      (group) => group.head.principalId === secondGroupId,
    ),
  ).toBe(true);

  const twoStepResponse = await getHistory(
    owner,
    organizationId,
    head.stateHash,
    {
      afterVersion: String(head.version - 2),
      beforeVersion: String(head.version + 1),
    },
  );
  expect(twoStepResponse.status, await twoStepResponse.clone().text()).toBe(
    200,
  );
  const twoStep = OrganizationPolicyHistoryResponseSchema.parse(
    await twoStepResponse.json(),
  );
  expect(
    twoStep.evidence.organizationPayloads.map((row) => row.reference.version),
  ).toEqual([head.version - 1, head.version]);
  expect(twoStep.nextBeforeVersion).toBeNull();

  for (const params of [
    { afterVersion: "0" },
    { afterVersion: String(head.version) },
    { afterVersion: String(head.version + 1) },
    { afterVersion: "2", beforeVersion: "3" },
  ]) {
    const bad = await getHistory(owner, organizationId, head.stateHash, params);
    expect(bad.status).toBe(400);
  }
});

test("afterVersion stops nextBeforeVersion once a multi-page delta reaches afterVersion + 1", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const initialRes = await routeApp.request(
    `/principals/organization/${organizationId}/policy`,
    { headers: { Authorization: `Bearer ${owner.token}` } },
  );
  expect(initialRes.status).toBe(200);
  const initial = PrincipalPolicyPageResponseSchema.parse(
    await initialRes.json(),
  );
  const head = await seedLongPrincipalHistory({
    actor: owner,
    policy: initial,
    throughVersion: 66,
  });
  const readPage = async (extra: Record<string, string>) => {
    const res = await requestAfterPrincipalPreparation(
      `/organizations/${organizationId}/policy-history?${new URLSearchParams({
        stateHash: head.stateHash,
        ...extra,
      })}`,
      { headers: { Authorization: `Bearer ${owner.token}` } },
    );
    expect(res.status, await res.clone().text()).toBe(200);
    return OrganizationPolicyHistoryResponseSchema.parse(await res.json());
  };

  // Single-step delta on a >32-version history ends immediately (nextBeforeVersion: null).
  const oneStep = await readPage({ afterVersion: "65" });
  expect(
    oneStep.evidence.organizationPayloads.map((row) => row.reference.version),
  ).toEqual([66]);
  expect(oneStep.nextBeforeVersion).toBeNull();

  // Exact single-page boundary (v34..v66 covers everything after v33).
  const boundary = await readPage({ afterVersion: "33" });
  expect(
    boundary.evidence.organizationPayloads.map((row) => row.reference.version),
  ).toEqual(Array.from({ length: 33 }, (_, i) => i + 34));
  expect(boundary.nextBeforeVersion).toBeNull();

  // Multi-page delta followed to completion with afterVersion held constant.
  const page1 = await readPage({ afterVersion: "20" });
  expect(
    page1.evidence.organizationPayloads.map((row) => row.reference.version),
  ).toEqual(Array.from({ length: 33 }, (_, i) => i + 34));
  expect(page1.nextBeforeVersion).toBe(35);

  const page2 = await readPage({
    afterVersion: "20",
    beforeVersion: String(page1.nextBeforeVersion),
  });
  expect(
    page2.evidence.organizationPayloads.map((row) => row.reference.version),
  ).toEqual(Array.from({ length: 14 }, (_, i) => i + 21));
  expect(page2.nextBeforeVersion).toBeNull();
}, 30_000);
