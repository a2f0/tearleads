import type { OrganizationPolicyGroupChange } from "@tearleads/client-sdk";
import { getOrgManagerPolicyRoleLabel } from "../labels";

export const POLICY_HISTORY_LABELS = {
  added: "Added",
  change: "Change",
  date: "Date",
  folderAccess: "Folder access",
  folderId: "folder ID",
  groupDetailsGone: "Details are no longer available.",
  groupDetailsLoading: "Loading details...",
  groupDetailsLoadingBody: "Loading group change details...",
  groupDetailsLoadingNotice: "Loading group details...",
  groupDetailsOffline: "Details are unavailable while offline.",
  groupDetailsUnavailable:
    "Group change details are unavailable. Try Refresh when online.",
  groupDetailsUnavailableNotice: "Group details unavailable",
  keyEpoch: "Key epoch",
  keyRotated: "Key rotated",
  membership: "Membership",
  noMembershipChanges: "No membership changes",
  policyUpdated: "Policy updated",
  removed: "Removed",
  roleChanged: "Role changed",
  signature: "Signature",
  signedAt: "Signed",
  signedBy: "Signed by",
  stateHash: "State hash",
  version: "Version",
  versionNotLoaded:
    "This version isn't part of the policy history loaded so far.",
} as const;

const GROUP_CHANGE_LABELS = {
  created: "Group created",
  deleted: "Group deleted",
  updated: "Group updated",
} satisfies Record<OrganizationPolicyGroupChange["changeType"], string>;

export function getPolicyVersionLabel(version: number): string {
  return `${POLICY_HISTORY_LABELS.version} ${version}`;
}

export function getPolicyGroupChangeLabel(
  changeType: OrganizationPolicyGroupChange["changeType"],
  groupName: string,
): string {
  return `${GROUP_CHANGE_LABELS[changeType]}: ${groupName}`;
}

export function getPolicyTransitionLabel(
  previous: number | string,
  next: number | string,
): string {
  return `${previous} → ${next}`;
}

/** Only an admin's role is named: a plain member is what being added means. */
export function getPolicyMemberAddedLabel(
  memberLabel: string,
  role: string | null,
): string {
  return role === "admin"
    ? `${memberLabel} added as admin`
    : `${memberLabel} added`;
}

export function getPolicyMemberRemovedLabel(memberLabel: string): string {
  return `${memberLabel} removed`;
}

export function getPolicyMemberRoleChangedLabel(
  memberLabel: string,
  role: string | null,
): string {
  return `${memberLabel} made ${getOrgManagerPolicyRoleLabel(role)}`;
}

/** Null access is a folder newly shared with the group, or no longer shared. */
export function getPolicyFolderAccessLabel(
  previous: string | null,
  next: string | null,
): string {
  if (next === null) {
    return "folder access removed";
  }
  return previous === null
    ? `folder shared (${next})`
    : `folder access ${getPolicyTransitionLabel(previous, next)}`;
}

export function getPolicyMoreChangesLabel(count: number): string {
  return `+${count} more`;
}
