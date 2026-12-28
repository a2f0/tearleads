import type {
  OrganizationDirectory,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
  OrganizationPolicyGroupChange,
  OrganizationPolicyHistoryEntry,
} from "@tearleads/client-sdk";
import {
  compactFingerprint,
  getAccessLabel,
  getRosterUserLabel,
} from "../display";
import { ORG_MANAGER_LABELS } from "../labels";
import type { PolicyHistoryHydrationStatus } from "./policyHistoryHydrationState";
import {
  getPolicyFolderAccessLabel,
  getPolicyGroupChangeLabel,
  getPolicyMemberAddedLabel,
  getPolicyMemberRemovedLabel,
  getPolicyMemberRoleChangedLabel,
  getPolicyTransitionLabel,
  POLICY_HISTORY_LABELS,
} from "./policyHistoryLabels";

type GroupPolicyHistoryEntry =
  OrganizationGroupPolicyHistory["entries"][number];
export type PolicyHistoryEntry =
  GroupPolicyHistoryEntry | OrganizationPolicyHistoryEntry;
export type PolicyMemberChange = GroupPolicyHistoryEntry["changes"][number];
type PolicyGrantChange = NonNullable<
  OrganizationPolicyGroupChange["grantChanges"]
>[number];

/** One signed version, as both the list and its detail read it. */
export interface PolicyHistoryRow {
  readonly entry: PolicyHistoryEntry;
  /** Closed hydration state for missing or pending group details. */
  readonly hydrationStatus?: PolicyHistoryHydrationStatus | undefined;
  /** Null for the first version, or while the version before is not loaded. */
  readonly previousKeyEpoch: number | null;
}

/** What resolves the ids in a policy to names a reader knows. */
export interface PolicyHistoryNames {
  readonly directory: OrganizationDirectory | null;
  readonly groups: readonly OrganizationGroupSummary[] | undefined;
  /** The built-in Members group, which `groups` leaves out. */
  readonly memberGroupId: string | null;
  readonly profileDisplayNamesByUserId: ReadonlyMap<string, string>;
}

export function getPolicyHistoryRows(
  entries: ReadonlyArray<PolicyHistoryEntry>,
  hydrationStatus: PolicyHistoryHydrationStatus = "ready",
): PolicyHistoryRow[] {
  return entries.map((entry, index) => {
    const older = entries[index + 1];
    return {
      entry,
      ...(hydrationStatus === "ready" ? {} : { hydrationStatus }),
      previousKeyEpoch:
        older?.version === entry.version - 1 ? older.keyEpoch : null,
    };
  });
}

/** Null for a group's own history, which has no groups to report on. */
export function getPolicyGroupChanges(
  entry: PolicyHistoryEntry,
): { readonly changes: OrganizationPolicyGroupChange[] | null } | null {
  return "groupChanges" in entry ? { changes: entry.groupChanges } : null;
}

/**
 * The entry's own membership changes, without those a changed group already
 * shows, including the admin-group mirror. Unrelated organization changes
 * remain visible.
 */
export function getPolicyMembershipChanges(
  entry: PolicyHistoryEntry,
): PolicyMemberChange[] {
  const groupMembers = (getPolicyGroupChanges(entry)?.changes ?? []).flatMap(
    (group) => group.changes ?? [],
  );
  return entry.changes.filter(
    (change) =>
      !groupMembers.some(
        (member) =>
          member.userId === change.userId &&
          member.changeType === change.changeType &&
          member.previousRole === change.previousRole &&
          member.nextRole === change.nextRole,
      ),
  );
}

export function getPolicyUserLabel(
  userId: string,
  names: PolicyHistoryNames,
): string {
  const user = names.directory?.users.find(
    (candidate) => candidate.userId === userId,
  );
  return getRosterUserLabel(
    { isSelf: user?.isSelf ?? false, userId },
    names.profileDisplayNamesByUserId,
  );
}

/**
 * The name with the id it belongs to. People choose their own names, so a
 * version's detail must tell two of the same name apart.
 */
export function getPolicyUserIdentityLabel(
  userId: string,
  names: PolicyHistoryNames,
): string {
  const label = getPolicyUserLabel(userId, names);
  const id = compactFingerprint(userId);
  return label === id ? id : `${label} (${id})`;
}

export function getPolicyGroupName(
  groupId: string,
  names: PolicyHistoryNames,
): string {
  if (groupId === names.memberGroupId) {
    return ORG_MANAGER_LABELS.members;
  }
  const name = names.groups
    ?.find((group) => group.groupId === groupId)
    ?.name?.trim();
  return name || compactFingerprint(groupId);
}

export function getPolicyGrantTransition(change: PolicyGrantChange): string {
  const label = (access: PolicyGrantChange["nextAccess"]) =>
    access ? getAccessLabel(access) : ORG_MANAGER_LABELS.none;
  return getPolicyTransitionLabel(
    label(change.previousAccess),
    label(change.nextAccess),
  );
}

