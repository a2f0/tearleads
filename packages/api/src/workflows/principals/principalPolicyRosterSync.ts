import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { appendOrganizationReadModelChangeInTransaction } from "../organizations/readModel/readModelChanges";
import { syncOrganizationRosterFromMemberReachability } from "../organizations/roster";
import {
  assertManagedPrincipalRosterMembership,
  assertOrganizationGroupsRosterMembership,
} from "./managedPrincipalRosterMembership";
import { isOrganizationAdminsGroup } from "./organizationAdminsGroup";
import {
  loadRosterSyncTargetForPrincipal,
  type PutPrincipalPolicyInput,
} from "./principalPolicyMutationAuthorization";

export interface RosterSyncResult {
  readonly changedRosterUserIds: string[];
  readonly memberGroupId: string;
  readonly memberReachableUserIds: readonly string[];
  readonly organizationId: string;
  readonly reactivatedTwoFactorRequiredUserIds: readonly string[];
}

export async function syncRosterForStoredPrincipalState(input: {
  readonly request: PutPrincipalPolicyInput;
  readonly tx: DatabaseTransaction;
}): Promise<RosterSyncResult | null> {
  const rosterSyncTarget = await loadRosterSyncTargetForPrincipal({
    input: input.request,
    tx: input.tx,
  });
  if (!rosterSyncTarget) {
    return null;
  }

  const {
    activeUserIds: memberReachableUserIds,
    changedUserIds: changedRosterUserIds,
    reactivatedTwoFactorRequiredUserIds,
  } = await syncOrganizationRosterFromMemberReachability({
    disabledByUserId: input.request.state.signerUserId,
    executor: input.tx,
    memberGroupId: rosterSyncTarget.memberGroupId,
    organizationId: rosterSyncTarget.organizationId,
  });
  if (
    input.request.expectedPrincipalType === "organization" ||
    input.request.expectedPrincipalId !== rosterSyncTarget.memberGroupId
  ) {
    await assertManagedPrincipalRosterMembership({
      organizationId: rosterSyncTarget.organizationId,
      principalId: input.request.expectedPrincipalId,
      principalType: input.request.expectedPrincipalType,
      tx: input.tx,
    });
  } else {
    // A Members write just moved the roster underneath every other group.
    // No live group may be left holding an off-roster user.
    await assertOrganizationGroupsRosterMembership({
      organizationId: rosterSyncTarget.organizationId,
      tx: input.tx,
    });
  }
  return {
    ...rosterSyncTarget,
    changedRosterUserIds,
    memberReachableUserIds,
    reactivatedTwoFactorRequiredUserIds,
  };
}

export async function appendPolicyReadModelChanges(input: {
  readonly policy: PutPrincipalPolicyInput;
  readonly rosterSync: RosterSyncResult;
  readonly tx: DatabaseTransaction;
}): Promise<void> {
  const { expectedPrincipalId, expectedPrincipalType } = input.policy;
  const lanes: ("directory" | "groups" | "organizationPolicy")[] = [];
  if (input.rosterSync.changedRosterUserIds.length > 0) {
    lanes.push("directory");
  }
  if (expectedPrincipalType === "organization") {
    lanes.push("organizationPolicy");
  }
  const isOrganizationGroupChange = expectedPrincipalType === "group";
  if (
    isOrganizationGroupChange &&
    expectedPrincipalId !== input.rosterSync.memberGroupId
  ) {
    lanes.push("groups");
  }
  // Pending leave requests are served only to administrators, so a change
  // to Admins changes who sees them: re-stamp the directory lane.
  if (
    isOrganizationGroupChange &&
    !lanes.includes("directory") &&
    (await isOrganizationAdminsGroup(
      input.tx,
      input.rosterSync.organizationId,
      expectedPrincipalId,
    ))
  ) {
    lanes.push("directory");
  }
  await appendOrganizationReadModelChangeInTransaction(input.tx, {
    lanes,
    membershipGroupIds: isOrganizationGroupChange ? [expectedPrincipalId] : [],
    organizationId: input.rosterSync.organizationId,
  });
}
