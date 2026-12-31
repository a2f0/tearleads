import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import type { useOrgManagerContextMenu } from "../context-menu/OrgManagerContextMenu";
import type { useOrgManagerMutations } from "../hooks/useOrgManagerMutations";
import type { useOrgManagerProfileDisplayNames } from "../hooks/useOrgManagerProfileDisplayNames";
import type { useOrgManagerRosterActions } from "../hooks/useOrgManagerRosterActions";
import type { useOrgSwitcher } from "../organization/useOrgSwitcher";
import { loadOlderGroupPolicyHistory } from "../policy-history/groupPolicyHistoryPages";
import type { useOrgManagerOrganizationHistoryRefresher } from "../refreshers/useOrgManagerOrganizationHistoryRefresher";
import type { useOrgManagerRefreshers } from "../refreshers/useOrgManagerRefreshers";
import type { OrgManagerCoreState } from "./useOrgManagerCoreState";
import type { useOrgManagerDialogs } from "./useOrgManagerDialogs";

interface BuildOrgManagerModelInput {
  readonly canDeleteGroup: (group: OrganizationGroupSummary) => boolean;
  readonly contextMenuState: ReturnType<typeof useOrgManagerContextMenu>;
  readonly core: OrgManagerCoreState;
  readonly dialogs: ReturnType<typeof useOrgManagerDialogs>;
  readonly loadMoreOrganizationHistory: ReturnType<
    typeof useOrgManagerOrganizationHistoryRefresher
  >;
  readonly mutations: ReturnType<typeof useOrgManagerMutations>;
  readonly orgSwitcher: ReturnType<typeof useOrgSwitcher>;
  readonly profileDisplayNames: ReturnType<
    typeof useOrgManagerProfileDisplayNames
  >;
  readonly refreshers: ReturnType<typeof useOrgManagerRefreshers>;
  readonly rosterActions: ReturnType<typeof useOrgManagerRosterActions>;
  readonly rosterCatchingUp: boolean;
}

function buildOrgManagerModelData({
  canDeleteGroup,
  contextMenuState,
  core,
  dialogs,
  orgSwitcher,
  profileDisplayNames,
  refreshers,
  rosterActions,
  rosterCatchingUp,
}: BuildOrgManagerModelInput) {
  const { dataState, derived, pendingState, routeState } = core;
  return {
    addUserId: core.addUserId,
    addableUsers: derived.addableUsers,
    canCreateGroup: derived.canCreateGroup,
    canDeleteGroup,
    canDisableContextMenuRosterUser:
      rosterActions.canDisableContextMenuRosterUser,
    canEditContextMenuRosterUser: rosterActions.canEditContextMenuRosterUser,
    contextMenuRosterUserAskedToLeave:
      rosterActions.contextMenuRosterUserAskedToLeave,
    canImportRosterUser: derived.canImportRosterUser,
    canLoadAuthenticatedOrgData: core.canLoadAuthenticatedOrgData,
    canMutateSelectedGroup: derived.canMutateSelectedGroup,
    canRevokeGrants: derived.canRevokeGrants,
    canUpdateSelectedRosterEntry: rosterActions.canUpdateSelectedRosterEntry,
    contextMenuState,
    dataUsage: derived.activeDataUsage,
    defaultOrganizationId: core.appData.auth.defaultOrganizationId,
    directory: dataState.activeDirectory,
    error: dataState.error,
    grants: derived.activeGrants,
    groupNameDraft: dialogs.groupNameDraft,
    groupPolicyHistory: derived.activeGroupPolicyHistory,
    groups: dataState.activeGroups,
    hasOpenDetail: routeState.hasOpenDetail,
    importUserIdDraft: dialogs.importUserIdDraft,
    isCreateGroupDialogOpen: dialogs.isCreateGroupDialogOpen,
    isImportUserDialogOpen: dialogs.isImportUserDialogOpen,
    isAuthenticated: core.appData.auth.isAuthenticated,
    isOrgAdmin: dataState.activeDirectory?.currentUser.isOrgAdmin ?? false,
    // An empty roster is not an answer while its first catch-up is in flight.
    dataPending: pendingState.dataPending || rosterCatchingUp,
    dataUsagePending: pendingState.dataUsagePending,
    grantsPending: pendingState.grantsPending,
    groupDetailsPending: pendingState.groupDetailsPending,
    organizationPolicyHistoryHydration:
      refreshers.organizationPolicyHistoryHydration,
    organizationPolicyHistoryPending:
      pendingState.organizationPolicyHistoryPending,
    loading: dataState.loading,
    loadingUserDetail: dataState.loadingUserDetail,
    memberGroupId: derived.activeMemberGroupId,
    members: derived.activeMembers,
    memberUserIds: derived.memberUserIds,
    mutating: dataState.mutating,
    orgSwitcher,
    organizationId: core.organizationId,
    organizationPolicyHistory: derived.activeOrganizationPolicyHistory,
    policyStateHash: routeState.policyStateHash,
    profileDisplayNamesByUserId:
      profileDisplayNames.profileDisplayNamesByUserId,
    rosterProfileEditRequest: rosterActions.rosterProfileEditRequest,
    routeTabs: routeState.routeTabs,
    selectedGrant: derived.selectedGrant,
    selectedGrantRef: routeState.selectedGrantRef,
    selectedGroup: derived.selectedGroup,
    selectedGroupId: routeState.selectedGroupId,
    selectedUserId: core.openUserId,
    showCompactMenu: core.showCompactMenu,
    userDetail: derived.activeUserDetail,
    userId: core.appData.auth.userId,
    view: core.view,
  };
}

