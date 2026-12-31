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

function useOrgManagerBaseState() {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const orgManagerActions = useOrgManagerActions();
  const { openMiniApp } = useMiniAppBusActions();
  const keyCapabilities = useUserKeyCapabilities(appData);
  const organizationId = appData.auth.organizationId;
  const dataState = useOrgManagerDataState(organizationId, appData.auth.userId);
  const dataUsageScopeKey = getOrgManagerDataUsageScopeKey(appData);
  const orgManagerScopeKey = getOrgManagerStateScopeKey(appData);
  const routeState = useOrgManagerRoute({
    directory: dataState.activeDirectory,
    groups: dataState.activeGroups,
  });
  const compactRoutedMode = useCompactRoutedMode();
  const view: OrgManagerView =
    !compactRoutedMode && routeState.route.view === "menu"
      ? "directory"
      : routeState.route.view;
  const showCompactMenu = compactRoutedMode && routeState.route.view === "menu";
  const scopedDataUsage = useOrgManagerScopedDataUsage(dataUsageScopeKey);
  const [addUserId, setAddUserId] = useState("");
  const skippedGroupDetailsEffectRef = useRef<GroupDetailsEffectKey | null>(
    null,
  );
  const beginRequest = useOrgManagerRequestGuard(orgManagerScopeKey);
  const canLoadAuthenticatedOrgData = Boolean(
    organizationId && appData.auth.isAuthenticated,
  );
  const databaseReady = appData.infra.dbStatus === "ready";
  const pendingState = useOrgManagerPendingState({
    databaseStarting: appData.infra.dbStatus === "idle",
    loading: dataState.loading,
    scopeKey: orgManagerScopeKey,
    selectedGroupId: routeState.selectedGroupId,
  });
  const derivedState = deriveOrgManagerState({
    ...dataState,
    ...routeState,
    canLoadAuthenticatedOrgData,
    dataUsage: scopedDataUsage.dataUsage,
    databaseReady,
    keyCapabilities,
    organizationId,
    userId: appData.auth.userId,
  });
  // A link can name a user the roster has not loaded, or does not have.
  const openUserId = derivedState.selectedRosterUser?.userId ?? null;
  const selectedGroupStateHashRef = useRef<string | null>(null);
  selectedGroupStateHashRef.current =
    derivedState.selectedGroup?.currentState?.stateHash ?? null;

  return {
    addUserId,
    appData,
    beginRequest,
    canLoadAuthenticatedOrgData,
    dataState,
    databaseReady,
    derivedState,
    keyCapabilities,
    openMiniApp,
    openUserId,
    orgManagerActions,
    orgManagerScopeKey,
    organizationId,
    pendingState,
    routeState,
    scopedDataUsage,
    selectedGroupStateHashRef,
    setAddUserId,
    showCompactMenu,
    skippedGroupDetailsEffectRef,
    tearleads,
    view,
  };
}

type OrgManagerBaseState = ReturnType<typeof useOrgManagerBaseState>;

