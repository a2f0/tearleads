import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type { CommitOrganizationGroupPolicyRequest } from "@tearleads/validators/request";
import type { CommitOrganizationGroupPolicyResponse } from "@tearleads/validators/response";
import { assertOrganizationTwoFactorStanding } from "../../utils/requestTwoFactorStanding";
import {
  CarriedRekeyStageError,
  toContainerMutationErrorFromStageError,
} from "../containers/carriedRekeyStages";
import { toMutationError } from "../containers/mutations/errors";
import { OrganizationManagerError } from "../organizations/errors";
import { loadCommittedReadModelDeltaInTransaction } from "../organizations/readmodel/readModelMutationDelta";
import {
  lockGroupPolicyRematerializationInTransaction,
  lockGroupReferenceExclusiveInTransaction,
  sortGroupReferenceIds,
} from "./groupReferenceLock";
import { runPrincipalHistoryTransaction } from "./history/principalHistoryTransaction";
import {
  lockOrganizationGroupMutationInTransaction,
  lockPrincipalMutationInTransaction,
} from "./principalMutationLock";
import { principalPolicyCommitOutcome } from "./principalPolicyCommitOutcome";
import {
  loadRosterSyncTargetForPrincipal,
  type PutPrincipalPolicyInput,
} from "./principalPolicyMutationAuthorization";
import {
  assertPutPrincipalPolicyRouteBinding,
  preparePrincipalPolicyInTransaction,
  putPrincipalPolicyInTransaction,
} from "./putPrincipalPolicy";
import {
  PrincipalPolicyError,
  principalPolicyErrorFromContainerMutation,
  toPrincipalPolicyError,
} from "./shared";

export interface CommitOrganizationGroupPolicyResult {
  readonly policy: CommitOrganizationGroupPolicyResponse;
  readonly reactivatedTwoFactorRequiredUserIds: readonly string[];
  readonly replayed: boolean;
  readonly sharedWithYouUserIds: readonly string[];
}

interface CommitPolicyInput {
  readonly groupId: string;
  readonly organizationId: string;
  /** The read-model cursor the caller holds, for the committed delta. */
  readonly readModelCursor?: string | undefined;
  readonly request: CommitOrganizationGroupPolicyRequest;
  readonly requesterUserId: string;
}

async function lockEnrollmentReferences(
  tx: DatabaseTransaction,
  input: CommitPolicyInput,
  memberGroupId: string,
): Promise<void> {
  if (!input.request.memberPolicy) return;
  // Container grants acquire shared references in this same order.
  // Lock both before either policy takes its own reference or org row.
  await lockGroupPolicyRematerializationInTransaction(tx);
  for (const groupId of sortGroupReferenceIds([input.groupId, memberGroupId])) {
    await lockGroupReferenceExclusiveInTransaction(tx, groupId);
  }
}

async function commitRosterEnrollment(
  tx: DatabaseTransaction,
  input: CommitPolicyInput,
  memberGroupId: string,
  identityTrustDomain: string,
  verifiedDirectAdmin: boolean,
) {
  const memberInput = input.request.memberPolicy
    ? {
        ...input.request.memberPolicy,
        expectedPrincipalId: memberGroupId,
        expectedPrincipalType: "group" as const,
        requesterUserId: input.requesterUserId,
      }
    : null;
  if (memberInput) {
    assertPutPrincipalPolicyRouteBinding(memberInput);
    if (input.groupId === memberGroupId) {
      throw new PrincipalPolicyError("Members policy is duplicated", 400);
    }
    await lockPrincipalMutationInTransaction(tx, "group", memberGroupId);
  }
  return memberInput
    ? await putPrincipalPolicyInTransaction(
        tx,
        memberInput,
        identityTrustDomain,
        verifiedDirectAdmin
          ? {
              // preparePrincipalPolicyInTransaction just verified direct org admin
              // access on a non-replay path under the org principal & read-model locks.
              verifiedDirectAdmin: {
                organizationId: input.organizationId,
                userId: input.requesterUserId,
              },
            }
          : undefined,
      )
    : null;
}

