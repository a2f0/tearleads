import type {
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
  OrganizationPolicyGroupChange,
  OrganizationPolicyHistory,
  OrganizationPolicyHistoryEntry,
} from "@tearleads/client-sdk";
import type {
  PolicyHistoryNames,
  PolicyMemberChange,
} from "./policyHistoryEntries";

export const ALICE_ADDED: PolicyMemberChange = {
  changeType: "added",
  nextRole: "member",
  previousRole: null,
  userId: "member-user",
};

export const ADA_REMOVED: PolicyMemberChange = {
  changeType: "removed",
  nextRole: null,
  previousRole: "member",
  userId: "admin-user",
};

/** The support group gaining Alice, unless `fields` say otherwise. */
export function groupChange(
  fields: Partial<OrganizationPolicyGroupChange> = {},
): OrganizationPolicyGroupChange {
  return {
    changes: [ALICE_ADDED],
    changeType: "updated",
    grantChanges: [],
    groupId: "support-group",
    keyEpoch: 1,
    previousKeyEpoch: 1,
    previousVersion: 1,
    version: 2,
    ...fields,
  };
}

const ENTRY = {
  changes: [],
  createdAt: "2026-09-24T12:00:00Z",
  keyEpoch: 1,
  memberCount: 1,
  signedAt: "2026-09-24T12:00:00Z",
  signerUserId: "admin-user",
  signerUserKeyFingerprint: "admin-signing-key",
};

export function organizationEntry(
  version: number,
  fields: Partial<OrganizationPolicyHistoryEntry> = {},
): OrganizationPolicyHistoryEntry {
  return {
    ...ENTRY,
    groupChanges: [groupChange()],
    stateHash: `state-${version}`,
    version,
    ...fields,
  };
}

export function groupEntry(
  version: number,
  fields: Partial<OrganizationGroupPolicyHistory["entries"][number]> = {},
): OrganizationGroupPolicyHistory["entries"][number] {
  return { ...ENTRY, stateHash: `state-${version}`, version, ...fields };
}

export function organizationHistory(
  ...entries: OrganizationPolicyHistoryEntry[]
): OrganizationPolicyHistory {
  return {
    entries,
    nextBeforeVersion: null,
    organizationId: "org-a",
    principalId: "org-a",
    principalType: "organization",
  };
}

const SUPPORT_GROUPS: OrganizationGroupSummary[] = [
  {
    createdAt: "2026-09-24T12:00:00Z",
    currentState: null,
    groupId: "support-group",
    isBuiltin: false,
    name: "Support",
    nameUnreadable: false,
    organizationId: "org-a",
  },
];

export const NAMES: PolicyHistoryNames = {
  directory: null,
  groups: SUPPORT_GROUPS,
  memberGroupId: "members-group",
  profileDisplayNamesByUserId: new Map([
    ["admin-user", "Ada"],
    ["member-user", "Alice"],
  ]),
};
