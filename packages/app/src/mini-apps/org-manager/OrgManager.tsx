import {
  useMiniAppRouteSegments,
  useWindowFileMenuItem,
  useWindowRefreshMenuItem,
} from "@tearleads/windowing";
import { type MouseEvent, useCallback } from "react";
import { AccountBootstrapPanel } from "../../components/identity/AccountBootstrapPanel";
import {
  MiniAppRoot,
  MiniAppStatePanel,
} from "../../components/mini-app/MiniAppLayout";
import { BillingPanel } from "./billing/BillingPanel";
import { OrgManagerContextMenuLayer } from "./context-menu/OrgManagerContextMenu";
import { resolveOrgManagerDetailBackVisibility } from "./detailBackActions";
import { DirectoryView } from "./directory/DirectoryView";
import { GrantsView } from "./grants/GrantsView";
import { RevokeGrantConfirmationDialog } from "./grants/RevokeGrantConfirmationDialog";
import { useRevokeGrantConfirmation } from "./grants/useRevokeGrantConfirmation";
import { GroupsView } from "./groups/GroupsView";
import { useOrgManagerBillingRosterState } from "./hooks/useOrgManagerBillingRosterState";
import { ORG_MANAGER_LABELS } from "./labels";
import {
  type NamedOrgManagerModel,
  useNamedOrgManagerModel,
} from "./model/useNamedOrgManagerModel";
import { OrgManagerMenu } from "./OrgManagerMenu";
import { useOrgManagerRoutedChromeActions } from "./OrgManagerRoutedChrome";
import { CreateOrganizationDialog } from "./organization/CreateOrganizationDialog";
import { OrganizationView } from "./organization/OrganizationView";
import { OrgManagerFeedback } from "./organization/OrgManagerFeedback";
import { OrgManagerUsageView } from "./organization/OrgManagerUsageView";
import { OrgSwitcher } from "./organization/OrgSwitcher";
import "./OrgManager.css";
import type { NamedGrant } from "./grants/namedGrants";

function OrgManagerDirectoryContent({
  model,
  organizationId,
  revokeGrant,
  syncSeatUserIds,
}: {
  model: NamedOrgManagerModel;
  organizationId: string;
  revokeGrant: (grant: NamedGrant) => void;
  syncSeatUserIds: ReadonlySet<string> | null;
}) {
  return (
    <DirectoryView
      canImportRosterUser={model.canImportRosterUser}
      canUpdateSelectedRosterEntry={model.canUpdateSelectedRosterEntry}
      canRevokeGrants={model.canRevokeGrants}
      closeImportUserDialog={model.closeImportUserDialog}
      detail={model.userDetail}
      directory={model.directory}
      error={model.error}
      importRosterUser={model.importRosterUser}
      importUserIdDraft={model.importUserIdDraft}
      isImportUserDialogOpen={model.isImportUserDialogOpen}
      loadingUserDetail={model.loadingUserDetail}
      memberGroupId={model.memberGroupId}
      organizationId={organizationId}
      pending={model.dataPending}
      mutating={model.mutating}
      openDirectoryContextMenu={(event) =>
        model.contextMenuState.handleSidebarContextMenu(event, "directory")
      }
      openRosterUserContextMenu={
        model.contextMenuState.handleRosterUserContextMenu
      }
      openGrantRoute={model.openGrantRoute}
      openGroupRoute={model.openGroupRoute}
      profileDisplayNamesByUserId={model.profileDisplayNamesByUserId}
      revokeGrant={revokeGrant}
      rosterProfileEditRequest={model.rosterProfileEditRequest}
      selectedUserId={model.selectedUserId}
      selectUser={model.selectUser}
      setSelectedProfileDisplayName={model.setSelectedProfileDisplayName}
      setImportUserIdDraft={model.setImportUserIdDraft}
      syncSeatUserIds={syncSeatUserIds}
      twoFactorRequirement={
        model.directory?.currentUser.isOrgAdmin
          ? { mutating: model.mutating, set: model.setRosterTwoFactorRequired }
          : null
      }
    />
  );
}

