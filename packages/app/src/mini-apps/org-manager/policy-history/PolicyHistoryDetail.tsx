import type { OrganizationPolicyGroupChange } from "@tearleads/client-sdk";
import { useEffect, useId, useRef } from "react";
import {
  MiniAppClipboardButton,
  MiniAppInfoSection,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import {
  MiniAppKeyValueList,
  MiniAppKeyValueRow,
} from "../../../components/mini-app/MiniAppTable";
import { formatMiniAppDateTimeSeconds } from "../../../utils/formatMiniAppDate";
import { compactFingerprint } from "../display";
import { getOrgManagerPolicyRoleLabel, ORG_MANAGER_LABELS } from "../labels";
import {
  describeUnnamedChange,
  getMissingPolicyDirectoriesLabel,
  getPolicyGrantTransition,
  getPolicyGroupChanges,
  getPolicyGroupName,
  getPolicyMembershipChanges,
  getPolicyUserIdentityLabel,
  isPolicyKeyRotated,
  type PolicyHistoryNames,
  type PolicyHistoryRow,
  type PolicyMemberChange,
} from "./policyHistoryEntries";
import type { PolicyHistoryHydrationStatus } from "./policyHistoryHydrationState";
import {
  getPolicyGroupChangeLabel,
  getPolicyTransitionLabel,
  getPolicyVersionLabel,
  POLICY_HISTORY_LABELS,
} from "./policyHistoryLabels";

const MEMBER_CHANGE_LABELS = {
  added: POLICY_HISTORY_LABELS.added,
  removed: POLICY_HISTORY_LABELS.removed,
  role_changed: POLICY_HISTORY_LABELS.roleChanged,
} satisfies Record<PolicyMemberChange["changeType"], string>;

function getMemberRole(change: PolicyMemberChange): string | null {
  return change.changeType === "role_changed"
    ? getPolicyTransitionLabel(
        getOrgManagerPolicyRoleLabel(change.previousRole),
        getOrgManagerPolicyRoleLabel(change.nextRole),
      )
    : (change.nextRole ?? change.previousRole);
}

/** An id or hash beside the button that copies it in full. */
function CopyableIdentifier({
  display,
  label,
  value,
}: {
  display: string;
  label: string;
  value: string;
}) {
  return (
    <div className="org-manager-copyable-id">
      <span title={value}>{display}</span>
      <MiniAppClipboardButton label={`Copy ${label}`} value={value} />
    </div>
  );
}

function MemberChangeRow({
  change,
  names,
}: {
  change: PolicyMemberChange;
  names: PolicyHistoryNames;
}) {
  const role = getMemberRole(change);
  const label = getPolicyUserIdentityLabel(change.userId, names);
  return (
    <MiniAppKeyValueRow
      label={MEMBER_CHANGE_LABELS[change.changeType]}
      title={change.userId}
    >
      {role ? `${label}, ${role}` : label}
    </MiniAppKeyValueRow>
  );
}

function getMissingGroupDetailsLabel(
  status: OrganizationPolicyGroupChange["groupDetailsStatus"],
  hydrationStatus: PolicyHistoryHydrationStatus,
): string {
  if (status !== "pending") {
    return POLICY_HISTORY_LABELS.groupDetailsGone;
  }
  switch (hydrationStatus) {
    case "loading":
      return POLICY_HISTORY_LABELS.groupDetailsLoading;
    case "offline":
      return POLICY_HISTORY_LABELS.groupDetailsOffline;
    case "ready":
    case "unavailable":
      return POLICY_HISTORY_LABELS.groupDetailsUnavailable;
  }
}

function GroupChangeSection({
  change,
  hydrationStatus,
  names,
}: {
  change: OrganizationPolicyGroupChange;
  hydrationStatus: PolicyHistoryHydrationStatus;
  names: PolicyHistoryNames;
}) {
  const members = change.changes ?? [];
  const grants = change.grantChanges ?? [];
  const rotated = isPolicyKeyRotated(change);
  const missingDetailsLabel = getMissingGroupDetailsLabel(
    change.groupDetailsStatus,
    hydrationStatus,
  );

  return (
    <MiniAppInfoSection
      heading={getPolicyGroupChangeLabel(
        change.changeType,
        getPolicyGroupName(change.groupId, names),
      )}
      title={change.groupId}
    >
      {change.changes === null ? (
        <MiniAppStatus>{missingDetailsLabel}</MiniAppStatus>
      ) : null}
      {members.length > 0 || grants.length > 0 || rotated ? (
        <MiniAppKeyValueList>
          {members.map((member) => (
            <MemberChangeRow
              change={member}
              key={`${member.userId}:${member.changeType}`}
              names={names}
            />
          ))}
          {grants.map((grant) => (
            <MiniAppKeyValueRow
              key={grant.containerId}
              label={POLICY_HISTORY_LABELS.folderAccess}
            >
              <div>{getPolicyGrantTransition(grant)}</div>
              <CopyableIdentifier
                display={compactFingerprint(grant.containerId)}
                label={POLICY_HISTORY_LABELS.folderId}
                value={grant.containerId}
              />
            </MiniAppKeyValueRow>
          ))}
          {rotated && change.previousKeyEpoch !== null ? (
            <MiniAppKeyValueRow label={POLICY_HISTORY_LABELS.keyRotated}>
              {getPolicyTransitionLabel(
                change.previousKeyEpoch,
                change.keyEpoch,
              )}
            </MiniAppKeyValueRow>
          ) : null}
        </MiniAppKeyValueList>
      ) : null}
    </MiniAppInfoSection>
  );
}

function PolicyChangeSections({
  names,
  row,
}: {
  names: PolicyHistoryNames;
  row: PolicyHistoryRow;
}) {
  const membership = getPolicyMembershipChanges(row.entry);
  const groupChanges = getPolicyGroupChanges(row.entry);
  const groups = groupChanges?.changes ?? [];

  if (membership.length === 0 && groups.length === 0) {
    return <MiniAppStatus>{describeUnnamedChange(row)}</MiniAppStatus>;
  }

  const hydrationStatus = row.hydrationStatus ?? "ready";

  return (
    <>
      {groups.map((change) => (
        <GroupChangeSection
          change={change}
          hydrationStatus={hydrationStatus}
          key={change.groupId}
          names={names}
        />
      ))}
      {membership.length > 0 ? (
        <MiniAppInfoSection heading={POLICY_HISTORY_LABELS.membership}>
          <MiniAppKeyValueList>
            {membership.map((change) => (
              <MemberChangeRow
                change={change}
                key={`${change.userId}:${change.changeType}`}
                names={names}
              />
            ))}
          </MiniAppKeyValueList>
        </MiniAppInfoSection>
      ) : null}
      {groupChanges?.changes === null ? (
        <MiniAppStatus>
          {getMissingPolicyDirectoriesLabel(hydrationStatus)}
        </MiniAppStatus>
      ) : null}
    </>
  );
}

/**
 * One version in full, in the list's place: who signed it and when, every
 * change it made, and the ids that identify it, which the list has no room for.
 */
export function PolicyHistoryDetail({
  focusOnOpen,
  names,
  row,
}: {
  /** Take focus, and with it the scroll position, from the row left behind. */
  focusOnOpen: boolean;
  names: PolicyHistoryNames;
  row: PolicyHistoryRow;
}) {
  const { entry, previousKeyEpoch } = row;
  const titleId = useId();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const focusOnOpenRef = useRef(focusOnOpen);
  useEffect(() => {
    if (focusOnOpenRef.current) {
      titleRef.current?.focus();
    }
  }, []);
  const signatureIds = [
    { label: ORG_MANAGER_LABELS.userId, value: entry.signerUserId },
    {
      label: ORG_MANAGER_LABELS.signingKey,
      value: entry.signerUserKeyFingerprint,
    },
    { label: POLICY_HISTORY_LABELS.stateHash, value: entry.stateHash },
  ];

  return (
    <MiniAppSection
      aria-labelledby={titleId}
      className="org-manager-policy-version"
    >
      <MiniAppSectionHeading>
        <h2 id={titleId} ref={titleRef} tabIndex={-1}>
          {getPolicyVersionLabel(entry.version)}
        </h2>
      </MiniAppSectionHeading>
      <MiniAppKeyValueList>
        <MiniAppKeyValueRow
          label={POLICY_HISTORY_LABELS.signedAt}
          title={entry.signedAt}
        >
          {formatMiniAppDateTimeSeconds(entry.signedAt)}
        </MiniAppKeyValueRow>
        <MiniAppKeyValueRow
          label={POLICY_HISTORY_LABELS.signedBy}
          title={entry.signerUserId}
        >
          {getPolicyUserIdentityLabel(entry.signerUserId, names)}
        </MiniAppKeyValueRow>
        <MiniAppKeyValueRow label={POLICY_HISTORY_LABELS.keyEpoch}>
          {previousKeyEpoch !== null && previousKeyEpoch !== entry.keyEpoch
            ? getPolicyTransitionLabel(previousKeyEpoch, entry.keyEpoch)
            : entry.keyEpoch}
        </MiniAppKeyValueRow>
      </MiniAppKeyValueList>
      <PolicyChangeSections names={names} row={row} />
      <MiniAppInfoSection heading={POLICY_HISTORY_LABELS.signature}>
        <MiniAppKeyValueList>
          {signatureIds.map(({ label, value }) => (
            <MiniAppKeyValueRow key={label} label={label}>
              <CopyableIdentifier display={value} label={label} value={value} />
            </MiniAppKeyValueRow>
          ))}
        </MiniAppKeyValueList>
      </MiniAppInfoSection>
    </MiniAppSection>
  );
}
