import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { eq } from "drizzle-orm";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import {
  loadOrganizationGroups,
  registerAndAuthenticateUsers,
} from "../../../test/helpers/principalPolicyReadFixtures";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { createRequestLifetimeBindings } from "../../middleware/requestLifetime";
import { routeApp } from "../../routeApp";

test("history verification opts in through shared workflows, including indirect organization reads", async () => {
  const actor = createTestUser();
  await registerAndAuthenticateUsers(actor);
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, actor.userId));
  if (!user) throw new Error("Expected registered user");
  const organizationId = user.defaultOrganizationId;
  const { adminGroupId } = await loadOrganizationGroups(organizationId);
  const organization = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  if (!organization) throw new Error("Expected organization policy");
  const root = await bootstrapRoot(actor);
  const cases: readonly {
    body?: string;
    method?: string;
    overrides: readonly number[];
    path: string;
    status: number;
  }[] = [
    {
      path: `/organizations/${organizationId}/data-usage`,
      status: 200,
      overrides: [0],
    },
    {
      path: `/organizations/${organizationId}/read-model`,
      status: 200,
      overrides: [0],
    },
    {
      path: `/principals/group/${adminGroupId}/policy`,
      status: 200,
      overrides: [0],
    },
    {
      path: `/organizations/${organizationId}/policy-history?stateHash=${organization.stateHash}`,
      status: 200,
      overrides: [0],
    },
    {
      path: "/containers/writer-projections/query",
      method: "POST",
      body: JSON.stringify({ containerIds: [root.kekState.containerId] }),
      status: 200,
      overrides: [0],
    },
    { path: "/organizations/invalid/data-usage", status: 400, overrides: [] },
    { path: "/auth/sessions", status: 200, overrides: [] },
  ];
  for (const { path, method, body, status, overrides } of cases) {
    const request = new Request(`http://localhost${path}`, {
      method: method ?? "GET",
      headers: {
        Authorization: `Bearer ${actor.token}`,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body }),
    });
    const timeouts: number[] = [];
    const response = await routeApp.fetch(
      request,
      createRequestLifetimeBindings(request, {
        timeout(actual, seconds) {
          expect(actual).toBe(request);
          timeouts.push(seconds);
        },
      }),
    );
    expect(response.status).toBe(status);
    expect(timeouts).toEqual([...overrides]);
  }
});
