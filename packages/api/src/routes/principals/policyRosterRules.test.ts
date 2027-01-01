import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { organizationRosterEntries } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import { isContainerMutationResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { addUserToAdminGroup } from "../../../test/helpers/organizations/organizationAdmin";
import { addOrganizationMember } from "../../../test/helpers/organizations/organizationMembership";
import {
  putReservedGroupSuccessor,
  signGroupPolicyForActor,
} from "../../../test/helpers/principals/policyFixtures";
import { putGroupPolicy } from "../../../test/helpers/principals/principalPolicy";
import {
  expectJsonErrorResponse,
  insertOrganizationGroupRow,
  shareRootWithPeer,
} from "../../../test/helpers/principals/principalRouteFixtures";
import {
  registerAndAuthenticateWithOrganization,
  registerUser,
} from "../../../test/helpers/registerUser";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";

function listRosterStatus(organizationId: string) {
  return db
    .select({
      status: organizationRosterEntries.status,
      userId: organizationRosterEntries.userId,
    })
    .from(organizationRosterEntries)
    .where(eq(organizationRosterEntries.organizationId, organizationId));
}

async function setupActorAndRegisteredPeer() {
  const actor = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  const peer = createTestUser();
  await registerUser(peer);
  return { actor, organizationId, peer };
}

async function expectActiveRosterMember(
  organizationId: string,
  userId: string,
): Promise<void> {
  expect(await listRosterStatus(organizationId)).toContainEqual({
    status: "active",
    userId,
  });
}

async function expectReservedGroupSuccessorRejected(
  input: Parameters<typeof putReservedGroupSuccessor>[0] & {
    readonly expectedMessage: string;
  },
) {
  const { expectedMessage, ...successorInput } = input;
  const result = await putReservedGroupSuccessor(successorInput);
  await expectJsonErrorResponse(result.response, 409, expectedMessage);
  return result;
}

test("PUT /principals/:principalType/:principalId/policy syncs org roster from Members reachability", async () => {
  const {
    actor,
    organizationId,
    peer: member,
  } = await setupActorAndRegisteredPeer();

  await addOrganizationMember({ actor, member, organizationId });
  await expectActiveRosterMember(organizationId, member.userId);
});

test("PUT /principals/:principalType/:principalId/policy rejects Admins users who are not organization members", async () => {
  const {
    actor,
    organizationId,
    peer: outsider,
  } = await setupActorAndRegisteredPeer();

  await expectReservedGroupSuccessorRejected({
    actor,
    expectedMessage:
      "Principal contains users who are not active organization members",
    groupKind: "admin",
    organizationId,
    projection: [
      { userId: actor.userId, role: "admin" },
      { userId: outsider.userId, role: "admin" },
    ],
  });
});

test("PUT /principals/:principalType/:principalId/policy rejects a Members removal that strands an admin", async () => {
  // Removing someone from Members takes them off the roster but leaves Admins
  // untouched, which would leave an admin nobody can see and nobody bills.
  // Admins has to be unwound first — the order the disable flow already uses.
  const {
    actor,
    organizationId,
    peer: admin,
  } = await setupActorAndRegisteredPeer();
  await addUserToAdminGroup({ actor, member: admin, organizationId });

  // The roster and policy removal roll back rather than stranding an admin.
  const { currentState, groupId } = await expectReservedGroupSuccessorRejected({
    actor,
    expectedMessage:
      "Remove users from other organization groups before removing them from Members",
    groupKind: "member",
    organizationId,
    projection: [{ userId: actor.userId, role: "admin" }],
  });
  expect((await getCurrentPrincipalState("group", groupId, db))?.version).toBe(
    currentState.version,
  );
});

test("PUT Members policy rejects direct-grant removal and rolls back", async () => {
  const {
    actor,
    organizationId,
    peer: member,
  } = await setupActorAndRegisteredPeer();
  const { shareResponse: grantResponse } = await shareRootWithPeer(
    actor,
    member,
  );
  expect(isContainerMutationResponse(await grantResponse.json())).toBe(true);

  const { currentState, groupId } = await expectReservedGroupSuccessorRejected({
    actor,
    expectedMessage:
      "Members with direct container grants must be unshared before removal",
    groupKind: "member",
    organizationId,
    projection: [{ userId: actor.userId, role: "admin" }],
  });
  expect(
    (await getCurrentPrincipalState("group", groupId, db))?.stateHash,
  ).toBe(currentState.stateHash);
  await expectActiveRosterMember(organizationId, member.userId);
});

test("PUT /principals/:principalType/:principalId/policy rejects disabled roster users in non-Members groups", async () => {
  const {
    actor,
    organizationId,
    peer: disabledUser,
  } = await setupActorAndRegisteredPeer();
  await db.insert(organizationRosterEntries).values({
    organizationId,
    userId: disabledUser.userId,
    status: "disabled",
    disabledAt: new Date("2026-05-24T12:00:00.000Z"),
    disabledByUserId: actor.userId,
  });

  const groupId = await insertOrganizationGroupRow(organizationId);
  const signedState = await signGroupPolicyForActor({
    actor,
    principalId: groupId,
    projection: [
      { userId: actor.userId, role: "admin" },
      { userId: disabledUser.userId, role: "member" },
    ],
  });

  const response = await putGroupPolicy({
    actor,
    organizationId,
    principalId: groupId,
    signedState,
  });

  await expectJsonErrorResponse(
    response,
    409,
    "Principal contains disabled organization users",
  );
  expect(await getCurrentPrincipalState("group", groupId, db)).toBeNull();
});