function OrgManagerContent({
  model,
  organizationId,
  revokeGrant,
}: {
  model: NamedOrgManagerModel;
  organizationId: string;
  revokeGrant: (grant: NamedGrant) => void;
}) {
  const { billing, billingMatchesOrganization, syncSeatUserIds } =
    useOrgManagerBillingRosterState(model, organizationId);

  if (model.view === "directory") {
    return (
      <OrgManagerDirectoryContent
        model={model}
        organizationId={organizationId}
        revokeGrant={revokeGrant}
        syncSeatUserIds={syncSeatUserIds}
      />
    );
  }

  if (model.view === "grants") {
    return (
      <GrantsView
        canRevokeGrants={model.canRevokeGrants}
        grants={model.grants}
        memberGroupId={model.memberGroupId}
        pending={model.grantsPending}
        mutating={model.mutating}
        openGrantRoute={model.openGrantRoute}
        openGroupRoute={model.openGroupRoute}
        revokeGrant={revokeGrant}
        selectedGrant={model.selectedGrant}
        selectedGrantRef={model.selectedGrantRef}
      />
    );
  }

  if (model.view === "organization") {
    return (
      <OrganizationView
        directory={model.directory}
        groups={model.groups}
        memberGroupId={model.memberGroupId}
        organizationId={organizationId}
        pending={model.dataPending}
        policyHistoryHydration={model.organizationPolicyHistoryHydration}
        policyHistoryPending={model.organizationPolicyHistoryPending}
        policyHistory={model.organizationPolicyHistory}
        loadMoreHistory={model.loadMoreOrganizationHistory}
        profileDisplayNamesByUserId={model.profileDisplayNamesByUserId}
      />
    );
  }

  if (model.view === "usage") {
    return (
      <OrgManagerUsageView
        canSync={
          billingMatchesOrganization ? (billing.view?.canSync ?? null) : null
        }
        dataUsage={model.dataUsage}
        isOrgAdmin={model.isOrgAdmin}
        organizationId={organizationId}
        pending={model.dataUsagePending}
      />
    );
  }
  if (model.view === "billing") {
    return (
      <BillingPanel
        isPersonalOrganization={
          model.defaultOrganizationId === null
            ? null
            : model.defaultOrganizationId === organizationId
        }
        isOrgAdmin={model.isOrgAdmin}
        organizationId={organizationId}
        userId={model.userId}
      />
    );
  }

  return <OrgManagerGroupsContent model={model} revokeGrant={revokeGrant} />;
}

function OrgManagerGroupsContent({
  model,
  revokeGrant,
}: {
  model: NamedOrgManagerModel;
  revokeGrant: (grant: NamedGrant) => void;
}) {
  return (
    <GroupsView
      addUser={model.addUser}
      addUserId={model.addUserId}
      addableUsers={model.addableUsers}
      canCreateGroup={model.canCreateGroup}
      canDeleteGroup={model.canDeleteGroup}
      canMutateSelectedGroup={model.canMutateSelectedGroup}
      canRevokeGrants={model.canRevokeGrants}
      closeCreateGroupDialog={model.closeCreateGroupDialog}
      createGroup={model.createGroup}
      deleteGroup={model.deleteGroup}
      directory={model.directory}
      grants={model.grants}
      grantsPending={model.grantsPending}
      groupNameDraft={model.groupNameDraft}
      groupPolicyHistory={model.groupPolicyHistory}
      loadMoreGroupHistory={model.loadMoreGroupHistory}
      groups={model.groups}
      error={model.error}
      isCreateGroupDialogOpen={model.isCreateGroupDialogOpen}
      memberGroupId={model.memberGroupId}
      members={model.members}
      memberUserIds={model.memberUserIds}
      mutating={model.mutating}
      pending={model.groupDetailsPending}
      openCreateGroupDialog={model.openCreateGroupDialog}
      openGrantRoute={model.openGrantRoute}
      openRosterUser={model.openRosterUser}
      profileDisplayNamesByUserId={model.profileDisplayNamesByUserId}
      removeMember={model.removeMember}
      revokeGrant={revokeGrant}
      selectedGroup={model.selectedGroup}
      selectedGroupId={model.selectedGroupId}
      selectGroup={model.selectGroup}
      setAddUserId={model.setAddUserId}
      setGroupNameDraft={model.setGroupNameDraft}
      userId={model.userId}
    />
  );
}

