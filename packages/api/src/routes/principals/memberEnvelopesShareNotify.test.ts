import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import { prepareUserForAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { signGroupPolicyForActor } from "../../../test/helpers/principals/policyFixtures";
import {
  createPolicyTestGroup,
  runGetCurrentPrincipalPolicyWorkflow,
  submitOrganizationGroupPolicyCommit,
} from "../../../test/helpers/principals/principalPolicy";
import { expectCommittedGroupPolicyResponse } from "../../../test/helpers/principals/principalRouteFixtures";
import {
  registerAndAuthenticateWithOrganization,
  registerUser,
} from "../../../test/helpers/registerUser";
import { createRouteApp } from "../../routeApp";

async function submitAdminsAccessGain(
  publish: (event: Record<string, unknown>) => Promise<void>,
) {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const member = createTestUser();
  await registerUser(member);
  const prepared = await prepareUserForAdminGroup({
    actor,
    member,
    organizationId,
  });
  const app = createRouteApp({ publish });
  const response = await submitOrganizationGroupPolicyCommit({
    actor,
    groupId: prepared.adminGroupId,
    groupPolicy: prepared.request,
    organizationId,
    request: (path, init) => app.request(path, init),
  });
  return { actor, member, organizationId, response, ...prepared };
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
  const publishedEvents: Array<Record<string, unknown>> = [];
  const { member, response: putPolicyResponse } = await submitAdminsAccessGain(
    async (event) => {
      publishedEvents.push(event);
    },
  );

  expect(putPolicyResponse.status).toBe(200);
  expect(sharedWithYouUserIds(publishedEvents)).toEqual([member.userId]);
});

// The policy and envelopes commit before notification delivery, so a transient
// publish failure must not turn a real granted access gain into a 500.
// Allow the identity registrations and signed policy setup to run under suite load.
test("combined policy commit still succeeds when shared_with_you publish throws", async () => {
  const {
    adminGroupId,
    request,
    response: putPolicyResponse,
  } = await submitAdminsAccessGain(async () => {
    throw new Error("publish transport unavailable");
  });
  const storedPolicy = await expectCommittedGroupPolicyResponse(
    putPolicyResponse,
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
