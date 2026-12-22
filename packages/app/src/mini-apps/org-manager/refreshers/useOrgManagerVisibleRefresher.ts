import type { Dispatch, SetStateAction } from "react";
import { useCallback } from "react";
import type { useOrgManagerRequestGuard } from "../hooks/useOrgManagerRequestGuard";
import {
  type OrgManagerVisibleRefreshInput,
  refreshOrgManagerVisibleData,
} from "../refresh";

interface OrgManagerVisibleRefresherInput
  extends Omit<
    OrgManagerVisibleRefreshInput,
    "getSelectedGroupId" | "getSelectedUserId" | "isCurrentRequest"
  > {
  beginRequest: ReturnType<typeof useOrgManagerRequestGuard>;
  selectedGroupIdRef: { current: string | null };
  selectedUserIdRef: { current: string | null };
  setError: Dispatch<SetStateAction<string | null>>;
  setLoading: Dispatch<SetStateAction<boolean>>;
}

export function useOrgManagerVisibleRefresher(
  input: OrgManagerVisibleRefresherInput,
): () => Promise<void> {
  const {
    beginRequest,
    refreshDataUsage,
    refreshDirectoryAndGroups,
    refreshGrants,
    refreshOrganizationPolicyHistory,
    refreshSelectedGroupContainers,
    refreshSelectedGroupDetails,
    refreshSelectedUserDetail,
    selectedGroupIdRef,
    selectedUserIdRef,
    setError,
    setLoading,
    view,
  } = input;

  return useCallback(async () => {
    const isCurrentRequest = beginRequest("refresh");
    setLoading(true);
    setError(null);
    try {
      await refreshOrgManagerVisibleData({
        getSelectedGroupId: () => selectedGroupIdRef.current,
        getSelectedUserId: () => selectedUserIdRef.current,
        isCurrentRequest,
        refreshDataUsage,
        refreshDirectoryAndGroups,
        refreshGrants,
        refreshOrganizationPolicyHistory,
        refreshSelectedGroupContainers,
        refreshSelectedGroupDetails,
        refreshSelectedUserDetail,
        view,
      });
    } finally {
      if (isCurrentRequest()) {
        setLoading(false);
      }
    }
  }, [
    beginRequest,
    refreshDataUsage,
    refreshDirectoryAndGroups,
    refreshGrants,
    refreshOrganizationPolicyHistory,
    refreshSelectedGroupContainers,
    refreshSelectedGroupDetails,
    refreshSelectedUserDetail,
    selectedGroupIdRef,
    selectedUserIdRef,
    setError,
    setLoading,
    view,
  ]);
}
