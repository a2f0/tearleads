import { db } from "@tearleads/api-shared/postgres";
import type { createTestUser, TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import {
  getCurrentPrincipalState,
  listCurrentPrincipalProjectionMembers,
} from "../../../src/access/read/principalStateStore";
import { toPrincipalStateExternalAuthority } from "../principalState";
import { submitOrganizationGroupPolicyCommit } from "../principals/principalPolicy";
import { loadOrganizationGroups } from "../principals/principalPolicyFixture";
import { prepareAdminGroupProjectionUpdate } from "./organizationGroupPolicyCommit";
import { addOrganizationMember } from "./organizationMembership";

export async function getCurrentOrganizationAdminAuthority(
  organizationId: string,
) {
  const { adminGroupId } = await loadOrganizationGroups(organizationId);
  const state = await getCurrentPrincipalState("group", adminGroupId, db);
  invariant(state, "expected current Admins state");
  return toPrincipalStateExternalAuthority(state);
}

/**
 * Adds a user to the organization's Admins group, seeding Members first.
 *
 * Members-then-Admins is the order production uses (`prepareRosterImport`), and
 * since group nesting was removed the server requires it: Admins no longer
 * contains Members transitively, so an Admins-only user would be an admin on no
 * roster and on nobody's invoice, which the policy PUT now rejects.
 */
async function ensureOrganizationMember(input: {
  actor: ReturnType<typeof createTestUser>;
  member: TestUser;
  organizationId: string;
}): Promise<void> {
  const { memberGroupId } = await loadOrganizationGroups(input.organizationId);
  const currentMembers = await listCurrentPrincipalProjectionMembers(
    "group",
    memberGroupId,
    db,
  );
  if (currentMembers.some((member) => member.userId === input.member.userId)) {
    return;
  }
  await addOrganizationMember(input);
}

export async function prepareUserForAdminGroup(input: {
  actor: ReturnType<typeof createTestUser>;
  member: TestUser;
  organizationId: string;
}) {
  await ensureOrganizationMember(input);
  return prepareAdminGroupProjectionUpdate({
    actor: input.actor,
    organizationId: input.organizationId,
    updateProjection: (currentProjection) => [
      ...currentProjection,
      { userId: input.member.userId, role: "admin" as const },
    ],
  });
}

export async function addUserToAdminGroup(input: {
  actor: ReturnType<typeof createTestUser>;
  member: TestUser;
  organizationId: string;
}): Promise<string> {
  const prepared = await prepareUserForAdminGroup(input);

  const response = await submitOrganizationGroupPolicyCommit({
    actor: input.actor,
    groupId: prepared.adminGroupId,
    groupPolicy: prepared.request,
    organizationId: input.organizationId,
  });
  if (!response.ok) {
    throw new Error(
      `Failed to update organization Admins: ${response.status} ${await response.text()}`,
    );
  }
  return prepared.adminGroupId;
}

/**
 * Removes `member` from Admins, leaving only `actor`: the group key rotates
 * and is wrapped for the actor alone.
 */
export async function prepareUserRemovalFromAdminGroup(input: {
  actor: ReturnType<typeof createTestUser>;
  member: TestUser;
  organizationId: string;
}) {
  return prepareAdminGroupProjectionUpdate({
    actor: input.actor,
    organizationId: input.organizationId,
    updateProjection: (currentProjection) =>
      currentProjection.filter(
        (projectionMember) => projectionMember.userId !== input.member.userId,
      ),
  });
}
