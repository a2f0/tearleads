import { useCompactRoutedMode } from "@tearleads/windowing";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { useRef, useState } from "react";
import { useUserKeyCapabilities } from "../../../providers/engine/useUserKeyCapabilities";
import {
  useTearleads,
  useTearleadsRuntime,
} from "../../../providers/sdk/TearleadsProvider";
import { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import { useMiniAppBusActions } from "../../shared/bus/bus";
import { useOrgManagerScopedDataUsage } from "../billing/useOrgManagerScopedDataUsage";
import { deriveOrgManagerState } from "../deriveOrgManagerState";
import {
  getOrgManagerDataUsageScopeKey,
  getOrgManagerStateScopeKey,
} from "../hooks/orgManagerStateScope";
import { useOrgManagerPendingState } from "../hooks/useOrgManagerPendingState";
import { useOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import { useOrgManagerRoute } from "../hooks/useOrgManagerRoute";
import type { GroupDetailsEffectKey } from "../refresh";
import type { OrgManagerView } from "../routes";
import { useOrgManagerDataState } from "./useOrgManagerDataState";

function deriveCoreState(input: {
  readonly appData: ReturnType<typeof useTearleadsRuntime>;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly dataState: ReturnType<typeof useOrgManagerDataState>;
  readonly dataUsage: ReturnType<
    typeof useOrgManagerScopedDataUsage
  >["dataUsage"];
  readonly databaseReady: boolean;
  readonly keyCapabilities: ReturnType<typeof useUserKeyCapabilities>;
  readonly organizationId: string | null;
  readonly routeState: ReturnType<typeof useOrgManagerRoute>;
}) {
  const { dataState, routeState } = input;
  return deriveOrgManagerState({
    activeDirectory: dataState.activeDirectory,
    activeGroups: dataState.activeGroups,
    canLoadAuthenticatedOrgData: input.canLoadAuthenticatedOrgData,
    dataUsage: input.dataUsage,
    databaseReady: input.databaseReady,
    grants: dataState.grants,
    groupPolicyHistory: dataState.groupPolicyHistory,
    keyCapabilities: input.keyCapabilities,
    memberGroupId: dataState.memberGroupId,
    members: dataState.members,
    organizationId: input.organizationId,
    organizationPolicyHistory: dataState.organizationPolicyHistory,
    selectedGrantRef: routeState.selectedGrantRef,
    selectedGroupId: routeState.selectedGroupId,
    selectedUserId: routeState.selectedUserId,
    userDetail: dataState.userDetail,
    userId: input.appData.auth.userId,
  });
}

export interface OrgManagerCoreState {
  readonly addUserId: string;
  readonly appData: ReturnType<typeof useTearleadsRuntime>;
  readonly beginRequest: ReturnType<typeof useOrgManagerRequestGuard>;
  readonly canLoadAuthenticatedOrgData: boolean;
  readonly dataState: ReturnType<typeof useOrgManagerDataState>;
  readonly databaseReady: boolean;
  readonly derived: ReturnType<typeof deriveOrgManagerState>;
  readonly keyCapabilities: ReturnType<typeof useUserKeyCapabilities>;
  readonly openMiniApp: ReturnType<typeof useMiniAppBusActions>["openMiniApp"];
  readonly openUserId: string | null;
  readonly orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  readonly orgManagerScopeKey: string;
  readonly organizationId: string | null;
  readonly pendingState: ReturnType<typeof useOrgManagerPendingState>;
  readonly routeState: ReturnType<typeof useOrgManagerRoute>;
  readonly scopedDataUsage: ReturnType<typeof useOrgManagerScopedDataUsage>;
  readonly selectedGroupStateHashRef: RefObject<string | null>;
  readonly setAddUserId: Dispatch<SetStateAction<string>>;
  readonly showCompactMenu: boolean;
  readonly skippedGroupDetailsEffectRef: RefObject<GroupDetailsEffectKey | null>;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly view: OrgManagerView;
}

export function useOrgManagerCoreState(): OrgManagerCoreState {
  const appData = useTearleadsRuntime();
  const tearleads = useTearleads();
  const orgManagerActions = useOrgManagerActions();
  const { openMiniApp } = useMiniAppBusActions();
  const keyCapabilities = useUserKeyCapabilities(appData);
  const organizationId = appData.auth.organizationId;
  const dataState = useOrgManagerDataState(organizationId, appData.auth.userId);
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
  const scopedDataUsage = useOrgManagerScopedDataUsage(
    getOrgManagerDataUsageScopeKey(appData),
  );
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
  const derived = deriveCoreState({
    appData,
    canLoadAuthenticatedOrgData,
    dataState,
    dataUsage: scopedDataUsage.dataUsage,
    databaseReady,
    keyCapabilities,
    organizationId,
    routeState,
  });
  // A link can name a user the roster has not loaded, or does not have.
  const openUserId = derived.selectedRosterUser?.userId ?? null;
  const selectedGroupStateHashRef = useRef<string | null>(null);
  selectedGroupStateHashRef.current =
    derived.selectedGroup?.currentState?.stateHash ?? null;

  return {
    addUserId,
    appData,
    beginRequest,
    canLoadAuthenticatedOrgData,
    dataState,
    databaseReady,
    derived,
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
