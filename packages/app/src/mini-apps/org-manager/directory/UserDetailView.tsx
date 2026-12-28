import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import { useWindowTitleBarAction } from "@tearleads/windowing";
import { useEffect, useId, useMemo, useState } from "react";
import {
  CheckIcon,
  PencilSimpleIcon,
} from "../../../components/icons/themedIcons";
import {
  MiniAppActions,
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
import {
  MiniAppRowButton,
  MiniAppRowStack,
  MiniAppRowText,
} from "../../../components/mini-app/rows/MiniAppRow";
import {
  MINI_APP_VIRTUAL_ROOMY_ROW_HEIGHT,
  MiniAppVirtualList,
  MiniAppVirtualListFrame,
  MiniAppVirtualListRow,
  useMiniAppVirtualRows,
} from "../../../components/mini-app/virtual/MiniAppVirtual";
import { formatMiniAppDate } from "../../../utils/formatMiniAppDate";
import { compactFingerprint, getRosterUserLabel } from "../display";
import { GrantSections } from "../grants/GrantSections";
import type { NamedGrant, NamedUserDetail } from "../grants/namedGrants";
import type { SelectOrgManagerTab } from "../hooks/useOrgManagerRoute";
import { groupDisplayName, ORG_MANAGER_LABELS } from "../labels";
import type { OrgManagerGrantRouteRef, OrgManagerUserTab } from "../routes";
import { UserRosterMetadata } from "./RosterMetadata";
import { RosterProfileEditor } from "./RosterProfileEditor";
import type { RosterTwoFactorRequirement } from "./RosterTwoFactorRow";

const USER_DETAIL_DONE_ICON = <CheckIcon aria-hidden size={18} />;
const USER_DETAIL_EDIT_ICON = <PencilSimpleIcon aria-hidden size={18} />;

const USER_DETAIL_TABS: ReadonlyArray<MiniAppTabDescriptor<OrgManagerUserTab>> =
  [
    { id: "profile", label: ORG_MANAGER_LABELS.profile },
    { id: "groups", label: ORG_MANAGER_LABELS.groups },
    { id: "grants", label: ORG_MANAGER_LABELS.grants },
  ];

function UserDetailTabContent({
  activeTab,
  canEditRosterProfile,
  canRevokeGrants,
  detail,
  isRosterProfileEditing,
  memberGroupId,
  mutating,
  onRosterProfileDisplayNameChange,
  openGrantRoute,
  openGroupRoute,
  organizationId,
  revokeGrant,
  twoFactorRequirement,
}: {
  activeTab: OrgManagerUserTab;
  canEditRosterProfile: boolean;
  canRevokeGrants: boolean;
  detail: NamedUserDetail;
  isRosterProfileEditing: boolean;
  memberGroupId: string | null;
  mutating: boolean;
  onRosterProfileDisplayNameChange: (displayName: string | null) => void;
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void;
  openGroupRoute: (groupId: string) => void;
  organizationId: string;
  revokeGrant: (grant: NamedGrant) => void;
  twoFactorRequirement: RosterTwoFactorRequirement | null;
}) {
  return (
    <>
      <div className="org-manager-profile-tab" hidden={activeTab !== "profile"}>
        <MiniAppSection className="org-manager-roster-detail">
          <RosterProfileEditor
            canEdit={canEditRosterProfile}
            isEditing={isRosterProfileEditing}
            onDisplayNameChange={onRosterProfileDisplayNameChange}
            organizationId={organizationId}
            user={detail.user}
          />
          <UserRosterMetadata
            twoFactorRequirement={twoFactorRequirement}
            user={detail.user}
          />
        </MiniAppSection>
      </div>
      {activeTab === "groups" ? (
        <MiniAppSection className="org-manager-fill-section">
          <MiniAppSectionHeading>
            {ORG_MANAGER_LABELS.groups}
          </MiniAppSectionHeading>
          <UserGroups groups={detail.groups} openGroupRoute={openGroupRoute} />
        </MiniAppSection>
      ) : null}
      {activeTab === "grants" ? (
        <GrantSections
          canRevokeGrants={canRevokeGrants}
          memberGroupId={memberGroupId}
          mutating={mutating}
          openGrantRoute={openGrantRoute}
          revokeGrant={revokeGrant}
          sections={[
            {
              emptyLabel: ORG_MANAGER_LABELS.noUserContainerLinks,
              grants: detail.grants.directGrants,
              hidePrincipalColumn: true,
              label: ORG_MANAGER_LABELS.userContainerLinks,
            },
            {
              emptyLabel: ORG_MANAGER_LABELS.noGroupContainerLinks,
              grants: detail.grants.groupGrants,
              label: ORG_MANAGER_LABELS.groupContainerLinks,
            },
          ]}
        />
      ) : null}
    </>
  );
}

function UserGroups({
  groups,
  openGroupRoute,
}: {
  groups: ReadonlyArray<OrganizationGroupSummary>;
  openGroupRoute: (groupId: string) => void;
}) {
  const virtualGroups = useMiniAppVirtualRows({
    rowHeight: MINI_APP_VIRTUAL_ROOMY_ROW_HEIGHT,
    rows: groups,
  });

  if (groups.length === 0) {
    return (
      <MiniAppStatus className="org-manager-hint">
        {ORG_MANAGER_LABELS.noGroups}
      </MiniAppStatus>
    );
  }

  return (
    <MiniAppVirtualListFrame
      className="org-manager-virtual-list"
      ref={virtualGroups.frameRef}
      rowHeight={MINI_APP_VIRTUAL_ROOMY_ROW_HEIGHT}
    >
      <MiniAppVirtualList
        bottomPadding={virtualGroups.bottomPadding}
        topPadding={virtualGroups.topPadding}
      >
        {virtualGroups.rows.map((group) => (
          <MiniAppVirtualListRow key={group.groupId}>
            <MiniAppRowButton
              className="org-manager-group-button"
              density="roomy"
              onClick={() => openGroupRoute(group.groupId)}
            >
              <MiniAppRowStack>
                <strong>{groupDisplayName(group)}</strong>
                <MiniAppRowText muted title={group.groupId}>
                  {compactFingerprint(group.groupId)}
                </MiniAppRowText>
              </MiniAppRowStack>
            </MiniAppRowButton>
          </MiniAppVirtualListRow>
        ))}
      </MiniAppVirtualList>
    </MiniAppVirtualListFrame>
  );
}

function UserDetailStatuses({
  syncSeatAssigned,
  user,
}: {
  syncSeatAssigned: boolean | null;
  user: NamedUserDetail["user"];
}) {
  return (
    <>
      <span className="org-manager-detail-status" title={user.joinedAt}>
        {user.status === "disabled"
          ? ORG_MANAGER_LABELS.disabled
          : formatMiniAppDate(user.joinedAt)}
      </span>
      {user.status === "active" && user.leaveRequest && (
        <span
          className="org-manager-detail-status"
          title={user.leaveRequest.requestedAt}
        >
          {ORG_MANAGER_LABELS.leaveRequested}
        </span>
      )}
      {user.status === "active" && syncSeatAssigned === false && (
        <span className="org-manager-detail-status">
          {ORG_MANAGER_LABELS.syncSeatUnavailable}
        </span>
      )}
    </>
  );
}

export function UserDetailView({
  canEditRosterProfile,
  canRevokeGrants,
  detail,
  memberGroupId,
  pending,
  onRosterProfileDisplayNameChange,
  onRosterProfileEditStarted,
  organizationId,
  rosterProfileEditRequestKey,
  openGrantRoute,
  openGroupRoute,
  profileDisplayNamesByUserId,
  revokeGrant,
  selectTab,
  syncSeatAssigned,
  mutating,
  tab,
  twoFactorRequirement,
}: {
  canEditRosterProfile: boolean;
  canRevokeGrants: boolean;
  detail: NamedUserDetail | null;
  memberGroupId: string | null;
  pending: boolean;
  onRosterProfileDisplayNameChange: (displayName: string | null) => void;
  onRosterProfileEditStarted: () => void;
  organizationId: string;
  rosterProfileEditRequestKey: number | null;
  mutating: boolean;
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void;
  openGroupRoute: (groupId: string) => void;
  profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  revokeGrant: (grant: NamedGrant) => void;
  selectTab: SelectOrgManagerTab;
  syncSeatAssigned: boolean | null;
  tab: OrgManagerUserTab;
  twoFactorRequirement: RosterTwoFactorRequirement | null;
}) {
  const idPrefix = useId();
  const [isRosterProfileEditing, setIsRosterProfileEditing] = useState(false);

  useEffect(() => {
    if (
      typeof rosterProfileEditRequestKey !== "number" ||
      !canEditRosterProfile
    ) {
      return;
    }

    setIsRosterProfileEditing(true);
    // Done with, so that coming back to this user does not start another edit.
    onRosterProfileEditStarted();
  }, [
    canEditRosterProfile,
    onRosterProfileEditStarted,
    rosterProfileEditRequestKey,
  ]);

  useEffect(() => {
    if (!canEditRosterProfile) {
      setIsRosterProfileEditing(false);
    }
  }, [canEditRosterProfile]);

  const hasDetail = detail !== null;
  const editAction = useMemo(() => {
    if (!hasDetail || !canEditRosterProfile || tab !== "profile") {
      return null;
    }

    return {
      icon: isRosterProfileEditing
        ? USER_DETAIL_DONE_ICON
        : USER_DETAIL_EDIT_ICON,
      id: "org-manager-roster-toggle-edit",
      label: isRosterProfileEditing
        ? ORG_MANAGER_LABELS.done
        : ORG_MANAGER_LABELS.edit,
      onClick: () => {
        setIsRosterProfileEditing((currentIsEditing) => !currentIsEditing);
      },
      priority: 110,
    };
  }, [canEditRosterProfile, hasDetail, isRosterProfileEditing, tab]);

  useWindowTitleBarAction(editAction);

  if (!detail) {
    if (pending) {
      return (
        <MiniAppStatePanel busy title={ORG_MANAGER_LABELS.loadingUserDetail} />
      );
    }
    return (
      <>
        <MiniAppHeader className="org-manager-detail-header">
          <MiniAppHeaderCopy>
            <strong>{ORG_MANAGER_LABELS.userDetailUnavailable}</strong>
          </MiniAppHeaderCopy>
        </MiniAppHeader>
        <MiniAppStatus className="org-manager-hint">
          {ORG_MANAGER_LABELS.userDetailUnavailable}
        </MiniAppStatus>
      </>
    );
  }

  return (
    <>
      <MiniAppHeader className="org-manager-detail-header">
        <MiniAppHeaderCopy>
          <strong title={detail.user.userId}>
            {getRosterUserLabel(detail.user, profileDisplayNamesByUserId)}
          </strong>
          <span title={detail.user.signingKeyFingerprint}>
            {compactFingerprint(detail.user.signingKeyFingerprint)}
          </span>
        </MiniAppHeaderCopy>
        <MiniAppActions className="org-manager-detail-actions">
          <UserDetailStatuses
            syncSeatAssigned={syncSeatAssigned}
            user={detail.user}
          />
        </MiniAppActions>
      </MiniAppHeader>
      <MiniAppTabList
        activeTab={tab}
        idPrefix={idPrefix}
        label={ORG_MANAGER_LABELS.rosterDetailTabsLabel}
        onSelect={selectTab}
        tabs={USER_DETAIL_TABS}
      />
      <MiniAppTabPanel
        activeTab={tab}
        className="org-manager-detail-tab-panel"
        idPrefix={idPrefix}
      >
        <UserDetailTabContent
          activeTab={tab}
          canEditRosterProfile={canEditRosterProfile}
          canRevokeGrants={canRevokeGrants}
          detail={detail}
          isRosterProfileEditing={isRosterProfileEditing}
          memberGroupId={memberGroupId}
          mutating={mutating}
          onRosterProfileDisplayNameChange={onRosterProfileDisplayNameChange}
          openGrantRoute={openGrantRoute}
          openGroupRoute={openGroupRoute}
          organizationId={organizationId}
          revokeGrant={revokeGrant}
          twoFactorRequirement={twoFactorRequirement}
        />
      </MiniAppTabPanel>
    </>
  );
}