/** The group, optional roster enrollment and directory commit, in one transaction. */
async function commitInTransaction(
  tx: DatabaseTransaction,
  {
    groupInput,
    identityTrustDomain,
    input,
    organizationInput,
  }: {
    readonly groupInput: PutPrincipalPolicyInput;
    readonly identityTrustDomain: string;
    readonly input: CommitPolicyInput;
    readonly organizationInput: PutPrincipalPolicyInput;
  },
): Promise<CommitOrganizationGroupPolicyResult> {
  await lockOrganizationGroupMutationInTransaction(
    tx,
    input.organizationId,
    input.groupId,
  );
  const outcome = await principalPolicyCommitOutcome(tx, input);
  if (outcome.response) {
    return {
      policy: outcome.response,
      reactivatedTwoFactorRequiredUserIds: [],
      sharedWithYouUserIds: [],
      replayed: true,
    };
  }
  const target = await loadRosterSyncTargetForPrincipal({
    input: groupInput,
    tx,
  });
  if (!target || target.organizationId !== input.organizationId) {
    throw new PrincipalPolicyError(
      "Group does not belong to the committed organization",
      404,
    );
  }
  await lockEnrollmentReferences(tx, input, target.memberGroupId);
  // Check direct admin access against the intact predecessor directory.
  // Each apply still verifies the signed policy and its authority.
  // The organization lock remains held through all three policy writes.
  const { apply: applyGroup, verifiedDirectAdmin } =
    await preparePrincipalPolicyInTransaction(
      tx,
      groupInput,
      identityTrustDomain,
    );
  const member = await commitRosterEnrollment(
    tx,
    input,
    target.memberGroupId,
    identityTrustDomain,
    verifiedDirectAdmin,
  );
  const group = await applyGroup();
  const organization = await putPrincipalPolicyInTransaction(
    tx,
    organizationInput,
    identityTrustDomain,
  );
  const policy = {
    ...(member ? { memberPolicy: member.policy } : {}),
    groupPolicy: group.policy,
    organizationPolicy: organization.policy,
  };
  await outcome.save(policy);
  // After the last write, and outside the stored receipt a replay returns.
  const readModel = await loadCommittedReadModelDeltaInTransaction({
    heldCursor: input.readModelCursor,
    organizationId: input.organizationId,
    sessionUserId: input.requesterUserId,
    tx,
  });
  return {
    policy: readModel ? { ...policy, readModel } : policy,
    reactivatedTwoFactorRequiredUserIds: [
      ...new Set([
        ...(member?.reactivatedTwoFactorRequiredUserIds ?? []),
        ...group.reactivatedTwoFactorRequiredUserIds,
        ...organization.reactivatedTwoFactorRequiredUserIds,
      ]),
    ],
    replayed: false,
    sharedWithYouUserIds: [
      ...new Set([
        ...(member?.sharedWithYouUserIds ?? []),
        ...group.sharedWithYouUserIds,
        ...organization.sharedWithYouUserIds,
      ]),
    ],
  };
}

export async function runCommitOrganizationGroupPolicyWorkflow(
  db: ApiDatabase,
  input: CommitPolicyInput,
  identityTrustDomain: string,
): Promise<CommitOrganizationGroupPolicyResult> {
  const groupInput: PutPrincipalPolicyInput = {
    ...input.request.groupPolicy,
    expectedPrincipalId: input.groupId,
    expectedPrincipalType: "group",
    requesterUserId: input.requesterUserId,
  };
  const organizationInput: PutPrincipalPolicyInput = {
    ...input.request.organizationPolicy,
    expectedPrincipalId: input.organizationId,
    expectedPrincipalType: "organization",
    requesterUserId: input.requesterUserId,
  };
  assertPutPrincipalPolicyRouteBinding(groupInput);
  assertPutPrincipalPolicyRouteBinding(organizationInput);

  try {
    assertOrganizationTwoFactorStanding(input.organizationId);
    return await runPrincipalHistoryTransaction(db, (tx) =>
      commitInTransaction(tx, {
        groupInput,
        identityTrustDomain,
        input,
        organizationInput,
      }),
    );
  } catch (error) {
    if (error instanceof CarriedRekeyStageError) {
      throw principalPolicyErrorFromContainerMutation(
        toContainerMutationErrorFromStageError(error),
      );
    }
    const containerMutationError = toMutationError(error);
    if (containerMutationError) {
      throw principalPolicyErrorFromContainerMutation(containerMutationError);
    }
    if (error instanceof OrganizationManagerError) {
      throw new PrincipalPolicyError(error.message, error.status, error.code);
    }
    const principalPolicyError = toPrincipalPolicyError(error);
    if (principalPolicyError) {
      throw principalPolicyError;
    }
    throw error;
  }
}
