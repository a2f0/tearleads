import { db } from "@tearleads/api-shared/postgres";
import type { TestUser } from "@tearleads/test-utils";
import invariant from "invariant";
import {
  getCurrentPrincipalState,
  getPrincipalStatePayloadForState,
  listCurrentPrincipalProjectionMembers,
} from "../../../src/access/read/principalStateStore";
import { groupPolicyPayload } from "../principals/groupPolicyPayload";
import { requestPreparedPrincipalPolicy } from "../principals/principalHistoryRequest";
import {
  loadVerifiedPrincipalPolicy,
  submitOrganizationGroupPolicyCommit,
} from "../principals/principalPolicy";
import {
  loadOrganizationGroups,
  signPrincipalPolicyBundle,
} from "../principals/principalPolicyFixture";
import { withGroupMembershipContainerMutations } from "./organizationMembershipGrants";

const ADMIN_GROUP_SIGNED_AT = "2026-05-05T00:00:00.000Z";

export async function prepareAdminGroupProjectionUpdate(input: {
  readonly actor: TestUser;
  readonly organizationId: string;
  readonly updateProjection: (
    currentProjection: readonly {
      readonly role: "admin" | "member";
      readonly userId: string;
    }[],
  ) => readonly {
    readonly role: "admin" | "member";
    readonly userId: string;
  }[];
}) {
  const { adminGroupId } = await loadOrganizationGroups(input.organizationId);
  const currentState = await getCurrentPrincipalState(
    "group",
    adminGroupId,
    db,
  );
  invariant(currentState, "expected current Admins state");
  const currentPolicy = await loadVerifiedPrincipalPolicy(
    db,
    "group",
    adminGroupId,
  );
  const currentProjection = (
    await listCurrentPrincipalProjectionMembers("group", adminGroupId, db)
  ).map((member) => ({
    userId: member.userId,
    role: member.role,
  }));
  const nextProjection = input.updateProjection(currentProjection);
  const signedState = await signPrincipalPolicyBundle({
    actor: input.actor,
    grants: currentPolicy.grants,
    keyEpoch: currentState.keyEpoch + 1,
    payloadCiphertext: await groupPolicyPayload(adminGroupId, nextProjection),
    prevStateHash: currentState.stateHash,
    principalId: adminGroupId,
    projection: nextProjection,
    signedAt: ADMIN_GROUP_SIGNED_AT,
    version: currentState.version + 1,
  });

  return {
    adminGroupId,
    request: await withGroupMembershipContainerMutations({
      actor: input.actor,
      currentPolicy,
      signedState,
    }),
  };
}

export async function submitAddOrganizationMember(input: {
  readonly actor: TestUser;
  readonly identityTrustDomain?: string | undefined;
  readonly member: TestUser;
  readonly organizationId: string;
}): Promise<{
  readonly memberGroupId: string;
  readonly response: Response | null;
}> {
  const { memberGroupId } = await loadOrganizationGroups(input.organizationId);
  const currentPolicy = await loadVerifiedPrincipalPolicy(
    db,
    "group",
    memberGroupId,
  );
  const currentState = currentPolicy.state;
  const currentPayload = await getPrincipalStatePayloadForState(
    "group",
    memberGroupId,
    currentState.stateHash,
    db,
  );
  invariant(currentPayload, "expected current Members payload");
  if (
    currentPolicy.projection.some(
      (member) => member.userId === input.member.userId,
    )
  ) {
    return { memberGroupId, response: null };
  }
  const projection = [
    ...currentPolicy.projection.map((projectionMember) => ({
      userId: projectionMember.userId,
      role: projectionMember.role,
      identityBundleFingerprint: projectionMember.identityBundleFingerprint,
    })),
    {
      userId: input.member.userId,
      role: "member" as const,
    },
  ];
  const signedState = await signPrincipalPolicyBundle({
    actor: input.actor,
    externalAuthority: null,
    grants: currentPolicy.grants,
    ...(input.identityTrustDomain === undefined
      ? {}
      : { identityTrustDomain: input.identityTrustDomain }),
    keyEpoch: currentState.keyEpoch + 1,
    payloadCiphertext: currentPayload.ciphertext,
    prevStateHash: currentState.stateHash,
    principalId: memberGroupId,
    projection,
    signedAt: new Date("2026-04-08T16:00:00.000Z").toISOString(),
    version: currentState.version + 1,
  });

  const response = await submitOrganizationGroupPolicyCommit({
    actor: input.actor,
    groupId: memberGroupId,
    groupPolicy: await withGroupMembershipContainerMutations({
      actor: input.actor,
      currentPolicy,
      signedState,
    }),
    organizationId: input.organizationId,
    ...(input.identityTrustDomain === undefined
      ? {}
      : {
          request: (path, init) =>
            requestPreparedPrincipalPolicy(
              `${input.identityTrustDomain}${path}`,
              init,
            ),
        }),
  });
  return { memberGroupId, response };
}
