import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  principalMembershipProjection,
  principalStates,
} from "@tearleads/api-shared/schema";
import type { TestUser } from "@tearleads/test-utils";
import { isCreateOrganizationGroupResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { getCurrentPrincipalState } from "../../../src/access/read/principalStateStore";
import { routeApp } from "../../../src/routeApp";
import { createGroupRequest } from "../organizationGroup";
import { registeredProjection } from "../policyProjection";
import { requestAfterPrincipalPreparation } from "../principalPreparationRequest";

type RequestClient = Pick<typeof routeApp, "request">;

export function postOrganizationGroup(input: {
  readonly actor?: Pick<TestUser, "token">;
  readonly app?: RequestClient;
  readonly body: unknown;
  readonly organizationId: string;
  readonly query?: string;
  readonly raw?: boolean;
}): Promise<Response> | Response {
  const path = `/organizations/${input.organizationId}/groups${input.query ? `?${input.query}` : ""}`;
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(input.actor ? { Authorization: `Bearer ${input.actor.token}` } : {}),
    },
    body: JSON.stringify(input.body),
  };
  if (input.app) {
    return input.app.request(path, init);
  }
  if (input.raw) {
    return routeApp.request(path, init);
  }
  return requestAfterPrincipalPreparation(path, init);
}

export async function createOrganizationGroupAndAssert(input: {
  readonly actor: TestUser;
  readonly app?: RequestClient;
  readonly groupId?: string;
  readonly includeActorAsAdmin?: boolean;
  readonly name: string;
  readonly organizationId: string;
  readonly query?: string;
  readonly raw?: boolean;
}) {
  const groupId = input.groupId ?? crypto.randomUUID();
  const request = await createGroupRequest({
    actor: input.actor,
    groupId,
    includeActorAsAdmin: input.includeActorAsAdmin,
    name: input.name,
  });
  const response = await postOrganizationGroup({
    actor: input.actor,
    ...(input.app ? { app: input.app } : {}),
    body: request,
    organizationId: input.organizationId,
    ...(input.query ? { query: input.query } : {}),
    ...(input.raw ? { raw: input.raw } : {}),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const created: unknown = await response.json();
  if (!isCreateOrganizationGroupResponse(created)) {
    throw new Error("expected created organization group response");
  }
  return { created, groupId, request };
}

export function putOrganizationProfile(input: {
  readonly actor: Pick<TestUser, "token">;
  readonly app?: RequestClient;
  readonly organizationId: string;
  readonly profileDocumentId: string | null;
}): Promise<Response> | Response {
  const client = input.app ?? routeApp;
  return client.request(`/organizations/${input.organizationId}/profile`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${input.actor.token}`,
    },
    body: JSON.stringify({ profileDocumentId: input.profileDocumentId }),
  });
}

export async function injectTamperedGroupProjectionMember(input: {
  readonly groupId: string;
  readonly role: "admin" | "member";
  readonly userId: string;
}): Promise<void> {
  const state = await getCurrentPrincipalState("group", input.groupId, db);
  if (!state) {
    throw new Error("expected current group policy state");
  }
  const [projection] = await registeredProjection([
    { userId: input.userId, role: input.role },
  ]);
  if (!projection) {
    throw new Error("expected registered user projection");
  }
  await db.insert(principalMembershipProjection).values({
    principalType: "group",
    principalId: input.groupId,
    stateHash: state.stateHash,
    ...projection,
  });
}

export async function deleteCurrentGroupPolicyState(
  groupId: string,
): Promise<void> {
  const state = await getCurrentPrincipalState("group", groupId, db);
  if (!state || state.version <= 1) {
    throw new Error("expected advanced group policy state");
  }
  await db
    .delete(principalStates)
    .where(
      and(
        eq(principalStates.principalType, "group"),
        eq(principalStates.principalId, groupId),
        eq(principalStates.version, state.version),
      ),
    );
}
