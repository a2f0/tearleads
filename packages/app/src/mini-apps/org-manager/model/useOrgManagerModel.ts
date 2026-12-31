import type { OrganizationGroupSummary } from "@tearleads/client-sdk";
import { useCallback } from "react";
import { useOrgManagerContextMenu } from "../context-menu/OrgManagerContextMenu";
import { useOrgManagerMutations } from "../hooks/useOrgManagerMutations";
import { useOrgManagerProfileDisplayNames } from "../hooks/useOrgManagerProfileDisplayNames";
import { useOrgManagerRosterActions } from "../hooks/useOrgManagerRosterActions";
import { useOrgManagerSidebarPanel } from "../OrgManagerSidebar";
import { useOrgSwitcher } from "../organization/useOrgSwitcher";
import { useOrgManagerOrganizationHistoryRefresher } from "../refreshers/useOrgManagerOrganizationHistoryRefresher";
import { useOrgManagerRefreshers } from "../refreshers/useOrgManagerRefreshers";
import { buildOrgManagerModel } from "./buildOrgManagerModel";
import { useOrgManagerCoreState } from "./useOrgManagerCoreState";
import { useOrgManagerDialogs } from "./useOrgManagerDialogs";
import { useOrgManagerModelEffects } from "./useOrgManagerModelEffects";
import { useOrgManagerRouteMessages } from "./useOrgManagerRouteMessages";

function buildRefreshersParams(
  core: ReturnType<typeof useOrgManagerCoreState>,
  dialogs: ReturnType<typeof useOrgManagerDialogs>,
  rosterActions: ReturnType<typeof useOrgManagerRosterActions>,
) {
  return {
    ...core,
    ...core.dataState,
    ...core.pendingState,
    ...core.routeState,
    ...core.scopedDataUsage,
    clearRosterProfileEditRequest: rosterActions.clearRosterProfileEditRequest,
    scopeKey: core.orgManagerScopeKey,
    sendDialogEvent: dialogs.sendDialogEvent,
  };
}

function buildMutationsParams(input: {
  readonly canDeleteGroup: (group: OrganizationGroupSummary) => boolean;
  readonly core: ReturnType<typeof useOrgManagerCoreState>;
  readonly dialogs: ReturnType<typeof useOrgManagerDialogs>;
  readonly profileDisplayNames: ReturnType<
    typeof useOrgManagerProfileDisplayNames
  >;
  readonly refreshers: ReturnType<typeof useOrgManagerRefreshers>;
}) {
  const { canDeleteGroup, core, dialogs, profileDisplayNames, refreshers } =
    input;
  const {
    activeDirectory,
    activeGroups,
    setError,
    setGrants,
    setGroupPolicyHistory,
    setMembers,
    setMutating,
    setUserDetail,
  } = core.dataState;
  return {
    ...core,
    ...core.derived,
    ...core.routeState,
    ...dialogs,
    ...refreshers,
    canDeleteGroup,
    directory: activeDirectory,
    groups: activeGroups,
    memberGroupId: core.derived.activeMemberGroupId,
    members: core.derived.activeMembers,
    profileDisplayNamesByUserId:
      profileDisplayNames.profileDisplayNamesByUserId,
    setError,
    setGrants,
    setGroupPolicyHistory,
    setMembers,
    setMutating,
    setUserDetail,
  };
}

function useOrgManagerChrome(
  core: ReturnType<typeof useOrgManagerCoreState>,
  contextMenuState: ReturnType<typeof useOrgManagerContextMenu>,
) {
  const { appData, dataState, routeState } = core;
  const orgSwitcher = useOrgSwitcher({
    activeContainerId: appData.state.containerId,
    activeOrganizationId: appData.auth.organizationId,
    databaseReady: core.databaseReady,
    enabled: Boolean(appData.auth.isAuthenticated),
    interactionDisabled: dataState.loading || dataState.mutating,
    operationScopeKey: core.orgManagerScopeKey,
    scopeKey: appData.state.domainScope,
  });
  useOrgManagerSidebarPanel({
    enabled: Boolean(
      appData.auth.organizationId && appData.auth.isAuthenticated,
    ),
    handleContextMenu: contextMenuState.handleSidebarContextMenu,
    setView: routeState.setView,
    view: core.view,
  });
  return orgSwitcher;
}

export function useOrgManagerModel() {
  const core = useOrgManagerCoreState();
  const { appData, dataState, derived, orgManagerActions, routeState } = core;
  const profileDisplayNames = useOrgManagerProfileDisplayNames({
    appData,
    canLoadAuthenticatedOrgData: core.canLoadAuthenticatedOrgData,
    directory: dataState.activeDirectory,
    findRosterProfileContainer: orgManagerActions.findRosterProfileContainer,
    selectedUserIdRef: routeState.selectedUserIdRef,
    subscribeToContainers: orgManagerActions.subscribeToContainers,
    tearleads: core.tearleads,
  });
  useOrgManagerRouteMessages(routeState.selectGroup, routeState.openGrantRoute);
  const loadMoreOrganizationHistory = useOrgManagerOrganizationHistoryRefresher(
    {
      beginRequest: core.beginRequest,
      history: derived.activeOrganizationPolicyHistory,
      orgManagerActions,
      setError: dataState.setError,
      setOrganizationPolicyHistory: dataState.setOrganizationPolicyHistory,
    },
  );
  const canDeleteGroup = useCallback(
    (group: OrganizationGroupSummary) =>
      derived.canCreateGroup && !group.isBuiltin,
    [derived.canCreateGroup],
  );
  const dialogs = useOrgManagerDialogs({
    canCreateGroup: derived.canCreateGroup,
    canImportRosterUser: derived.canImportRosterUser,
    mutating: dataState.mutating,
    setError: dataState.setError,
    setView: routeState.setView,
  });
  const contextMenuState = useOrgManagerContextMenu();
  const rosterActions = useOrgManagerRosterActions({
    authUserId: appData.auth.userId,
    canDisableRosterUsers: derived.canDisableRosterUsers,
    contextMenu: contextMenuState.contextMenu,
    directory: dataState.activeDirectory,
    openMiniApp: core.openMiniApp,
    selectUser: routeState.selectUser,
    selectedRosterUser: derived.selectedRosterUser,
  });
  const refreshers = useOrgManagerRefreshers(
    buildRefreshersParams(core, dialogs, rosterActions),
  );
  const rosterCatchingUp = useOrgManagerModelEffects({
    contextMenuState,
    core,
    refreshers,
    rosterActions,
  });
  const mutations = useOrgManagerMutations(
    buildMutationsParams({
      canDeleteGroup,
      core,
      dialogs,
      profileDisplayNames,
      refreshers,
    }),
  );
  const orgSwitcher = useOrgManagerChrome(core, contextMenuState);
  return buildOrgManagerModel({
    canDeleteGroup,
    contextMenuState,
    core,
    dialogs,
    loadMoreOrganizationHistory,
    mutations,
    orgSwitcher,
    profileDisplayNames,
    refreshers,
    rosterActions,
    rosterCatchingUp,
  });
}

export type OrgManagerModel = ReturnType<typeof useOrgManagerModel>;
