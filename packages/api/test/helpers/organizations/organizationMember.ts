import { db } from "@tearleads/api-shared/postgres";
import { normalizePrincipalProjectionMembers } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import { groupPolicyPayload } from "../principals/groupPolicyPayload";
import { registeredProjection } from "../principals/policyProjection";
import {
  loadVerifiedPrincipalPolicy,
  submitOrganizationGroupPolicyCommit,
} from "../principals/principalPolicy";
import {
  loadOrganizationGroups,
  signPrincipalPolicyBundle,
} from "../principals/principalPolicyFixture";
import { withGroupMembershipContainerMutations } from "./organizationMembershipGrants";

interface MemberGroupUsersMutationInput {
  actor: TestUser;
  memberUserIds: readonly string[];
  organizationId: string;
  /** Sends the policy commit; defaults to the preparation-following route. */
  request?: (path: string, init: RequestInit) => Response | Promise<Response>;
}

async function updateMemberGroupUsers(
  input: MemberGroupUsersMutationInput,
  operation: "add" | "remove",
): Promise<void> {
  const { memberGroupId } = await loadOrganizationGroups(input.organizationId);
  const currentPolicy = await loadVerifiedPrincipalPolicy(
    db,
    "group",
    memberGroupId,
  );
  const currentState = currentPolicy.state;
  const existingProjection = currentPolicy.projection.map((member) => ({
    userId: member.userId,
    role: member.role,
    identityBundleFingerprint: member.identityBundleFingerprint,
  }));
  const projection = normalizePrincipalProjectionMembers(
    await registeredProjection(
      operation === "add"
        ? [
            ...existingProjection,
            ...input.memberUserIds.map((userId) => ({
              userId,
              role: "member" as const,
            })),
          ]
        : existingProjection.filter(
            (member) => !input.memberUserIds.includes(member.userId),
          ),
    ),
  );
  const signedState = await signPrincipalPolicyBundle({
    actor: input.actor,
    grants: currentPolicy.grants,
    keyEpoch: currentState.keyEpoch + 1,
    payloadCiphertext: await groupPolicyPayload(memberGroupId, projection),
    prevStateHash: currentState.stateHash,
    principalId: memberGroupId,
    projection,
    signedAt: new Date("2026-05-12T12:00:00.000Z").toISOString(),
    version: currentState.version + 1,
  });

  const response = await submitOrganizationGroupPolicyCommit({
    actor: input.actor,
    groupId: memberGroupId,
    ...(input.request ? { request: input.request } : {}),
    groupPolicy: await withGroupMembershipContainerMutations({
      actor: input.actor,
      currentPolicy,
      signedState,
    }),
    organizationId: input.organizationId,
  });
  if (!response.ok) {
    throw new Error(
      `Failed to update organization membership: ${response.status} ${await response.text()}`,
    );
  }
}

export function addMemberGroupUser(
  input: Omit<MemberGroupUsersMutationInput, "memberUserIds"> & {
    memberUserId: string;
  },
): Promise<void> {
  return updateMemberGroupUsers(
    { ...input, memberUserIds: [input.memberUserId] },
    "add",
  );
}

export function addMemberGroupUsers(
  input: MemberGroupUsersMutationInput,
): Promise<void> {
  return updateMemberGroupUsers(input, "add");
}

export function removeMemberGroupUser(
  input: Omit<MemberGroupUsersMutationInput, "memberUserIds"> & {
    memberUserId: string;
  },
): Promise<void> {
  return updateMemberGroupUsers(
    { ...input, memberUserIds: [input.memberUserId] },
    "remove",
  );
}
