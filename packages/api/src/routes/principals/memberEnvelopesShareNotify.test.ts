import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import { isCommitOrganizationGroupPolicyResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import { prepareUserForAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { signGroupPolicyForActor } from "../../../test/helpers/principals/policyFixtures";
import {
  createPolicyTestGroup,
  runGetCurrentPrincipalPolicyWorkflow,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";
import {
  registerAndAuthenticateWithOrganization,
  registerUser,
} from "../../../test/helpers/registerUser";
import { createRouteApp } from "../../routeApp";

async function prepareAdminsAccessGainFixture() {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const member = createTestUser();
  await registerUser(member);
  const prepared = await prepareUserForAdminGroup({
    actor,
    member,
    organizationId,
  });
  return { actor, member, organizationId, ...prepared };
}

function sharedWithYouUserIds(
  events: ReadonlyArray<Record<string, unknown>>,
): string[] {
  return events
    .filter((event) => Reflect.get(event, "type") === "shared_with_you")
    .map((event) => Reflect.get(event, "userId"))
    .filter((userId): userId is string => typeof userId === "string");
}

test("combined policy commit for an ungranted group does not publish shared_with_you", async () => {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);

  const publishedEvents: Array<Record<string, unknown>> = [];
  const app = createRouteApp({
    publish: async (event) => {
      publishedEvents.push(event);
    },
  });

  const principalId = crypto.randomUUID();
  await createPolicyTestGroup(actor.userId, principalId);
  const signedState = await signGroupPolicyForActor({ actor, principalId });

  let original: { path: string; init: RequestInit } | undefined;
  const putPolicyResponse = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: principalId,
    groupPolicy: signedState,
    organizationId,
    request: (path, init) => {
      original = { path, init };
      return app.request(path, init);
    },
  });
  expect(putPolicyResponse.status).toBe(200);

  expect(sharedWithYouUserIds(publishedEvents)).toEqual([]);
  // Invalidation must not depend on gaining members: removals also reach
  // existing subscriptions through the changed principal identity.
  expect(publishedEvents).toContainEqual({
    type: "principal_access_changed",
    principalType: "group",
    principalId,
  });
  expect(publishedEvents).not.toContainEqual({
    type: "principal_access_changed",
    principalType: "organization",
    principalId: organizationId,
  });
  if (!original) throw new Error("Missing original policy request");
  const count = publishedEvents.length;
  const replay = await app.request(original.path, original.init);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(await putPolicyResponse.json());
  expect(publishedEvents).toHaveLength(count);
});

test("combined policy commit for granted Admins access notifies only the newly reachable user", async () => {
  const { actor, adminGroupId, member, organizationId, request } =
    await prepareAdminsAccessGainFixture();
  const publishedEvents: Array<Record<string, unknown>> = [];
  const app = createRouteApp({
    publish: async (event) => {
      publishedEvents.push(event);
    },
  });

  const putPolicyResponse = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: adminGroupId,
    groupPolicy: request,
    organizationId,
    request: (path, init) => app.request(path, init),
  });

  expect(putPolicyResponse.status).toBe(200);
  expect(sharedWithYouUserIds(publishedEvents)).toEqual([member.userId]);
});

// The policy and envelopes commit before notification delivery, so a transient
// publish failure must not turn a real granted access gain into a 500.
// Allow the identity registrations and signed policy setup to run under suite load.
test("combined policy commit still succeeds when shared_with_you publish throws", async () => {
  const { actor, adminGroupId, organizationId, request } =
    await prepareAdminsAccessGainFixture();

  const app = createRouteApp({
    publish: async () => {
      throw new Error("publish transport unavailable");
    },
  });

  const putPolicyResponse = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: adminGroupId,
    groupPolicy: request,
    organizationId,
    request: (path, init) => app.request(path, init),
  });
  expect(putPolicyResponse.status).toBe(200);
  const storedPolicy = await putPolicyResponse.json();
  invariant(
    isCommitOrganizationGroupPolicyResponse(storedPolicy),
    "expected compound principal policy response",
  );
  const sortByMemberId = <T extends { userId: string }>(
    envelopes: readonly T[],
  ) =>
    [...envelopes].sort((left, right) =>
      left.userId.localeCompare(right.userId),
    );
  const stored = await runGetCurrentPrincipalPolicyWorkflow(
    db,
    "group",
    adminGroupId,
  );
  expect(stored.currentState.stateHash).toBe(
    storedPolicy.groupPolicy.head.stateHash,
  );
  expect(sortByMemberId(stored.currentMemberEnvelopes.envelopes)).toEqual(
    sortByMemberId(request.memberEnvelopes),
  );
});