function useOrgManagerInteractiveState(base: OrgManagerBaseState) {
  const { appData, dataState, derivedState, orgManagerActions, routeState } =
    base;
  const profileDisplayNames = useOrgManagerProfileDisplayNames({
    appData,
    canLoadAuthenticatedOrgData: base.canLoadAuthenticatedOrgData,
    directory: dataState.activeDirectory,
    findRosterProfileContainer: orgManagerActions.findRosterProfileContainer,
    selectedUserIdRef: routeState.selectedUserIdRef,
    subscribeToContainers: orgManagerActions.subscribeToContainers,
    tearleads: base.tearleads,
  });
  useOrgManagerRouteMessages(routeState.selectGroup, routeState.openGrantRoute);
  const loadMoreOrganizationHistory = useOrgManagerOrganizationHistoryRefresher(
    {
      beginRequest: base.beginRequest,
      orgManagerActions,
      history: derivedState.activeOrganizationPolicyHistory,
      setError: dataState.setError,
      setOrganizationPolicyHistory: dataState.setOrganizationPolicyHistory,
    },
  );
  const canDeleteGroup = useCallback(
    (group: OrganizationGroupSummary) =>
      derivedState.canCreateGroup && !group.isBuiltin,
    [derivedState.canCreateGroup],
  );
  const dialogs = useOrgManagerDialogs({
    canCreateGroup: derivedState.canCreateGroup,
    canImportRosterUser: derivedState.canImportRosterUser,
    mutating: dataState.mutating,
    setError: dataState.setError,
    setView: routeState.setView,
  });
  const contextMenuState = useOrgManagerContextMenu();
  const rosterActions = useOrgManagerRosterActions({
    authUserId: appData.auth.userId,
    canDisableRosterUsers: derivedState.canDisableRosterUsers,
    contextMenu: contextMenuState.contextMenu,
    directory: dataState.activeDirectory,
    openMiniApp: base.openMiniApp,
    selectUser: routeState.selectUser,
    selectedRosterUser: derivedState.selectedRosterUser,
  });
  const refreshers = useOrgManagerRefreshers({
    ...dataState,
    ...base.pendingState,
    ...routeState,
    appData,
    beginRequest: base.beginRequest,
    canLoadAuthenticatedOrgData: base.canLoadAuthenticatedOrgData,
    clearRosterProfileEditRequest: rosterActions.clearRosterProfileEditRequest,
    dataUsageRef: base.scopedDataUsage.dataUsageRef,
    orgManagerActions,
    scopeKey: base.orgManagerScopeKey,
    selectedGroupStateHashRef: base.selectedGroupStateHashRef,
    sendDialogEvent: dialogs.sendDialogEvent,
    setDataUsage: base.scopedDataUsage.setDataUsage,
    skippedGroupDetailsEffectRef: base.skippedGroupDetailsEffectRef,
    view: base.view,
  });

  return {
    canDeleteGroup,
    contextMenuState,
    dialogs,
    loadMoreOrganizationHistory,
    profileDisplayNames,
    refreshers,
    rosterActions,
  };
}

type OrgManagerInteractiveState = ReturnType<
  typeof useOrgManagerInteractiveState
>;

function useOrgManagerRefreshEffects(
  base: OrgManagerBaseState,
  interactive: OrgManagerInteractiveState,
) {
  const { appData, dataState, derivedState, routeState } = base;
  const { contextMenuState, refreshers, rosterActions } = interactive;

  // Scope reset must register before refresh effects so stale state clears first.
  useOrgManagerScopeReset({
    ...dataState,
    closeContextMenu: contextMenuState.closeContextMenu,
    closeOrganizationDetails: routeState.closeOrganizationDetails,
    organizationId: base.organizationId,
    resetDirectoryState: refreshers.resetDirectoryState,
    scopeKey: base.orgManagerScopeKey,
  });
  useOrgManagerViewRefreshEffects({
    ...refreshers,
    enabled: base.canLoadAuthenticatedOrgData,
    online: appData.state.online,
    readModelCursor: dataState.readModelCursor,
    scopeKey: base.orgManagerScopeKey,
    view: base.view,
  });
  const rosterCatchingUp = useOrgManagerDirectorySync({
    canLoadAuthenticatedOrgData: base.canLoadAuthenticatedOrgData,
    mutating: dataState.mutating,
    online: appData.state.online,
    organizationId: base.organizationId,
    refreshDirectoryAndGroups: refreshers.refreshDirectoryAndGroups,
    scopeKey: base.orgManagerScopeKey,
    tearleads: base.tearleads,
  });
  useOrgManagerDetailRefreshEffects({
    ...refreshers,
    directory: dataState.activeDirectory,
    readModelCursor: dataState.readModelCursor,
    selectedGroupAvailable:
      routeState.selectedGroupId === null ||
      derivedState.selectedGroup !== null,
    selectedGroupId: routeState.selectedGroupId,
    selectedGroupStateHash:
      derivedState.selectedGroup?.currentState?.stateHash ?? null,
    selectedUserId: base.openUserId,
    skippedGroupDetailsEffectRef: base.skippedGroupDetailsEffectRef,
    view: base.view,
  });
  useEnsureRosterProfileDocument({
    ...dataState,
    appData,
    canLoadAuthenticatedOrgData: base.canLoadAuthenticatedOrgData,
    canUpdateSelectedRosterEntry: rosterActions.canUpdateSelectedRosterEntry,
    domainScope: appData.state.domainScope,
    orgManagerActions: base.orgManagerActions,
    scopeKey: base.orgManagerScopeKey,
    selectedRosterUser: derivedState.selectedRosterUser,
    selectedUserIdRef: routeState.selectedUserIdRef,
  });

  return rosterCatchingUp;
}

