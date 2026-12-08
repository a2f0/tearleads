import { RESERVED_ORGANIZATION_GROUP_NAMES } from "@tearleads/app-domain/utils/organizationGroupNames";
import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import { groupSignedName, ORG_MANAGER_LABELS } from "../labels";

export interface RosterDisableMembershipTarget {
  readonly groupId: string;
  readonly name: string;
}

/** Remove every other signed group membership before disabling the roster. */
export async function loadRosterDisableMembershipTargets(input: {
  disabledUserId: string;
  groups: ReadonlyArray<OrganizationGroupSummary>;
  isOperationActive: (organizationId: string) => boolean;
  memberGroupId: string;
  organizationId: string;
  orgManagerActions: Pick<
    ReturnType<typeof useOrgManagerActions>,
    "loadDirectoryAndGroups" | "loadGroupMembers"
  >;
  setError: (error: string) => void;
}): Promise<RosterDisableMembershipTarget[] | null> {
  // Reconcile the organization read model once up front so memberships added
  // remotely (including in newly created groups) are never skipped.
  const reconciled = await input.orgManagerActions.loadDirectoryAndGroups();
  if (!input.isOperationActive(input.organizationId)) return null;
  if (!reconciled) {
    input.setError(ORG_MANAGER_LABELS.failedLoadGroupMembers);
    return null;
  }
  const memberGroupId = reconciled.memberGroupId;
  const groups = [
    ...reconciled.groups.filter((group) => group.groupId !== memberGroupId),
    {
      groupId: memberGroupId,
      name: RESERVED_ORGANIZATION_GROUP_NAMES.members,
      nameUnreadable: false,
    },
  ];
  const targets: RosterDisableMembershipTarget[] = [];
  for (const group of groups) {
    const members = await input.orgManagerActions.loadGroupMembers(
      group.groupId,
      { reconcile: false },
    );
    if (!input.isOperationActive(input.organizationId)) return null;
    if (!members) {
      input.setError(ORG_MANAGER_LABELS.failedLoadGroupMembers);
      return null;
    }
    if (!members.members.some(({ userId }) => userId === input.disabledUserId))
      continue;
    // A removal binds to the group's signed name, so a membership in a group
    // without a readable name refuses the disable before anything changes.
    const name = groupSignedName(group);
    if (name === null) {
      input.setError(ORG_MANAGER_LABELS.groupNameUnavailable);
      return null;
    }
    targets.push({ groupId: group.groupId, name });
  }
  if (targets.length === 0) {
    input.setError(ORG_MANAGER_LABELS.userNotFound);
    return null;
  }
  return targets;
}
