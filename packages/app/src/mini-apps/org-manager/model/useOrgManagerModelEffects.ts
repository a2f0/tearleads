import type { useOrgManagerContextMenu } from "../context-menu/OrgManagerContextMenu";
import { useEnsureRosterProfileDocument } from "../hooks/useEnsureRosterProfileDocument";
import type { useOrgManagerRosterActions } from "../hooks/useOrgManagerRosterActions";
import { useOrgManagerDetailRefreshEffects } from "../organization/useOrgManagerDetailRefreshEffects";
import { useOrgManagerDirectorySync } from "../organization/useOrgManagerDirectorySync";
import { useOrgManagerScopeReset } from "../organization/useOrgManagerScopeReset";
import { useOrgManagerViewRefreshEffects } from "../organization/useOrgManagerViewRefreshEffects";
import type { useOrgManagerRefreshers } from "../refreshers/useOrgManagerRefreshers";
import type { OrgManagerCoreState } from "./useOrgManagerCoreState";

interface OrgManagerModelEffectsInput {
  readonly contextMenuState: ReturnType<typeof useOrgManagerContextMenu>;
  readonly core: OrgManagerCoreState;
  readonly refreshers: ReturnType<typeof useOrgManagerRefreshers>;
  readonly rosterActions: ReturnType<typeof useOrgManagerRosterActions>;
}

export function useOrgManagerModelEffects({
  contextMenuState,
  core,
  refreshers,
  rosterActions,
}: OrgManagerModelEffectsInput): boolean {
  const { dataState, derived, routeState } = core;
  const scopeKey = core.orgManagerScopeKey;
  const online = core.appData.state.online;

  // Scope reset must register before refresh effects so stale state clears first.
  useOrgManagerScopeReset({
    ...dataState,
    closeContextMenu: contextMenuState.closeContextMenu,
    closeOrganizationDetails: routeState.closeOrganizationDetails,
    organizationId: core.organizationId,
    resetDirectoryState: refreshers.resetDirectoryState,
    scopeKey,
  });
  useOrgManagerViewRefreshEffects({
    ...refreshers,
    enabled: core.canLoadAuthenticatedOrgData,
    online,
    readModelCursor: dataState.readModelCursor,
    scopeKey,
    view: core.view,
  });
  const rosterCatchingUp = useOrgManagerDirectorySync({
    canLoadAuthenticatedOrgData: core.canLoadAuthenticatedOrgData,
    mutating: dataState.mutating,
    online,
    organizationId: core.organizationId,
    refreshDirectoryAndGroups: refreshers.refreshDirectoryAndGroups,
    scopeKey,
    tearleads: core.tearleads,
  });
  useOrgManagerDetailRefreshEffects({
    ...refreshers,
    directory: dataState.activeDirectory,
    readModelCursor: dataState.readModelCursor,
    selectedGroupAvailable:
      routeState.selectedGroupId === null || derived.selectedGroup !== null,
    selectedGroupId: routeState.selectedGroupId,
    selectedGroupStateHash:
      derived.selectedGroup?.currentState?.stateHash ?? null,
    selectedUserId: core.openUserId,
    skippedGroupDetailsEffectRef: core.skippedGroupDetailsEffectRef,
    view: core.view,
  });
  useEnsureRosterProfileDocument({
    ...dataState,
    appData: core.appData,
    canLoadAuthenticatedOrgData: core.canLoadAuthenticatedOrgData,
    canUpdateSelectedRosterEntry: rosterActions.canUpdateSelectedRosterEntry,
    domainScope: core.appData.state.domainScope,
    orgManagerActions: core.orgManagerActions,
    scopeKey,
    selectedRosterUser: derived.selectedRosterUser,
    selectedUserIdRef: routeState.selectedUserIdRef,
  });

  return rosterCatchingUp;
}
