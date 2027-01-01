import type {
  OrganizationDirectory,
  OrganizationDirectoryUser,
  OrganizationGroupMembers,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { type MouseEvent, useId, useMemo } from "react";
import {
  MiniAppHeader,
  MiniAppHeaderCopy,
  MiniAppSection,
  MiniAppSectionHeading,
  MiniAppStatePanel,
  MiniAppStatus,
  type MiniAppTabDescriptor,
  MiniAppTabList,
  MiniAppTabPanel,
} from "../../../components/mini-app/MiniAppLayout";
import { compactFingerprint, EMPTY_PROFILE_DISPLAY_NAMES } from "../display";
import { GrantSections } from "../grants/GrantSections";
import type { NamedGrant, NamedGrants } from "../grants/namedGrants";
import type {
  OpenPolicyVersion,
  SelectOrgManagerTab,
} from "../hooks/useOrgManagerRoute";
import {
  getOrgManagerEpochLabel,
  groupDisplayName,
  ORG_MANAGER_LABELS,
} from "../labels";
import { PolicyHistorySection } from "../policy-history/PolicyHistory";
import type { OrgManagerGrantRouteRef, OrgManagerGroupTab } from "../routes";
import { GroupAddMemberToolbar } from "./GroupAddMemberToolbar";
import { GroupMembers } from "./GroupMembers";
import { useGroupMemberAction } from "./useGroupMemberAction";

const GROUP_DETAIL_TABS: ReadonlyArray<
  MiniAppTabDescriptor<OrgManagerGroupTab>
> = [
  { id: "members", label: ORG_MANAGER_LABELS.members },
  { id: "policy-history", label: ORG_MANAGER_LABELS.policyHistory },
  { id: "grants", label: ORG_MANAGER_LABELS.grants },
];

function GroupGrantsTab({
  canRevokeGrants,
  grants,
  grantsPending,
  memberGroupId,
  mutating,
  openGrantRoute,
  revokeGrant,
  selectedGroupId,
}: {
  canRevokeGrants: boolean;
  grants: NamedGrants | null;
  grantsPending: boolean;
  memberGroupId: string | null;
  mutating: boolean;
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void;
  revokeGrant: (grant: NamedGrant) => void;
  selectedGroupId: string;
}) {
  const sections = useMemo(
    () =>
      grants
        ? [
            {
              className: "org-manager-fill-section",
              emptyLabel: ORG_MANAGER_LABELS.noDirectContainerLinks,
              grants: grants.grants.filter(
                (grant) =>
                  grant.subjectType === "group" &&
                  grant.subjectId === selectedGroupId,
              ),
              hidePrincipalColumn: true,
              label: ORG_MANAGER_LABELS.directContainerLinks,
            },
          ]
        : null,
    [grants, selectedGroupId],
  );

  if (!grants && grantsPending) {
    return <MiniAppStatePanel busy title={ORG_MANAGER_LABELS.loadingGrants} />;
  }

  if (!grants || !sections) {
    return (
      <MiniAppStatus className="org-manager-hint">
        {ORG_MANAGER_LABELS.grantsUnavailable}
      </MiniAppStatus>
    );
  }

  return (
    <GrantSections
      canRevokeGrants={canRevokeGrants}
      key={selectedGroupId}
      memberGroupId={memberGroupId}
      mutating={mutating}
      openGrantRoute={openGrantRoute}
      referenceGrants={grants.grants}
      revokeGrant={revokeGrant}
      sections={sections}
    />
  );
}

function GroupDetailHeader({
  openGroupContextMenu,
  selectedGroup,
}: {
  openGroupContextMenu: (
    event: MouseEvent<HTMLElement>,
    groupId: string | null,
  ) => void;
  selectedGroup: OrganizationGroupSummary;
}) {
  return (
    <MiniAppHeader
      className="org-manager-detail-header"
      onContextMenu={(event) =>
        openGroupContextMenu(event, selectedGroup.groupId)
      }
    >
      <MiniAppHeaderCopy>
        <strong>{groupDisplayName(selectedGroup)}</strong>
        <span title={selectedGroup.groupId}>
          {compactFingerprint(selectedGroup.groupId)}
        </span>
      </MiniAppHeaderCopy>
      <span>
        {selectedGroup.currentState
          ? getOrgManagerEpochLabel(selectedGroup.currentState.keyEpoch)
          : ORG_MANAGER_LABELS.noPolicy}
      </span>
    </MiniAppHeader>
  );
}

/** A personal organization's owner, whom its built-in groups never lose. */
function getProtectedUserId(
  group: OrganizationGroupSummary,
  directory: OrganizationDirectory | null,
): string | null {
  const owner = group.isBuiltin
    ? directory?.users.find((user) => user.isPersonalOrganizationOwner)
    : undefined;
  return owner?.userId ?? null;
}

export function GroupDetailSection({
  addUser,
  addUserId,
  addableUsers,
  canMutateSelectedGroup,
  canRevokeGrants,
  directory,
  grants,
  grantsPending,
  groupPolicyHistory,
  loadMoreGroupHistory,
  memberGroupId,
  members,
  memberUserIds,
  mutating,
  pending,
  openGrantRoute,
  openGroupContextMenu,
  openPolicyVersion,
  openRosterUser,
  policyStateHash,
  profileDisplayNamesByUserId = EMPTY_PROFILE_DISPLAY_NAMES,
  removeMember,
  revokeGrant,
  selectedGroup,
  selectTab,
  setAddUserId,
  tab,
  userId,
}: {
  addUser: () => void | Promise<void>;
  addUserId: string;
  addableUsers: ReadonlyArray<OrganizationDirectoryUser>;
  canMutateSelectedGroup: boolean;
  canRevokeGrants: boolean;
  directory: OrganizationDirectory | null;
  grants: NamedGrants | null;
  grantsPending: boolean;
  groupPolicyHistory: OrganizationGroupPolicyHistory | null;
  loadMoreGroupHistory?: (() => Promise<void>) | undefined;
  memberGroupId: string | null;
  members: OrganizationGroupMembers | null;
  memberUserIds: ReadonlySet<string>;
  mutating: boolean;
  pending: boolean;
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void;
  openGroupContextMenu: (
    event: MouseEvent<HTMLElement>,
    groupId: string | null,
  ) => void;
  openPolicyVersion: OpenPolicyVersion;
  openRosterUser: (userId: string) => void;
  policyStateHash: string | null;
  profileDisplayNamesByUserId?: ReadonlyMap<string, string> | undefined;
  removeMember: (userId: string) => void | Promise<void>;
  revokeGrant: (grant: NamedGrant) => void;
  selectedGroup: OrganizationGroupSummary;
  selectTab: SelectOrgManagerTab;
  setAddUserId: (userId: string) => void;
  tab: OrgManagerGroupTab;
  userId: string | null;
}) {
  const idPrefix = useId();
  const memberAction = useGroupMemberAction(selectedGroup.groupId);

  return (
    <section className="org-manager-panel">
      <GroupDetailHeader
        openGroupContextMenu={openGroupContextMenu}
        selectedGroup={selectedGroup}
      />
      <MiniAppTabList
        activeTab={tab}
        idPrefix={idPrefix}
        label={ORG_MANAGER_LABELS.groupDetailTabsLabel}
        onSelect={selectTab}
        tabs={GROUP_DETAIL_TABS}
      />
      <MiniAppTabPanel
        activeTab={tab}
        className="org-manager-detail-tab-panel"
        idPrefix={idPrefix}
      >
        {tab === "members" ? (
          <>
            {canMutateSelectedGroup ? (
              <GroupAddMemberToolbar
                addableUsers={addableUsers}
                adding={memberAction.adding}
                addUserId={addUserId}
                memberUserIds={memberUserIds}
                members={members}
                mutating={mutating}
                onAdd={() => void memberAction.add(addUser)}
                profileDisplayNamesByUserId={profileDisplayNamesByUserId}
                setAddUserId={setAddUserId}
              />
            ) : null}
            <MiniAppSection className="org-manager-fill-section">
              <MiniAppSectionHeading>
                {ORG_MANAGER_LABELS.members}
              </MiniAppSectionHeading>
              {!members && pending ? (
                <MiniAppStatePanel
                  busy
                  title={ORG_MANAGER_LABELS.loadingGroupMembers}
                />
              ) : (
                <GroupMembers
                  canMutateGroup={canMutateSelectedGroup}
                  // Per group, so an open member menu never carries over to
                  // another group that holds the same user.
                  key={selectedGroup.groupId}
                  members={members?.members ?? []}
                  mutating={mutating}
                  openRosterUser={openRosterUser}
                  profileDisplayNamesByUserId={profileDisplayNamesByUserId}
                  protectedUserId={getProtectedUserId(selectedGroup, directory)}
                  protectSelf={selectedGroup.isBuiltin}
                  removeMember={(removedUserId) =>
                    void memberAction.remove(removedUserId, () =>
                      removeMember(removedUserId),
                    )
                  }
                  removingUserId={memberAction.removingUserId}
                  userId={userId}
                />
              )}
            </MiniAppSection>
          </>
        ) : null}
        {tab === "policy-history" ? (
          <PolicyHistorySection
            directory={directory}
            history={groupPolicyHistory}
            loadMore={loadMoreGroupHistory}
            openStateHash={policyStateHash}
            openVersion={openPolicyVersion}
            pending={pending}
            profileDisplayNamesByUserId={profileDisplayNamesByUserId}
          />
        ) : null}
        {tab === "grants" ? (
          <GroupGrantsTab
            canRevokeGrants={canRevokeGrants}
            grants={grants}
            grantsPending={grantsPending}
            memberGroupId={memberGroupId}
            mutating={mutating}
            openGrantRoute={openGrantRoute}
            revokeGrant={revokeGrant}
            selectedGroupId={selectedGroup.groupId}
          />
        ) : null}
      </MiniAppTabPanel>
    </section>
  );
}
