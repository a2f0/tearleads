import type {
  OrganizationContainerGrants,
  OrganizationDataUsage,
  OrganizationPolicyHistory,
} from "@tearleads/client-sdk";
import type { Dispatch, SetStateAction } from "react";
import { useCallback } from "react";
import { ORG_MANAGER_LABELS } from "../labels";
import {
  type RefreshBehaviorOptions,
  runScopedRefresher,
  setUnknownError,
} from "../refresh";
import type { OrgManagerView } from "../routes";
import { useOrgManagerDataUsageRefresher } from "./useOrgManagerDataUsageRefresher";
import {
  type OrgManagerDirectoryRefresherParams,
  useOrgManagerDirectoryRefresher,
} from "./useOrgManagerDirectoryRefresher";
import { useOrgManagerGroupDetailsRefresher } from "./useOrgManagerGroupDetailsRefresher";
import { useOrgManagerPolicyHistoryRefresher } from "./useOrgManagerPolicyHistoryRefresher";
import { useOrgManagerUserDetailRefresher } from "./useOrgManagerUserDetailRefresher";
import { useOrgManagerVisibleRefresher } from "./useOrgManagerVisibleRefresher";

interface OrgManagerRefreshersParams
  extends OrgManagerDirectoryRefresherParams {
  canLoadAuthenticatedOrgData: boolean;
  dataUsageRef: { current: OrganizationDataUsage | null };
  markDataUsageSettled: () => void;
  markGrantsSettled: () => void;
  markGroupDetailsSettled: (groupId: string | null) => void;
  markOrganizationPolicyHistorySettled: () => void;
  scopeKey?: string | undefined;
  setDataUsage: Dispatch<SetStateAction<OrganizationDataUsage | null>>;
  setGrants: Dispatch<SetStateAction<OrganizationContainerGrants | null>>;
  setLoadingUserDetail: Dispatch<SetStateAction<boolean>>;
  setOrganizationPolicyHistory: Dispatch<
    SetStateAction<OrganizationPolicyHistory | null>
  >;
  view: OrgManagerView;
}

function useOrgManagerGrantsRefresher(params: OrgManagerRefreshersParams) {
  const {
    beginRequest,
    canLoadAuthenticatedOrgData,
    markGrantsSettled,
    orgManagerActions,
    setError,
    setGrants,
    setLoading,
  } = params;

  return useCallback(
    (options: RefreshBehaviorOptions = {}) =>
      runScopedRefresher({
        apply: (nextGrants) => {
          if (nextGrants === null) {
            setGrants(null);
            setError(ORG_MANAGER_LABELS.failedLoadGrants);
            return;
          }

          setGrants(nextGrants);
        },
        beginRequest,
        load: canLoadAuthenticatedOrgData ? orgManagerActions.loadGrants : null,
        onError: (nextError) => {
          setGrants(null);
          setUnknownError(setError, nextError);
        },
        onSettled: markGrantsSettled,
        onUnavailable: () => setGrants(null),
        options,
        requestKind: "grants",
        setError,
        setLoading,
      }),
    [
      canLoadAuthenticatedOrgData,
      beginRequest,
      markGrantsSettled,
      orgManagerActions,
      setError,
      setGrants,
      setLoading,
    ],
  );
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
