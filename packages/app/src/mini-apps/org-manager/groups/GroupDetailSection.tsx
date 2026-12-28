import type {
  OrganizationDirectory,
  OrganizationDirectoryUser,
  OrganizationGroupMembers,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
} from "@tearleads/client-sdk";
import { type MouseEvent, useId, useMemo, useState } from "react";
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
import type { OpenPolicyHistoryRoute } from "../hooks/useOrgManagerRoute";
import {
  getOrgManagerEpochLabel,
  groupDisplayName,
  ORG_MANAGER_LABELS,
} from "../labels";
import { PolicyHistorySection } from "../policy-history/PolicyHistory";
import { selectPolicyHistoryTab } from "../policy-history/selectPolicyHistoryTab";
import type {
  OrgManagerGrantRouteRef,
  OrgManagerPolicyHistoryRoute,
} from "../routes";
import { GroupAddMemberToolbar } from "./GroupAddMemberToolbar";
import { GroupMembers } from "./GroupMembers";
import { useGroupMemberAction } from "./useGroupMemberAction";

type GroupDetailTabId = "members" | "policy-history" | "grants";

const GROUP_DETAIL_TABS: ReadonlyArray<MiniAppTabDescriptor<GroupDetailTabId>> =
  [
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

/** The policy history is on the route; the tabs beside it are not. */
function useGroupDetailTab(
  policyHistoryRoute: OrgManagerPolicyHistoryRoute | null,
  openPolicyHistoryRoute: OpenPolicyHistoryRoute,
) {
  const [unroutedTab, setUnroutedTab] =
    useState<Exclude<GroupDetailTabId, "policy-history">>("members");
  const activeTab: GroupDetailTabId = policyHistoryRoute
    ? "policy-history"
    : unroutedTab;
  const selectTab = (tab: GroupDetailTabId) => {
    if (tab !== "policy-history") {
      setUnroutedTab(tab);
    }
    selectPolicyHistoryTab({
      openPolicyHistoryRoute,
      policyHistoryRoute,
      selected: tab === "policy-history",
    });
  };
  return { activeTab, selectTab };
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
  openPolicyHistoryRoute,
  openRosterUser,
  policyHistoryRoute,
  profileDisplayNamesByUserId = EMPTY_PROFILE_DISPLAY_NAMES,
  removeMember,
  revokeGrant,
  selectedGroup,
  setAddUserId,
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
  openPolicyHistoryRoute: OpenPolicyHistoryRoute;
  openRosterUser: (userId: string) => void;
  policyHistoryRoute: OrgManagerPolicyHistoryRoute | null;
  profileDisplayNamesByUserId?: ReadonlyMap<string, string> | undefined;
  removeMember: (userId: string) => void | Promise<void>;
  revokeGrant: (grant: NamedGrant) => void;
  selectedGroup: OrganizationGroupSummary;
  setAddUserId: (userId: string) => void;
  userId: string | null;
}) {
  const idPrefix = useId();
  const { activeTab, selectTab } = useGroupDetailTab(
    policyHistoryRoute,
    openPolicyHistoryRoute,
  );
  const memberAction = useGroupMemberAction(selectedGroup.groupId);

  return (
    <section className="org-manager-panel">
      <GroupDetailHeader
        openGroupContextMenu={openGroupContextMenu}
        selectedGroup={selectedGroup}
      />
      <MiniAppTabList
        activeTab={activeTab}
        idPrefix={idPrefix}
        label={ORG_MANAGER_LABELS.groupDetailTabsLabel}
        onSelect={selectTab}
        tabs={GROUP_DETAIL_TABS}
      />
      <MiniAppTabPanel
        activeTab={activeTab}
        className="org-manager-detail-tab-panel"
        idPrefix={idPrefix}
      >
        {activeTab === "members" ? (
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
            </MiniAppSection>
          </>
        ) : null}
        {policyHistoryRoute ? (
          <PolicyHistorySection
            directory={directory}
            history={groupPolicyHistory}
            loadMore={loadMoreGroupHistory}
            openRoute={openPolicyHistoryRoute}
            pending={pending}
            profileDisplayNamesByUserId={profileDisplayNamesByUserId}
            route={policyHistoryRoute}
          />
        ) : null}
        {activeTab === "grants" ? (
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