function useOrgManagerModelControllers(
  base: OrgManagerBaseState,
  interactive: OrgManagerInteractiveState,
) {
  const { appData, dataState, derivedState, routeState } = base;
  const mutations = useOrgManagerMutations({
    ...derivedState,
    ...interactive.dialogs,
    ...interactive.refreshers,
    ...routeState,
    addUserId: base.addUserId,
    appData,
    canDeleteGroup: interactive.canDeleteGroup,
    directory: dataState.activeDirectory,
    groups: dataState.activeGroups,
    keyCapabilities: base.keyCapabilities,
    memberGroupId: derivedState.activeMemberGroupId,
    members: derivedState.activeMembers,
    orgManagerActions: base.orgManagerActions,
    profileDisplayNamesByUserId:
      interactive.profileDisplayNames.profileDisplayNamesByUserId,
    setAddUserId: base.setAddUserId,
    setError: dataState.setError,
    setGrants: dataState.setGrants,
    setGroupPolicyHistory: dataState.setGroupPolicyHistory,
    setMembers: dataState.setMembers,
    setMutating: dataState.setMutating,
    setUserDetail: dataState.setUserDetail,
  });
  const orgSwitcher = useOrgSwitcher({
    activeContainerId: appData.state.containerId,
    activeOrganizationId: appData.auth.organizationId,
    databaseReady: base.databaseReady,
    enabled: Boolean(appData.auth.isAuthenticated),
    interactionDisabled: dataState.loading || dataState.mutating,
    operationScopeKey: base.orgManagerScopeKey,
    scopeKey: appData.state.domainScope,
  });
  useOrgManagerSidebarPanel({
    enabled: Boolean(
      appData.auth.organizationId && appData.auth.isAuthenticated,
    ),
    handleContextMenu: interactive.contextMenuState.handleSidebarContextMenu,
    setView: routeState.setView,
    view: base.view,
  });

  return { mutations, orgSwitcher };
}

type OrgManagerModelRuntime = ReturnType<
  typeof useOrgManagerModelControllers
> & { readonly rosterCatchingUp: boolean };

function buildOrgManagerModelData(
  base: OrgManagerBaseState,
  interactive: OrgManagerInteractiveState,
  runtime: OrgManagerModelRuntime,
) {
  const { appData, dataState, derivedState, pendingState, routeState } = base;
  const { dialogs, rosterActions } = interactive;

  return {
    addUserId: base.addUserId,
    addableUsers: derivedState.addableUsers,
    canCreateGroup: derivedState.canCreateGroup,
    canDeleteGroup: interactive.canDeleteGroup,
    canDisableContextMenuRosterUser:
      rosterActions.canDisableContextMenuRosterUser,
    canEditContextMenuRosterUser: rosterActions.canEditContextMenuRosterUser,
    contextMenuRosterUserAskedToLeave:
      rosterActions.contextMenuRosterUserAskedToLeave,
    canImportRosterUser: derivedState.canImportRosterUser,
    canLoadAuthenticatedOrgData: base.canLoadAuthenticatedOrgData,
    canMutateSelectedGroup: derivedState.canMutateSelectedGroup,
    canRevokeGrants: derivedState.canRevokeGrants,
    canUpdateSelectedRosterEntry: rosterActions.canUpdateSelectedRosterEntry,
    contextMenuState: interactive.contextMenuState,
    dataUsage: derivedState.activeDataUsage,
    defaultOrganizationId: appData.auth.defaultOrganizationId,
    directory: dataState.activeDirectory,
    error: dataState.error,
    grants: derivedState.activeGrants,
    groupNameDraft: dialogs.groupNameDraft,
    groupPolicyHistory: derivedState.activeGroupPolicyHistory,
    groups: dataState.activeGroups,
    hasOpenDetail: routeState.hasOpenDetail,
    importUserIdDraft: dialogs.importUserIdDraft,
    isCreateGroupDialogOpen: dialogs.isCreateGroupDialogOpen,
    isImportUserDialogOpen: dialogs.isImportUserDialogOpen,
    isAuthenticated: appData.auth.isAuthenticated,
    isOrgAdmin: dataState.activeDirectory?.currentUser.isOrgAdmin ?? false,
    // An empty roster is not an answer while its first catch-up is in flight.
    dataPending: pendingState.dataPending || runtime.rosterCatchingUp,
    dataUsagePending: pendingState.dataUsagePending,
    grantsPending: pendingState.grantsPending,
    groupDetailsPending: pendingState.groupDetailsPending,
    organizationPolicyHistoryHydration:
      interactive.refreshers.organizationPolicyHistoryHydration,
    organizationPolicyHistoryPending:
      pendingState.organizationPolicyHistoryPending,
    loading: dataState.loading,
    loadingUserDetail: dataState.loadingUserDetail,
    memberGroupId: derivedState.activeMemberGroupId,
    members: derivedState.activeMembers,
    memberUserIds: derivedState.memberUserIds,
    mutating: dataState.mutating,
    organizationId: base.organizationId,
    organizationPolicyHistory: derivedState.activeOrganizationPolicyHistory,
    policyStateHash: routeState.policyStateHash,
    profileDisplayNamesByUserId:
      interactive.profileDisplayNames.profileDisplayNamesByUserId,
    rosterProfileEditRequest: rosterActions.rosterProfileEditRequest,
    routeTabs: routeState.routeTabs,
    selectedGrant: derivedState.selectedGrant,
    selectedGrantRef: routeState.selectedGrantRef,
    selectedGroup: derivedState.selectedGroup,
    selectedGroupId: routeState.selectedGroupId,
    selectedUserId: base.openUserId,
    showCompactMenu: base.showCompactMenu,
    userDetail: derivedState.activeUserDetail,
    userId: appData.auth.userId,
    view: base.view,
  };
}

