import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import { useCompactRoutedMode } from "@tearleads/windowing";
import { useCallback, useRef, useState } from "react";
import { useUserKeyCapabilities } from "../../../providers/engine/useUserKeyCapabilities";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import { useOrgManagerScopedDataUsage } from "../billing/useOrgManagerScopedDataUsage";
import { useOrgManagerContextMenu } from "../context-menu/OrgManagerContextMenu";
import { deriveOrgManagerState } from "../deriveOrgManagerState";
import { useClearMissingOrgManagerUser } from "../directory/useClearMissingOrgManagerUser";
import {
  getOrgManagerDataUsageScopeKey,
  getOrgManagerStateScopeKey,
} from "../hooks/orgManagerStateScope";
import { useEnsureRosterProfileDocument } from "../hooks/useEnsureRosterProfileDocument";
import { useOrgManagerMutations } from "../hooks/useOrgManagerMutations";
import { useOrgManagerPendingState } from "../hooks/useOrgManagerPendingState";
import { useOrgManagerProfileDisplayNames } from "../hooks/useOrgManagerProfileDisplayNames";
import { useOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import { useOrgManagerRosterActions } from "../hooks/useOrgManagerRosterActions";
import { useOrgManagerRoute } from "../hooks/useOrgManagerRoute";
import { useOrgManagerSidebarPanel } from "../OrgManagerSidebar";
import { useOrgManagerDetailRefreshEffects } from "../organization/useOrgManagerDetailRefreshEffects";
import { useOrgManagerDirectorySync } from "../organization/useOrgManagerDirectorySync";
import { useOrgManagerScopeReset } from "../organization/useOrgManagerScopeReset";
import { useOrgManagerViewRefreshEffects } from "../organization/useOrgManagerViewRefreshEffects";
import { useOrgSwitcher } from "../organization/useOrgSwitcher";
import { loadOlderGroupPolicyHistory } from "../policy-history/groupPolicyHistoryPages";
import type { GroupDetailsEffectKey } from "../refresh";
import { useOrgManagerOrganizationHistoryRefresher } from "../refreshers/useOrgManagerOrganizationHistoryRefresher";
import { useOrgManagerRefreshers } from "../refreshers/useOrgManagerRefreshers";
import type { OrgManagerView } from "../routes";
import { useOrgManagerDataState } from "./useOrgManagerDataState";
import { useOrgManagerDialogs } from "./useOrgManagerDialogs";
import { useOrgManagerRouteMessages } from "./useOrgManagerRouteMessages";
import { useOrgManagerUserSelection } from "./useOrgManagerUserSelection";

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: The hook keeps related async refresh and mutation ordering in one place.
export function useOrgManagerModel() {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const orgManagerActions = useOrgManagerActions();
  const { openMiniApp } = useMiniAppBusActions();
  const keyCapabilities = useUserKeyCapabilities(appData);
  const organizationId = appData.auth.organizationId;
  const {
    activeDirectory,
    activeGroups,
    error,
    grants,
    groupPolicyHistory,
    loading,
    loadingUserDetail,
    memberGroupId,
    members,
    mutating,
    organizationPolicyHistory,
    readModelCursor,
    setDirectory,
    setError,
    setGrants,
    setGroupPolicyHistory,
    setGroups,
    setLoading,
    setLoadingUserDetail,
    setMemberGroupId,
    setMembers,
    setMutating,
    setOrganizationPolicyHistory,
    setReadModelCursor,
  } = useOrgManagerDataState(organizationId, appData.auth.userId);
  const dataUsageScopeKey = getOrgManagerDataUsageScopeKey(appData);
  const orgManagerScopeKey = getOrgManagerStateScopeKey(appData);
  const {
    closeOrganizationDetails,
    openGrantRoute,
    openGroupRoute,
    openPolicyHistoryRoute,
    route,
    selectedGrantRef,
    selectedGroupId,
    selectedGroupIdRef,
    setSelectedGrantRef: selectGrantRef,
    setSelectedGroupId: selectGroup,
    setView,
  } = useOrgManagerRoute({ groups: activeGroups });
  const compactRoutedMode = useCompactRoutedMode();
  const view: OrgManagerView =
    !compactRoutedMode && route.view === "menu" ? "directory" : route.view;
  const showCompactMenu = compactRoutedMode && route.view === "menu";
  const { dataUsage, dataUsageRef, setDataUsage } =
    useOrgManagerScopedDataUsage(dataUsageScopeKey);
  const {
    selectUser,
    selectedUserId,
    selectedUserIdRef,
    setOrgManagerView,
    setUserDetail,
    userDetail,
  } = useOrgManagerUserSelection({ selectGroup, setView });
  const [addUserId, setAddUserId] = useState("");
  const skippedGroupDetailsEffectRef = useRef<GroupDetailsEffectKey | null>(
    null,
  );
  const beginRequest = useOrgManagerRequestGuard(orgManagerScopeKey);
  const canLoadAuthenticatedOrgData = Boolean(
    organizationId && appData.auth.isAuthenticated,
  );
  const databaseReady = appData.infra.dbStatus === "ready";
  const databaseStarting = appData.infra.dbStatus === "idle";
  const {
    dataPending,
    dataUsagePending,
    grantsPending,
    groupDetailsPending,
    markDataUsageSettled,
    markDirectorySettled,
    markGrantsSettled,
    markGroupDetailsSettled,
    markOrganizationPolicyHistorySettled,
    organizationPolicyHistoryPending,
  } = useOrgManagerPendingState({
    databaseStarting,
    loading,
    scopeKey: orgManagerScopeKey,
    selectedGroupId,
  });
  const {
    activeDataUsage,
    activeGrants,
    activeGroupPolicyHistory,
    activeMemberGroupId,
    activeMembers,
    activeOrganizationPolicyHistory,
    activeUserDetail,
    addableUsers,
    canCreateGroup,
    canDisableRosterUsers,
    canImportRosterUser,
    canMutateSelectedGroup,
    canRevokeGrants,
    memberUserIds,
    selectedGrant,
    selectedGroup,
    selectedGroupIsAdminsGroup,
    selectedGroupIsMembersGroup,
    selectedRosterUser,
  } = deriveOrgManagerState({
    activeDirectory,
    activeGroups,
    canLoadAuthenticatedOrgData,
    dataUsage,
    databaseReady,
    grants,
    groupPolicyHistory,
    keyCapabilities,
    memberGroupId,
    members,
    organizationId,
    organizationPolicyHistory,
    selectedGrantRef,
    selectedGroupId,
    selectedUserId,
    userDetail,
    userId: appData.auth.userId,
  });
  const selectedGroupStateHashRef = useRef<string | null>(null);
  selectedGroupStateHashRef.current =
    selectedGroup?.currentState?.stateHash ?? null;
  const { profileDisplayNamesByUserId, setSelectedProfileDisplayName } =
    useOrgManagerProfileDisplayNames({
      appData,
      canLoadAuthenticatedOrgData,
      directory: activeDirectory,
      findRosterProfileContainer: orgManagerActions.findRosterProfileContainer,
      selectedUserIdRef,
      subscribeToContainers: orgManagerActions.subscribeToContainers,
      tearleads,
    });
  useOrgManagerRouteMessages(openGroupRoute, openGrantRoute);
  const loadMoreOrganizationHistory = useOrgManagerOrganizationHistoryRefresher(
    {
      beginRequest,
      orgManagerActions,
      history: activeOrganizationPolicyHistory,
      setError,
      setOrganizationPolicyHistory,
    },
  );
  const canDeleteGroup = useCallback(
    (group: OrganizationGroupSummary) => canCreateGroup && !group.isBuiltin,
    [canCreateGroup],
  );
  const {
    closeCreateGroupDialog,
    closeImportUserDialog,
    groupNameDraft,
    importUserIdDraft,
    isCreateGroupDialogOpen,
    isImportUserDialogOpen,
    openCreateGroupDialog,
    openImportUserDialog,
    sendDialogEvent,
    setGroupNameDraft,
    setImportUserIdDraft,
  } = useOrgManagerDialogs({
    canCreateGroup,
    canImportRosterUser,
    mutating,
    selectGroup,
    setError,
    setOrgManagerView,
    setView,
  });
  const contextMenuState = useOrgManagerContextMenu();
  const rosterActions = useOrgManagerRosterActions({
    authUserId: appData.auth.userId,
    canDisableRosterUsers,
    contextMenu: contextMenuState.contextMenu,
    directory: activeDirectory,
    openMiniApp,
    selectUser,
    selectedRosterUser,
    setOrgManagerView,
  });
  const resetSelectedRosterUser = useCallback(() => {
    rosterActions.clearRosterProfileEditRequest();
    selectUser(null);
  }, [rosterActions.clearRosterProfileEditRequest, selectUser]);
  const {
    invalidateSelectedGroupDetails,
    organizationPolicyHistoryHydration,
    paintLocalOrganizationPolicyHistory,
    refreshDataUsage,
    refreshDirectoryAndGroups,
    refreshGrants,
    refreshOrgManager,
    refreshOrganizationPolicyHistory,
    refreshSelectedGroupDetails,
    refreshSelectedUserDetail,
    resetDirectoryState,
  } = useOrgManagerRefreshers({
    appData,
    beginRequest,
    canLoadAuthenticatedOrgData,
    dataUsageRef,
    orgManagerActions,
    resetSelectedRosterUser,
    scopeKey: orgManagerScopeKey,
    selectGroup,
    selectedGroupIdRef,
    selectedGroupStateHashRef,
    selectedUserIdRef,
    skippedGroupDetailsEffectRef,
    markDataUsageSettled,
    markDirectorySettled,
    markGrantsSettled,
    markGroupDetailsSettled,
    markOrganizationPolicyHistorySettled,
    setDataUsage,
    setDirectory,
    setError,
    setGrants,
    setGroupPolicyHistory,
    setGroups,
    setLoading,
    setLoadingUserDetail,
    setMemberGroupId,
    setMembers,
    setOrganizationPolicyHistory,
    setReadModelCursor,
    sendDialogEvent,
    setUserDetail,
    view,
  });
  // Scope reset must register before refresh effects so stale state clears first.
  useOrgManagerScopeReset({
    closeContextMenu: contextMenuState.closeContextMenu,
    closeOrganizationDetails,
    organizationId,
    resetDirectoryState,
    scopeKey: orgManagerScopeKey,
    setError,
    setGrants,
    setLoading,
    setLoadingUserDetail,
    setMutating,
    setOrganizationPolicyHistory,
  });
  useOrgManagerViewRefreshEffects({
    enabled: canLoadAuthenticatedOrgData,
    online: appData.state.online,
    paintLocalOrganizationPolicyHistory,
    readModelCursor,
    refreshDataUsage,
    refreshGrants,
    refreshOrganizationPolicyHistory,
    scopeKey: orgManagerScopeKey,
    view,
  });
  const rosterCatchingUp = useOrgManagerDirectorySync({
    canLoadAuthenticatedOrgData,
    mutating,
    online: appData.state.online,
    organizationId,
    refreshDirectoryAndGroups,
    scopeKey: orgManagerScopeKey,
    tearleads,
  });
  useOrgManagerDetailRefreshEffects({
    directory: activeDirectory,
    readModelCursor,
    refreshGrants,
    refreshSelectedGroupDetails,
    refreshSelectedUserDetail,
    selectedGroupAvailable: selectedGroupId === null || selectedGroup !== null,
    selectedGroupId,
    selectedGroupStateHash: selectedGroup?.currentState?.stateHash ?? null,
    selectedUserId,
    skippedGroupDetailsEffectRef,
    view,
  });
  useClearMissingOrgManagerUser(activeDirectory, selectedUserId, selectUser);
  useEnsureRosterProfileDocument({
    appData,
    canLoadAuthenticatedOrgData,
    canUpdateSelectedRosterEntry: rosterActions.canUpdateSelectedRosterEntry,
    domainScope: appData.state.domainScope,
    orgManagerActions,
    scopeKey: orgManagerScopeKey,
    selectedRosterUser,
    selectedUserIdRef,
    setDirectory,
    setError,
    setMutating,
    setUserDetail,
  });
  const {
    addUser,
    createGroup,
    deleteGroup,
    disableRosterUser,
    importRosterUser,
    removeMember,
    revokeGrant,
    setRosterTwoFactorRequired,
  } = useOrgManagerMutations({
    keyCapabilities,
    addUserId,
    appData,
    canDeleteGroup,
    canDisableRosterUsers,
    canImportRosterUser,
    directory: activeDirectory,
    groupNameDraft,
    groups: activeGroups,
    importUserIdDraft,
    invalidateSelectedGroupDetails,
    memberGroupId: activeMemberGroupId,
    members: activeMembers,
    openGroupRoute,
    orgManagerActions,
    profileDisplayNamesByUserId,
    refreshDirectoryAndGroups,
    refreshSelectedGroupDetails,
    refreshSelectedUserDetail,
    selectGroup,
    selectUser,
    selectedGroupId,
    selectedGroupIdRef,
    selectedGroupIsAdminsGroup,
    selectedGroupIsMembersGroup,
    selectedUserIdRef,
    sendDialogEvent,
    setAddUserId,
    setError,
    setGrants,
    setGroupPolicyHistory,
    setMembers,
    setMutating,
    setOrgManagerView,
    setUserDetail,
  });
  const orgSwitcher = useOrgSwitcher({
    activeContainerId: appData.state.containerId,
    activeOrganizationId: appData.auth.organizationId,
    databaseReady,
    enabled: Boolean(appData.auth.isAuthenticated),
    interactionDisabled: loading || mutating,
    operationScopeKey: orgManagerScopeKey,
    scopeKey: appData.state.domainScope,
  });
  useOrgManagerSidebarPanel({
    enabled: Boolean(
      appData.auth.organizationId && appData.auth.isAuthenticated,
    ),
    handleContextMenu: contextMenuState.handleSidebarContextMenu,
    setView: setOrgManagerView,
    view,
  });
  return {
    captureOperationScope: orgManagerActions.captureOperationScope,
    isOperationScopeActive: orgManagerActions.isOperationScopeActive,
    addUser,
    addUserId,
    addableUsers,
    canCreateGroup,
    canDeleteGroup,
    canDisableContextMenuRosterUser:
      rosterActions.canDisableContextMenuRosterUser,
    canEditContextMenuRosterUser: rosterActions.canEditContextMenuRosterUser,
    contextMenuRosterUserAskedToLeave:
      rosterActions.contextMenuRosterUserAskedToLeave,
    canImportRosterUser,
    canLoadAuthenticatedOrgData,
    canMutateSelectedGroup,
    canRevokeGrants,
    canUpdateSelectedRosterEntry: rosterActions.canUpdateSelectedRosterEntry,
    closeCreateGroupDialog,
    closeImportUserDialog,
    contextMenuState,
    createGroup,
    dataUsage: activeDataUsage,
    deleteGroup,
    defaultOrganizationId: appData.auth.defaultOrganizationId,
    disableRosterUser,
    directory: activeDirectory,
    error,
    grants: activeGrants,
    groupNameDraft,
    groupPolicyHistory: activeGroupPolicyHistory,
    loadMoreOrganizationHistory,
    loadMoreGroupHistory: () =>
      loadOlderGroupPolicyHistory(
        activeGroupPolicyHistory,
        refreshSelectedGroupDetails,
      ),
    groups: activeGroups,
    importRosterUserIntoContacts: rosterActions.importRosterUserIntoContacts,
    importRosterUser,
    importUserIdDraft,
    isCreateGroupDialogOpen,
    isImportUserDialogOpen,
    isAuthenticated: appData.auth.isAuthenticated,
    isOrgAdmin: activeDirectory?.currentUser.isOrgAdmin ?? false,
    // An empty roster is not an answer while its first catch-up is in flight.
    dataPending: dataPending || rosterCatchingUp,
    dataUsagePending,
    grantsPending,
    groupDetailsPending,
    organizationPolicyHistoryHydration,
    organizationPolicyHistoryPending,
    loading,
    loadingUserDetail,
    memberGroupId: activeMemberGroupId,
    members: activeMembers,
    memberUserIds,
    mutating,
    openGrantRoute,
    openGroupRoute,
    openPolicyHistoryRoute,
    openCreateGroupDialog,
    openImportUserDialog,
    openRosterUser: rosterActions.openRosterUser,
    openSection: setOrgManagerView,
    openRosterUserForEditing: rosterActions.openRosterUserForEditing,
    orgSwitcher,
    organizationId,
    organizationPolicyHistory: activeOrganizationPolicyHistory,
    policyHistoryRoute: route.policyHistory,
    profileDisplayNamesByUserId,
    refreshOrgManager,
    removeMember,
    revokeGrant,
    rosterProfileEditRequest: rosterActions.rosterProfileEditRequest,
    selectedGrant,
    selectedGrantRef,
    selectedGroup,
    selectedGroupId,
    selectedUserId,
    selectGrantRef,
    selectGroup,
    selectUser: rosterActions.selectRosterUser,
    setAddUserId,
    showCompactMenu,
    setGroupNameDraft,
    setImportUserIdDraft,
    setRosterTwoFactorRequired,
    setSelectedProfileDisplayName,
    userDetail: activeUserDetail,
    userId: appData.auth.userId,
    view,
  };
}

export type OrgManagerModel = ReturnType<typeof useOrgManagerModel>;