function useOrgManagerWindowMenus(model: NamedOrgManagerModel) {
  useWindowFileMenuItem(
    model.canLoadAuthenticatedOrgData
      ? {
          disabled: !model.canCreateGroup || model.loading || model.mutating,
          id: "org-manager-new-group",
          label: ORG_MANAGER_LABELS.newGroupAction,
          onClick: model.openCreateGroupDialog,
          priority: 100,
        }
      : null,
  );
  useWindowFileMenuItem(
    model.canLoadAuthenticatedOrgData
      ? {
          disabled:
            !model.canImportRosterUser || model.loading || model.mutating,
          id: "org-manager-import-user",
          label: ORG_MANAGER_LABELS.importUserAction,
          onClick: model.openImportUserDialog,
          priority: 90,
        }
      : null,
  );
  useWindowRefreshMenuItem(
    model.canLoadAuthenticatedOrgData
      ? {
          disabled: model.loading || model.mutating,
          onRefresh: model.refreshOrgManager,
          refreshing: model.loading,
        }
      : null,
  );
}

function useOrgManagerDetailBackActions(model: NamedOrgManagerModel) {
  const {
    selectGrantRef,
    selectGroup,
    selectUser,
    selectedGrantRef,
    selectedGroup,
    selectedUserId,
    view,
  } = model;
  const { canGoBack } = useMiniAppRouteSegments("org-manager");

  const {
    showGrantDetailBackAction,
    showGroupDetailBackAction,
    showRosterDetailBackAction,
  } = resolveOrgManagerDetailBackVisibility({
    hasSelectedGrant: selectedGrantRef !== null,
    hasSelectedGroup: selectedGroup !== null,
    hasSelectedUser: selectedUserId !== null,
    historyCanGoBack: canGoBack,
    view,
  });

  const backFromRosterDetail = useCallback(() => {
    selectUser(null);
  }, [selectUser]);
  const backFromGroupDetail = useCallback(() => {
    selectGroup(null, { replace: true });
  }, [selectGroup]);
  const backFromGrantDetail = useCallback(() => {
    selectGrantRef(null, { replace: true });
  }, [selectGrantRef]);

  return {
    backFromGrantDetail,
    backFromGroupDetail,
    backFromRosterDetail,
    showGrantDetailBackAction,
    showGroupDetailBackAction,
    showRosterDetailBackAction,
  };
}

function useOrgManagerChrome(model: NamedOrgManagerModel) {
  const {
    backFromGrantDetail,
    backFromGroupDetail,
    backFromRosterDetail,
    showGrantDetailBackAction,
    showGroupDetailBackAction,
    showRosterDetailBackAction,
  } = useOrgManagerDetailBackActions(model);

  useOrgManagerRoutedChromeActions({
    canCreateGroup: model.canCreateGroup,
    canImportRosterUser: model.canImportRosterUser,
    canLoadAuthenticatedOrgData: model.canLoadAuthenticatedOrgData,
    loading: model.loading,
    mutating: model.mutating,
    onBackFromGrantDetail: backFromGrantDetail,
    onBackFromGroupDetail: backFromGroupDetail,
    onBackFromRosterDetail: backFromRosterDetail,
    openCreateGroupDialog: model.openCreateGroupDialog,
    openImportUserDialog: model.openImportUserDialog,
    showGrantDetailBackAction,
    showGroupDetailBackAction,
    showRosterDetailBackAction,
    view: model.view,
  });
}

