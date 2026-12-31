import type {
  OrganizationContainerGrants,
  OrganizationDataUsage,
  OrganizationDirectory,
  OrganizationGroupMembers,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
  OrganizationPolicyHistory,
  OrganizationUserDetail,
} from "@tearleads/client-sdk";
import type { Dispatch, SetStateAction } from "react";
import { useCallback } from "react";
import type { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import type { useOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import type { OrgManagerDialogsEvent } from "../model/orgManagerDialogsMachine";
import type { GroupDetailsEffectKey } from "../refresh";
import type { OrgManagerView } from "../routes";
import { useOrgManagerDataUsageRefresher } from "./useOrgManagerDataUsageRefresher";
import { useOrgManagerDirectoryRefresher } from "./useOrgManagerDirectoryRefresher";
import { useOrgManagerGrantsRefresher } from "./useOrgManagerGrantsRefresher";
import { useOrgManagerGroupDetailsRefresher } from "./useOrgManagerGroupDetailsRefresher";
import { useOrgManagerPolicyHistoryRefresher } from "./useOrgManagerPolicyHistoryRefresher";
import { useOrgManagerUserDetailRefresher } from "./useOrgManagerUserDetailRefresher";
import { useOrgManagerVisibleRefresher } from "./useOrgManagerVisibleRefresher";

type BeginRequest = ReturnType<typeof useOrgManagerRequestGuard>;

interface OrgManagerRefreshersParams {
  appData: ReturnType<typeof useTearleadsRuntime>;
  beginRequest: BeginRequest;
  canLoadAuthenticatedOrgData: boolean;
  clearRosterProfileEditRequest: () => void;
  closeOrganizationDetails: () => void;
  dataUsageRef: { current: OrganizationDataUsage | null };
  orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  scopeKey?: string | undefined;
  selectGroup: (groupId: string | null) => void;
  selectUser: (userId: string | null) => void;
  selectedGroupIdRef: { current: string | null };
  selectedGroupStateHashRef: { current: string | null };
  selectedUserIdRef: { current: string | null };
  skippedGroupDetailsEffectRef: { current: GroupDetailsEffectKey | null };
  setDataUsage: Dispatch<SetStateAction<OrganizationDataUsage | null>>;
  setDirectory: Dispatch<SetStateAction<OrganizationDirectory | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setGrants: Dispatch<SetStateAction<OrganizationContainerGrants | null>>;
  setGroupPolicyHistory: Dispatch<
    SetStateAction<OrganizationGroupPolicyHistory | null>
  >;
  setGroups: Dispatch<SetStateAction<ReadonlyArray<OrganizationGroupSummary>>>;
  markDataUsageSettled: () => void;
  markDirectorySettled: () => void;
  markGrantsSettled: () => void;
  markGroupDetailsSettled: (groupId: string | null) => void;
  markOrganizationPolicyHistorySettled: () => void;
  setLoading: Dispatch<SetStateAction<boolean>>;
  setLoadingUserDetail: Dispatch<SetStateAction<boolean>>;
  setMemberGroupId: Dispatch<SetStateAction<string | null>>;
  setMembers: Dispatch<SetStateAction<OrganizationGroupMembers | null>>;
  setOrganizationPolicyHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
  setReadModelCursor: Dispatch<SetStateAction<string | null>>;
  sendDialogEvent: Dispatch<OrgManagerDialogsEvent>;
  setUserDetail: Dispatch<SetStateAction<OrganizationUserDetail | null>>;
  view: OrgManagerView;
}

export function useOrgManagerRefreshers(params: OrgManagerRefreshersParams) {
  const { beginRequest } = params;
  const refreshSelectedGroupDetails =
    useOrgManagerGroupDetailsRefresher(params);
  const invalidateSelectedGroupDetails = useCallback(() => {
    beginRequest("groupDetails");
  }, [beginRequest]);
  const refreshDataUsage = useOrgManagerDataUsageRefresher(params);
  const { refreshDirectoryAndGroups, resetDirectoryState } =
    useOrgManagerDirectoryRefresher(params);
  const refreshGrants = useOrgManagerGrantsRefresher(params);
  const {
    hydrationStatus: organizationPolicyHistoryHydration,
    paintLocalOrganizationPolicyHistory,
    refreshOrganizationPolicyHistory,
  } = useOrgManagerPolicyHistoryRefresher(params);
  const refreshSelectedUserDetail = useOrgManagerUserDetailRefresher(params);
  const refreshOrgManager = useOrgManagerVisibleRefresher({
    ...params,
    refreshDataUsage,
    refreshDirectoryAndGroups,
    refreshGrants,
    refreshOrganizationPolicyHistory,
    refreshSelectedGroupDetails,
    refreshSelectedUserDetail,
  });

  return {
    invalidateSelectedGroupDetails,
    organizationPolicyHistoryHydration,
    paintLocalOrganizationPolicyHistory,
    refreshDataUsage,
    refreshDirectoryAndGroups,
    refreshGrants,
    refreshOrganizationPolicyHistory,
    refreshOrgManager,
    refreshSelectedGroupDetails,
    refreshSelectedUserDetail,
    resetDirectoryState,
  };
}
