import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { computePrincipalStateHash } from "@tearleads/crypto";
import type { PutPrincipalPolicyRequest } from "@tearleads/validators/request";
import {
  getCurrentPrincipalState,
  listCurrentPrincipalProjectionMembers,
} from "../../access/read/principalStateStore";
import { assertOrganizationTwoFactorStanding } from "../../utils/requestTwoFactorStanding";
import { requireDirectOrganizationAccess } from "../organizations/access";
import { wasOrganizationGroupDeleted } from "../organizations/groups/groupTombstone";
import {
  loadGroupOrganizationDescriptor,
  loadOrganizationDescriptor,
} from "../organizations/organizationDescriptors";
import { isCurrentOrganizationAdminAuthority } from "../organizations/principalPolicyExternalAuthority";
import {
  lockOrganizationReadModelHeadForUpdateInTransaction,
  lockOrganizationReadModelHeadInTransaction,
} from "../organizations/readModel/readModelChanges";
import type { OrganizationPolicyTarget } from "./principalPolicyAuthorityConstraints";
import { PrincipalPolicyError } from "./shared";

export interface PutPrincipalPolicyInput extends PutPrincipalPolicyRequest {
  expectedPrincipalId: string;
  expectedPrincipalType: "group" | "organization";
  requesterUserId: string;
}

function policyTargetChanged(): PrincipalPolicyError {
  return new PrincipalPolicyError(
    "Organization policy target changed during mutation",
    409,
  );
}

export async function loadRosterSyncTargetForPrincipal(input: {
  readonly input: PutPrincipalPolicyInput;
  readonly tx: DatabaseTransaction;
}): Promise<OrganizationPolicyTarget | null> {
  const organization =
    input.input.expectedPrincipalType === "organization"
      ? await loadOrganizationDescriptor(
          input.tx,
          input.input.expectedPrincipalId,
        )
      : await loadGroupOrganizationDescriptor(
          input.tx,
          input.input.expectedPrincipalId,
        );
  return organization
    ? {
        organizationId: organization.organizationId,
        memberGroupId: organization.memberGroupId,
      }
    : null;
}

export async function isOrgAdminAuthorizedPrincipalPolicySigner(
  tx: DatabaseTransaction,
  input: PutPrincipalPolicyInput,
  signerUserId: string,
): Promise<boolean> {
  if (input.expectedPrincipalType === "organization") {
    return false;
  }
  const group = await loadGroupOrganizationDescriptor(
    tx,
    input.expectedPrincipalId,
  );
  return Boolean(
    group &&
      (await isCurrentOrganizationAdminAuthority({
        executor: tx,
        organizationId: group.organizationId,
        signerUserId,
        submittedAuthority: input.state.externalAuthority,
      })),
  );
}

async function lockExactReplayTarget(input: {
  readonly policy: PutPrincipalPolicyInput;
  readonly submittedStateHash: string;
  readonly target: OrganizationPolicyTarget;
  readonly tx: DatabaseTransaction;
}): Promise<OrganizationPolicyTarget> {
  const lockedHead = await lockOrganizationReadModelHeadInTransaction(
    input.tx,
    input.target.organizationId,
  );
  const lockedTarget = await loadRosterSyncTargetForPrincipal({
    input: input.policy,
    tx: input.tx,
  });
  const lockedState = await getCurrentPrincipalState(
    input.policy.expectedPrincipalType,
    input.policy.expectedPrincipalId,
    input.tx,
  );
  if (
    !lockedTarget ||
    lockedHead === null ||
    lockedTarget.organizationId !== input.target.organizationId ||
    lockedState?.stateHash !== input.submittedStateHash
  ) {
    throw policyTargetChanged();
  }
  return lockedTarget;
}

interface LockedOrganizationPolicyTarget {
  readonly target: OrganizationPolicyTarget;
  /** True only when direct org-admin access was verified on a non-replay path. */
  readonly verifiedDirectAdmin: boolean;
}

export async function lockOrganizationReadModelForPolicyMutation(
  tx: DatabaseTransaction,
  input: PutPrincipalPolicyInput,
  options?: {
    /**
     * Organization + user whose direct admin access was already verified in
     * this transaction under the organization's principal & read-model locks.
     */
    readonly verifiedDirectAdmin?:
      | { readonly organizationId: string; readonly userId: string }
      | undefined;
  },
): Promise<LockedOrganizationPolicyTarget | null> {
  const target = await loadRosterSyncTargetForPrincipal({ input, tx });
  if (!target) {
    if (
      input.expectedPrincipalType === "group" &&
      (await wasOrganizationGroupDeleted({
        executor: tx,
        groupId: input.expectedPrincipalId,
      }))
    ) {
      throw new PrincipalPolicyError(
        "Deleted organization group policies cannot be replayed",
        409,
      );
    }
    return null;
  }
  assertOrganizationTwoFactorStanding(target.organizationId);
  const currentState = await getCurrentPrincipalState(
    input.expectedPrincipalType,
    input.expectedPrincipalId,
    tx,
  );
  const submittedStateHash = await computePrincipalStateHash(input.state);
  if (currentState?.stateHash === submittedStateHash) {
    return {
      target: await lockExactReplayTarget({
        policy: input,
        submittedStateHash,
        target,
        tx,
      }),
      verifiedDirectAdmin: false,
    };
  }
  const authorizationProjection = currentState
    ? await listCurrentPrincipalProjectionMembers(
        input.expectedPrincipalType,
        input.expectedPrincipalId,
        tx,
      )
    : input.projection;
  const directAdminAlreadyVerified =
    options?.verifiedDirectAdmin?.organizationId === target.organizationId &&
    options.verifiedDirectAdmin.userId === input.state.signerUserId;
  if (input.expectedPrincipalType === "group" && !directAdminAlreadyVerified) {
    await requireDirectOrganizationAccess({
      executor: tx,
      organizationId: target.organizationId,
      requireAdmin: true,
      userId: input.state.signerUserId,
    });
  }
  const isDirectAdmin = authorizationProjection.some(
    (member) =>
      member.userId === input.state.signerUserId && member.role === "admin",
  );
  if (
    input.expectedPrincipalType === "organization" &&
    !isDirectAdmin &&
    !(await isOrgAdminAuthorizedPrincipalPolicySigner(
      tx,
      input,
      input.state.signerUserId,
    ))
  ) {
    throw new PrincipalPolicyError(
      "Principal state signer must be an admin",
      403,
    );
  }
  const headLocked = await lockOrganizationReadModelHeadForUpdateInTransaction(
    tx,
    target.organizationId,
  );
  if (!headLocked) {
    throw new Error("Organization read-model cursor head is missing");
  }
  const lockedTarget = await loadRosterSyncTargetForPrincipal({ input, tx });
  if (!lockedTarget || lockedTarget.organizationId !== target.organizationId) {
    throw policyTargetChanged();
  }
  return {
    target: lockedTarget,
    verifiedDirectAdmin: input.expectedPrincipalType === "group",
  };
}