function OrgManagerAuthenticationRequired() {
  return (
    <MiniAppRoot>
      <AccountBootstrapPanel
        signedOutDescription={ORG_MANAGER_LABELS.signInDescription}
        signedOutTitle={ORG_MANAGER_LABELS.signInTitle}
      />
    </MiniAppRoot>
  );
}

function OrgManagerLoadingOrganizations() {
  return (
    <MiniAppStatePanel
      busy
      description={ORG_MANAGER_LABELS.loadingOrganizationsDescription}
      title={ORG_MANAGER_LABELS.loadingOrganizationsTitle}
    />
  );
}

export function OrgManager() {
  const model = useNamedOrgManagerModel();
  const revokeGrantDialog = useRevokeGrantConfirmation(model);
  const organizationId = model.organizationId;
  const contextMenuTarget =
    model.view === "groups" && !model.selectedGroup ? "groups" : null;
  const handleMainContextMenu = contextMenuTarget
    ? (event: MouseEvent<HTMLElement>) => {
        if (event.defaultPrevented) {
          return;
        }

        model.contextMenuState.handleSidebarContextMenu(
          event,
          contextMenuTarget,
        );
      }
    : undefined;

  useOrgManagerWindowMenus(model);
  useOrgManagerChrome(model);

  if (!model.isAuthenticated) {
    return <OrgManagerAuthenticationRequired />;
  }

  return (
    <MiniAppRoot>
      <OrgSwitcher switcher={model.orgSwitcher} />
      <section
        aria-label="Org Manager content"
        className="org-manager-main mini-app-edge-scrollport"
        onContextMenu={handleMainContextMenu}
      >
        <OrgManagerFeedback model={model} />
        {organizationId && model.showCompactMenu ? (
          <OrgManagerMenu setView={model.openSection} />
        ) : organizationId ? (
          <OrgManagerContent
            model={model}
            organizationId={organizationId}
            revokeGrant={revokeGrantDialog.requestRevokeGrant}
          />
        ) : model.orgSwitcher.organizationsLoading ? (
          <OrgManagerLoadingOrganizations />
        ) : null}
      </section>
      <OrgManagerContextMenuLayer
        canCreateGroup={model.canCreateGroup}
        canDisableContextMenuRosterUser={model.canDisableContextMenuRosterUser}
        canEditContextMenuRosterUser={model.canEditContextMenuRosterUser}
        contextMenuRosterUserAskedToLeave={
          model.contextMenuRosterUserAskedToLeave
        }
        canImportRosterUser={model.canImportRosterUser}
        closeContextMenu={model.contextMenuState.closeContextMenu}
        contextMenu={model.contextMenuState.contextMenu}
        disableRosterUser={model.disableRosterUser}
        importRosterUserIntoContacts={model.importRosterUserIntoContacts}
        loading={model.loading}
        mutating={model.mutating}
        openCreateGroupDialog={model.openCreateGroupDialog}
        openImportUserDialog={model.openImportUserDialog}
        openRosterUser={model.openRosterUser}
        openRosterUserForEditing={model.openRosterUserForEditing}
      />
      <CreateOrganizationDialog
        closeCreateOrganizationDialog={
          model.orgSwitcher.closeCreateOrganizationDialog
        }
        createOrganization={(organizationName) => {
          void model.orgSwitcher.createOrganization(organizationName);
        }}
        creating={model.orgSwitcher.creating}
        error={model.orgSwitcher.createOrganizationError}
        isOpen={model.orgSwitcher.isCreateOrganizationDialogOpen}
      />
      <RevokeGrantConfirmationDialog
        busy={model.mutating}
        grant={revokeGrantDialog.grantPendingRevoke}
        onCancel={revokeGrantDialog.closeRevokeGrantDialog}
        onConfirm={revokeGrantDialog.confirmRevokeGrant}
      />
    </MiniAppRoot>
  );
}