function buildOrgManagerModelActions(
  base: OrgManagerBaseState,
  interactive: OrgManagerInteractiveState,
  runtime: OrgManagerModelRuntime,
) {
  const { derivedState, orgManagerActions, routeState, setAddUserId } = base;
  const {
    dialogs,
    loadMoreOrganizationHistory,
    profileDisplayNames,
    refreshers,
    rosterActions,
  } = interactive;

  return {
    ...runtime.mutations,
    captureOperationScope: orgManagerActions.captureOperationScope,
    isOperationScopeActive: orgManagerActions.isOperationScopeActive,
    clearRosterProfileEditRequest: rosterActions.clearRosterProfileEditRequest,
    closeCreateGroupDialog: dialogs.closeCreateGroupDialog,
    closeDetail: routeState.closeDetail,
    closeImportUserDialog: dialogs.closeImportUserDialog,
    importRosterUserIntoContacts: rosterActions.importRosterUserIntoContacts,
    loadMoreOrganizationHistory,
    loadMoreGroupHistory: () =>
      loadOlderGroupPolicyHistory(
        derivedState.activeGroupPolicyHistory,
        refreshers.refreshSelectedGroupDetails,
      ),
    openCreateGroupDialog: dialogs.openCreateGroupDialog,
    openGrantRoute: routeState.openGrantRoute,
    openImportUserDialog: dialogs.openImportUserDialog,
    openPolicyVersion: routeState.openPolicyVersion,
    openRosterUserForEditing: rosterActions.openRosterUserForEditing,
    openSection: routeState.setView,
    orgSwitcher: runtime.orgSwitcher,
    refreshOrgManager: refreshers.refreshOrgManager,
    selectGroup: routeState.selectGroup,
    selectTab: routeState.selectTab,
    selectUser: routeState.selectUser,
    setAddUserId,
    setGroupNameDraft: dialogs.setGroupNameDraft,
    setImportUserIdDraft: dialogs.setImportUserIdDraft,
    setSelectedProfileDisplayName:
      profileDisplayNames.setSelectedProfileDisplayName,
  };
}

export function useOrgManagerModel() {
  const base = useOrgManagerBaseState();
  const interactive = useOrgManagerInteractiveState(base);
  const rosterCatchingUp = useOrgManagerRefreshEffects(base, interactive);
  const controllers = useOrgManagerModelControllers(base, interactive);
  const runtime: OrgManagerModelRuntime = { ...controllers, rosterCatchingUp };

  return {
    ...buildOrgManagerModelData(base, interactive, runtime),
    ...buildOrgManagerModelActions(base, interactive, runtime),
  };
}

export type OrgManagerModel = ReturnType<typeof useOrgManagerModel>;