export function isPolicyKeyRotated(change: {
  readonly keyEpoch: number;
  readonly previousKeyEpoch: number | null;
}): boolean {
  return (
    change.previousKeyEpoch !== null &&
    change.keyEpoch !== change.previousKeyEpoch
  );
}

function describeMemberChange(
  change: PolicyMemberChange,
  names: PolicyHistoryNames,
): string {
  const label = getPolicyUserLabel(change.userId, names);
  switch (change.changeType) {
    case "added":
      return getPolicyMemberAddedLabel(label, change.nextRole);
    case "removed":
      return getPolicyMemberRemovedLabel(label);
    case "role_changed":
      return getPolicyMemberRoleChangedLabel(label, change.nextRole);
  }
}

/**
 * A group that was created or deleted is one change, whoever it held. An
 * updated one says what was updated; its key rotation is reported only when
 * nothing else is, because removing somebody always brings one.
 */
function describeGroupChange(
  change: OrganizationPolicyGroupChange,
  names: PolicyHistoryNames,
): string[] {
  const groupName = getPolicyGroupName(change.groupId, names);
  const whole = getPolicyGroupChangeLabel(change.changeType, groupName);
  if (change.changeType !== "updated") {
    return [whole];
  }

  const parts = [
    ...(change.changes ?? []).map((member) =>
      describeMemberChange(member, names),
    ),
    ...(change.grantChanges ?? []).map((grant) =>
      getPolicyFolderAccessLabel(
        grant.previousAccess && getAccessLabel(grant.previousAccess),
        grant.nextAccess && getAccessLabel(grant.nextAccess),
      ),
    ),
  ];
  if (parts.length === 0 && isPolicyKeyRotated(change)) {
    parts.push(POLICY_HISTORY_LABELS.keyRotated);
  }
  return parts.length === 0
    ? [whole]
    : parts.map((part) => `${groupName}: ${part}`);
}

export function getMissingPolicyDirectoriesLabel(
  hydrationStatus: PolicyHistoryHydrationStatus = "ready",
): string {
  switch (hydrationStatus) {
    case "loading":
      return POLICY_HISTORY_LABELS.groupDetailsLoadingBody;
    case "offline":
      return POLICY_HISTORY_LABELS.groupDetailsOffline;
    case "ready":
    case "unavailable":
      return POLICY_HISTORY_LABELS.groupDetailsUnavailable;
  }
}

/** What a version with no change to name says instead. */
export function describeUnnamedChange({
  entry,
  hydrationStatus,
  previousKeyEpoch,
}: PolicyHistoryRow): string {
  const groupChanges = getPolicyGroupChanges(entry);
  if (groupChanges?.changes === null) {
    return getMissingPolicyDirectoriesLabel(hydrationStatus);
  }
  if (isPolicyKeyRotated({ keyEpoch: entry.keyEpoch, previousKeyEpoch })) {
    return POLICY_HISTORY_LABELS.keyRotated;
  }
  return groupChanges
    ? POLICY_HISTORY_LABELS.policyUpdated
    : POLICY_HISTORY_LABELS.noMembershipChanges;
}

/** One version's list summary: named changes, plus any missing-details notice. */
export interface PolicyHistoryChangeSummary {
  /** Named changes, or one fallback phrase when none is named. Never empty. */
  readonly changes: readonly string[];
  /**
   * Shown beside named changes when group details could not be read; null
   * when they were read, or when no named changes exist (already in `changes[0]`).
   */
  readonly notice: string | null;
  /** Full newline-separated tooltip covering every change and any notice. */
  readonly title: string;
}

/**
 * Everything a version changed, a phrase each, without hiding missing group
 * details. `changes` never includes the missing-details notice alongside named
 * changes, so "+N more" counts only actual changes.
 */
export function describePolicyChanges(
  row: PolicyHistoryRow,
  names: PolicyHistoryNames,
): PolicyHistoryChangeSummary {
  const groupChanges = getPolicyGroupChanges(row.entry);
  const groups = groupChanges?.changes ?? [];
  const phrases = [
    ...groups.flatMap((change) => describeGroupChange(change, names)),
    ...getPolicyMembershipChanges(row.entry).map((change) =>
      describeMemberChange(change, names),
    ),
  ];
  if (phrases.length === 0) {
    const fallback = describeUnnamedChange(row);
    return { changes: [fallback], notice: null, title: fallback };
  }
  const missingDirectories = groupChanges?.changes === null;
  const pendingGroups = groups.some(
    (change) => change.groupDetailsStatus === "pending",
  );
  if (missingDirectories || pendingGroups) {
    const hydrationStatus = row.hydrationStatus ?? "ready";
    const notice =
      hydrationStatus === "loading"
        ? POLICY_HISTORY_LABELS.groupDetailsLoadingNotice
        : POLICY_HISTORY_LABELS.groupDetailsUnavailableNotice;
    const detail = getMissingPolicyDirectoriesLabel(hydrationStatus);
    return {
      changes: phrases,
      notice,
      title: [...phrases, detail].join("\n"),
    };
  }
  return {
    changes: phrases,
    notice: null,
    title: phrases.join("\n"),
  };
}