function buildOrgManagerModelActions({
  core,
  dialogs,
  loadMoreOrganizationHistory,
  mutations,
  profileDisplayNames,
  refreshers,
  rosterActions,
}: BuildOrgManagerModelInput) {
  const { derived, orgManagerActions, routeState } = core;
  return {
    captureOperationScope: orgManagerActions.captureOperationScope,
    isOperationScopeActive: orgManagerActions.isOperationScopeActive,
    addUser: mutations.addUser,
    closeCreateGroupDialog: dialogs.closeCreateGroupDialog,
    closeDetail: routeState.closeDetail,
    closeImportUserDialog: dialogs.closeImportUserDialog,
    createGroup: mutations.createGroup,
    deleteGroup: mutations.deleteGroup,
    disableRosterUser: mutations.disableRosterUser,
    clearRosterProfileEditRequest: rosterActions.clearRosterProfileEditRequest,
    loadMoreOrganizationHistory,
    loadMoreGroupHistory: () =>
      loadOlderGroupPolicyHistory(
        derived.activeGroupPolicyHistory,
        refreshers.refreshSelectedGroupDetails,
      ),
    importRosterUserIntoContacts: rosterActions.importRosterUserIntoContacts,
    importRosterUser: mutations.importRosterUser,
    openGrantRoute: routeState.openGrantRoute,
    openPolicyVersion: routeState.openPolicyVersion,
    openCreateGroupDialog: dialogs.openCreateGroupDialog,
    openImportUserDialog: dialogs.openImportUserDialog,
    openSection: routeState.setView,
    openRosterUserForEditing: rosterActions.openRosterUserForEditing,
    refreshOrgManager: refreshers.refreshOrgManager,
    removeMember: mutations.removeMember,
    revokeGrant: mutations.revokeGrant,
    selectGroup: routeState.selectGroup,
    selectTab: routeState.selectTab,
    selectUser: routeState.selectUser,
    setAddUserId: core.setAddUserId,
    setGroupNameDraft: dialogs.setGroupNameDraft,
    setImportUserIdDraft: dialogs.setImportUserIdDraft,
    setRosterTwoFactorRequired: mutations.setRosterTwoFactorRequired,
    setSelectedProfileDisplayName:
      profileDisplayNames.setSelectedProfileDisplayName,
  };
}

export function buildOrgManagerModel(input: BuildOrgManagerModelInput) {
  return {
    ...buildOrgManagerModelData(input),
    ...buildOrgManagerModelActions(input),
  };
}
