import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { principalMembershipProjection } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  PrincipalPolicyPageResponseSchema,
  PrincipalPolicyUnchangedResponseSchema,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { getDefaultOrganizationId } from "../../../test/helpers/organizations/organizationMembership";
import { registerAndAuthenticateUsers } from "../../../test/helpers/principalPolicyReadFixtures";
import { seedLongPrincipalHistory } from "../../../test/helpers/principals/longPrincipalHistory";
import { routeApp } from "../../routeApp";

async function getPage(actor: TestUser, principalId: string, query = "") {
  for (let attempt = 0; attempt < 12; attempt++) {
    const response = await routeApp.request(
      `/principals/organization/${principalId}/policy${query}`,
      {
        headers: { Authorization: `Bearer ${actor.token}` },
      },
    );
    if (response.status !== 202) return response;
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  }
  throw new Error("Fixture preparation did not converge");
}

test("policy pages remain pinned after a concurrent update and verify live authorization", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const initial = PrincipalPolicyPageResponseSchema.parse(
    await (await getPage(owner, organizationId)).json(),
  );
  const head = await seedLongPrincipalHistory({
    actor: owner,
    policy: initial,
    throughVersion: 65,
  });
  const firstResponse = await getPage(owner, organizationId);
  expect(firstResponse.status).toBe(200);
  expect(firstResponse.headers.get("Cache-Control")).toBe("private, no-store");
  const first = PrincipalPolicyPageResponseSchema.parse(
    await firstResponse.json(),
  );
  expect(first.currentState.stateHash).toBe(head.stateHash);
  expect(first.historyPage.nextAfterVersion).toBe(32);
  const next = await seedLongPrincipalHistory({
    actor: owner,
    policy: { ...initial, currentState: head },
    throughVersion: 66,
  });
  const query = `?afterVersion=32&stateHash=${head.stateHash}`;
  const secondResponse = await getPage(owner, organizationId, query);
  expect(secondResponse.status, await secondResponse.clone().text()).toBe(200);
  const second = PrincipalPolicyPageResponseSchema.parse(
    await secondResponse.json(),
  );
  expect(second.currentState).toEqual(first.currentState);
  expect(second.currentPayload).toEqual(first.currentPayload);
  expect(second.currentMemberEnvelopes).toEqual(first.currentMemberEnvelopes);
  expect(second.previousStates.map(({ state }) => state.version)).toEqual(
    Array.from({ length: 32 }, (_, index) => index + 33),
  );
  expect(second.historyPage.nextAfterVersion).toBeNull();

  // Warm both prefixes, then corrupt only the newer live projection. Serving
  // the older valid pin must not skip verification of current authorization.
  await db
    .update(principalMembershipProjection)
    .set({ role: "member" })
    .where(
      and(
        eq(principalMembershipProjection.principalId, organizationId),
        eq(principalMembershipProjection.stateHash, next.stateHash),
        eq(principalMembershipProjection.userId, owner.userId),
      ),
    );
  const corrupted = await getPage(owner, organizationId, query);
  expect(corrupted.status).toBe(409);
  expect(await corrupted.json()).toEqual(
    expect.objectContaining({ error: expect.stringContaining("projection") }),
  );
}, 30_000);

async function getPolicyPage(actor: TestUser, principalId: string, query = "") {
  const response = await getPage(actor, principalId, query);
  expect(response.status, await response.clone().text()).toBe(200);
  return PrincipalPolicyPageResponseSchema.parse(await response.json());
}

test("conditional resume serves delta pages when ifVersion/ifStateHash matches history and falls back otherwise", async () => {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const initial = await getPolicyPage(owner, organizationId);
  const v65 = await seedLongPrincipalHistory({
    actor: owner,
    policy: initial,
    throughVersion: 65,
  });
  const v66 = await seedLongPrincipalHistory({
    actor: owner,
    policy: { ...initial, currentState: v65 },
    throughVersion: 66,
  });

  // Unchanged live head with resume=true still returns bare unchanged reply.
  const unchangedRes = await getPage(
    owner,
    organizationId,
    `?ifVersion=66&ifStateHash=${v66.stateHash}&resume=true`,
  );
  expect(unchangedRes.status).toBe(200);
  expect(
    PrincipalPolicyUnchangedResponseSchema.parse(await unchangedRes.json()),
  ).toMatchObject({ unchanged: true, head: { stateHash: v66.stateHash } });

  // +1 advance with matching base hash returns only v66 (0 previousStates).
  const oneStep = await getPolicyPage(
    owner,
    organizationId,
    `?ifVersion=65&ifStateHash=${v65.stateHash}&resume=true`,
  );
  expect(oneStep.currentState.version).toBe(66);
  expect(oneStep.previousStates).toEqual([]);
  expect(oneStep.historyPage).toEqual({
    afterVersion: 65,
    nextAfterVersion: null,
  });

  // Multi-page advance (>32 versions) starts right after ifVersion.
  const multi = await getPolicyPage(
    owner,
    organizationId,
    `?ifVersion=1&ifStateHash=${initial.currentState.stateHash}&resume=true`,
  );
  expect(multi.previousStates.map(({ state }) => state.version)).toEqual(
    Array.from({ length: 32 }, (_, index) => index + 2),
  );
  expect(multi.historyPage).toEqual({ afterVersion: 1, nextAfterVersion: 33 });

  // Mismatched hash or version ahead of live head falls back to genesis (afterVersion=0).
  for (const fallbackQuery of [
    `?ifVersion=65&ifStateHash=${"0".repeat(64)}&resume=true`,
    `?ifVersion=70&ifStateHash=${v66.stateHash}&resume=true`,
    `?ifVersion=65&ifStateHash=${v65.stateHash}&resume=false`,
  ]) {
    const page = await getPolicyPage(owner, organizationId, fallbackQuery);
    expect(page.historyPage).toEqual({ afterVersion: 0, nextAfterVersion: 32 });
    expect(page.previousStates[0]?.state.version).toBe(1);
  }

  // Invalid combinations with resume return 400.
  for (const badQuery of [
    "?resume=true",
    "?ifVersion=65&resume=true",
    `?ifStateHash=${v65.stateHash}&resume=true`,
    `?ifVersion=65&ifStateHash=${v65.stateHash}&stateHash=${v66.stateHash}&resume=true`,
    `?ifVersion=65&ifStateHash=${v65.stateHash}&afterVersion=1&resume=true`,
  ]) {
    expect((await getPage(owner, organizationId, badQuery)).status).toBe(400);
  }
}, 30_000);
