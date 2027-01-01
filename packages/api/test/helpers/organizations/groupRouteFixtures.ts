import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  principalMembershipProjection,
  principalStates,
} from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { isCreateOrganizationGroupResponse } from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { getCurrentPrincipalState } from "../../../src/access/read/principalStateStore";
import { routeApp } from "../../../src/routeApp";
import { buildContainerGrantRequest } from "../containers/containerGrantMutation";
import { createChildContainerFixture } from "../keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../keyingWriterProjectionKit";
import { registerAndAuthenticateUsers } from "../principalPolicyReadFixtures";
import { registeredProjection } from "../principals/policyProjection";
import { loadOrganizationGroups } from "../principals/principalPolicyFixture";
import { requestAfterPrincipalPreparation } from "../principals/principalPreparationRequest";
import { createGroupRequest } from "./organizationGroup";
import { getDefaultOrganizationId } from "./organizationMembership";

type RequestClient = Pick<typeof routeApp, "request">;

type GroupRouteTransport =
  | { readonly app: RequestClient; readonly raw?: never }
  | { readonly app?: never; readonly raw?: boolean };

export function postOrganizationGroup(
  input: GroupRouteTransport & {
    readonly actor?: Pick<TestUser, "token">;
    readonly body: unknown;
    readonly organizationId: string;
  },
): Promise<Response> | Response {
  const path = `/organizations/${input.organizationId}/groups`;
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

export async function createOrganizationGroupAndAssert(
  input: GroupRouteTransport & {
    readonly actor: TestUser;
    readonly groupId?: string;
    readonly includeActorAsAdmin?: boolean;
    readonly name: string;
    readonly organizationId: string;
  },
) {
  const groupId = input.groupId ?? crypto.randomUUID();
  const request = await createGroupRequest({
    actor: input.actor,
    groupId,
    includeActorAsAdmin: input.includeActorAsAdmin,
    name: input.name,
  });
  const response = await postOrganizationGroup({
    actor: input.actor,
    body: request,
    organizationId: input.organizationId,
    ...(input.app ? { app: input.app } : input.raw ? { raw: input.raw } : {}),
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

async function injectTamperedGroupProjectionMember(input: {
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

async function injectTamperedOrganizationMember(input: {
  readonly organizationId: string;
  readonly role: "admin" | "member";
  readonly userId: string;
}): Promise<void> {
  const { adminGroupId, memberGroupId } = await loadOrganizationGroups(
    input.organizationId,
  );
  await injectTamperedGroupProjectionMember({
    groupId: input.role === "admin" ? adminGroupId : memberGroupId,
    role: input.role,
    userId: input.userId,
  });
}

export async function setupTamperedOrganizationMember(
  role: "admin" | "member",
): Promise<{
  readonly organizationId: string;
  readonly outsider: TestUser;
  readonly owner: TestUser;
}> {
  const owner = createTestUser();
  const outsider = createTestUser();
  await registerAndAuthenticateUsers(owner, outsider);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  await injectTamperedOrganizationMember({
    organizationId,
    role,
    userId: outsider.userId,
  });
  return { organizationId, outsider, owner };
}

export async function expectOrganizationIntegrityConflict(
  path: string,
  user: Pick<TestUser, "token">,
): Promise<void> {
  const response = await routeApp.request(path, {
    headers: { Authorization: `Bearer ${user.token}` },
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Organization access policy failed integrity verification",
  });
}

export function buildOwnerChildReadGrant(
  fixture: Awaited<ReturnType<typeof createOwnerMemberChildContainer>>,
) {
  return buildContainerGrantRequest({
    accessLevel: "read",
    parentKekState: fixture.root.kekState,
    previous: fixture.childBundle,
    previousContainerPath: [fixture.root.bundle, fixture.childBundle],
    previousKekState: fixture.childKek,
    recipient: fixture.member,
    signer: fixture.owner,
  });
}

export async function createOwnerMemberChildContainer() {
  const owner = createTestUser();
  const member = createTestUser();
  await registerAndAuthenticateUsers(owner, member);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainerFixture({
    parent: { bundle: root.bundle, kekState: root.kekState },
    signer: owner,
  });
  const childBundle = await accessManifestFromContainerResponse(child.response);
  const childKek = await kekStateFromContainerResponse(child.response);
  return { childBundle, childKek, member, organizationId, owner, root };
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
