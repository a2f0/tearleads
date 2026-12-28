import type {
  OrganizationContainerGrants,
  OrganizationDataUsage,
  OrganizationDirectory,
  OrganizationDirectoryAndGroups,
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
import { ORG_MANAGER_LABELS } from "../labels";
import type { OrgManagerDialogsEvent } from "../model/orgManagerDialogsMachine";
import {
  beginManagedLoading,
  clearErrorIfRequested,
  type DirectoryRefreshOptions,
  type DirectoryRefreshResult,
  directoryLoadOptions,
  type GroupDetailsEffectKey,
  getRefreshBehavior,
  loadAfterOptionalMutation,
  type RefreshBehaviorOptions,
  runScopedRefresher,
  setUnknownError,
} from "../refresh";
import {
  type OrgManagerView,
  resolveOrgManagerSelectedGroupId,
  resolveOrgManagerSelectedUserId,
} from "../routes";
import { useOrgManagerDataUsageRefresher } from "./useOrgManagerDataUsageRefresher";
import { useOrgManagerGroupDetailsRefresher } from "./useOrgManagerGroupDetailsRefresher";
import { useOrgManagerPolicyHistoryRefresher } from "./useOrgManagerPolicyHistoryRefresher";
import { useOrgManagerUserDetailRefresher } from "./useOrgManagerUserDetailRefresher";
import { useOrgManagerVisibleRefresher } from "./useOrgManagerVisibleRefresher";

type BeginRequest = ReturnType<typeof useOrgManagerRequestGuard>;

type LocalDirectoryLoadStep =
  | { readonly kind: "continue" }
  | { readonly kind: "done"; readonly result: DirectoryRefreshResult };

async function loadLocalDirectoryStep(input: {
  readonly apply: (
    value: OrganizationDirectoryAndGroups,
  ) => DirectoryRefreshResult;
  readonly isCurrentRequest: () => boolean;
  readonly localOnly: boolean;
  readonly load: () => Promise<OrganizationDirectoryAndGroups | null>;
  readonly onMissing: () => void;
}): Promise<LocalDirectoryLoadStep> {
  const localDirectoryState = await input.load();
  if (!input.isCurrentRequest()) {
    return { kind: "done", result: { didLoad: false, groupId: null } };
  }
  if (!localDirectoryState) {
    if (!input.localOnly) {
      return { kind: "continue" };
    }
    input.onMissing();
    return { kind: "done", result: { didLoad: false, groupId: null } };
  }

  const result = input.apply(localDirectoryState);
  return input.localOnly ? { kind: "done", result } : { kind: "continue" };
}

/**
 * A null reconcile is either a transient decline (offline, database not
 * ready) or an authoritative denial that purged the projection. Reread the
 * durable local projection to tell them apart: retained rows are
 * last-known-good and must stay painted; absence is authoritative.
 */
async function resolveDeclinedReconcile(input: {
  readonly apply: (
    value: OrganizationDirectoryAndGroups,
  ) => DirectoryRefreshResult;
  readonly isCurrentRequest: () => boolean;
  readonly load: () => Promise<OrganizationDirectoryAndGroups | null>;
  readonly onPurged: () => void;
}): Promise<DirectoryRefreshResult> {
  const retainedDirectoryState = await input.load();
  if (!input.isCurrentRequest()) {
    return { didLoad: false, groupId: null };
  }
  if (retainedDirectoryState) {
    return input.apply(retainedDirectoryState);
  }
  input.onPurged();
  return { didLoad: false, groupId: null };
}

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

function hasOrganizationSession(
  organizationId: string | null,
  isAuthenticated: boolean,
): boolean {
  return Boolean(organizationId) && isAuthenticated;
}

// biome-ignore lint/complexity/noExcessiveLinesPerFunction: Colocates the org-manager data load/refresh callbacks that share setters and ordering.
export function useOrgManagerRefreshers(params: OrgManagerRefreshersParams) {
  const {
    appData,
    beginRequest,
    canLoadAuthenticatedOrgData,
    clearRosterProfileEditRequest,
    closeOrganizationDetails,
    dataUsageRef,
    orgManagerActions,
    scopeKey,
    selectGroup,
    selectUser,
    selectedGroupIdRef,
    selectedGroupStateHashRef,
    selectedUserIdRef,
    skippedGroupDetailsEffectRef,
    setDataUsage,
    setDirectory,
    setError,
    setGrants,
    setGroupPolicyHistory,
    setGroups,
    markDataUsageSettled,
    markDirectorySettled,
    markGrantsSettled,
    markGroupDetailsSettled,
    markOrganizationPolicyHistorySettled,
    setLoading,
    setLoadingUserDetail,
    setMemberGroupId,
    setMembers,
    setOrganizationPolicyHistory,
    setReadModelCursor,
    sendDialogEvent,
    setUserDetail,
    view,
  } = params;

  const refreshSelectedGroupDetails = useOrgManagerGroupDetailsRefresher({
    markGroupDetailsSettled,
    appData,
    beginRequest,
    orgManagerActions,
    setError,
    setGroupPolicyHistory,
    setMembers,
  });
  const invalidateSelectedGroupDetails = useCallback(() => {
    beginRequest("groupDetails");
  }, [beginRequest]);
  const refreshDataUsage = useOrgManagerDataUsageRefresher({
    markDataUsageSettled,
    appData,
    beginRequest,
    canLoadAuthenticatedOrgData,
    dataUsageRef,
    orgManagerActions,
    setDataUsage,
    setError,
    setLoading,
  });

  const resetDirectoryState = useCallback(() => {
    setDirectory(null);
    setGroups([]);
    setMemberGroupId(null);
    setMembers(null);
    setGroupPolicyHistory(null);
    setReadModelCursor(null);
    setUserDetail(null);
    sendDialogEvent({ type: "reset" });
    clearRosterProfileEditRequest();
  }, [
    clearRosterProfileEditRequest,
    sendDialogEvent,
    setDirectory,
    setGroupPolicyHistory,
    setGroups,
    setMemberGroupId,
    setMembers,
    setReadModelCursor,
    setUserDetail,
  ]);

  const { isAuthenticated, organizationId } = appData.auth;
  const loadDirectoryAndGroups = useCallback(
    async (
      isCurrentRequest: () => boolean,
      options: ReturnType<typeof directoryLoadOptions> = {},
    ): Promise<DirectoryRefreshResult> => {
      if (!hasOrganizationSession(organizationId, isAuthenticated)) {
        if (isCurrentRequest()) {
          resetDirectoryState();
        }
        return { didLoad: false, groupId: null };
      }

      const applyDirectoryAndGroups = (
        nextDirectoryState: NonNullable<
          Awaited<ReturnType<typeof orgManagerActions.loadDirectoryAndGroups>>
        >,
      ): DirectoryRefreshResult => {
        setDirectory(nextDirectoryState.directory);
        setGroups(nextDirectoryState.groups);
        setMemberGroupId(nextDirectoryState.memberGroupId);
        setReadModelCursor(nextDirectoryState.readModelCursor);
        const currentSelectedGroupId = selectedGroupIdRef.current;
        const nextSelectedGroupId = resolveOrgManagerSelectedGroupId(
          currentSelectedGroupId,
          nextDirectoryState.groups,
        );
        const nextSelectedGroupStateHash =
          nextDirectoryState.groups.find(
            (group) => group.groupId === nextSelectedGroupId,
          )?.currentState?.stateHash ?? null;
        if (
          options.skipNextGroupDetailsEffect &&
          (nextSelectedGroupId !== currentSelectedGroupId ||
            nextSelectedGroupStateHash !== selectedGroupStateHashRef.current)
        ) {
          skippedGroupDetailsEffectRef.current = {
            groupId: nextSelectedGroupId,
            stateHash: nextSelectedGroupStateHash,
          };
        }
        selectedGroupStateHashRef.current = nextSelectedGroupStateHash;
        if (nextSelectedGroupId !== currentSelectedGroupId) {
          selectGroup(nextSelectedGroupId);
        }
        // Closed here, so that a refresh does not go on to read a user that
        // this load found gone.
        if (
          selectedUserIdRef.current !== null &&
          resolveOrgManagerSelectedUserId(
            selectedUserIdRef.current,
            nextDirectoryState.directory.users,
          ) === null
        ) {
          selectUser(null);
        }
        return {
          didLoad: true,
          directory: nextDirectoryState.directory,
          groupId: nextSelectedGroupId,
          groups: nextDirectoryState.groups,
        };
      };

      if (!options.afterMutation) {
        const localStep = await loadLocalDirectoryStep({
          apply: applyDirectoryAndGroups,
          isCurrentRequest,
          load: orgManagerActions.loadLocalDirectoryAndGroups,
          localOnly: options.localOnly ?? false,
          onMissing: () => {
            // A missing local projection on a local-only pass means the
            // organization has not synced yet, not that loading failed; the
            // background feed reconcile paints it once the snapshot lands.
            resetDirectoryState();
          },
        });
        if (localStep.kind === "done") {
          return localStep.result;
        }
      }

      const nextDirectoryState = await loadAfterOptionalMutation(
        orgManagerActions,
        options,
      );
      if (!isCurrentRequest()) {
        return { didLoad: false, groupId: null };
      }
      if (nextDirectoryState) {
        return applyDirectoryAndGroups(nextDirectoryState);
      }

      return resolveDeclinedReconcile({
        apply: applyDirectoryAndGroups,
        isCurrentRequest,
        load: orgManagerActions.loadLocalDirectoryAndGroups,
        onPurged: () => {
          resetDirectoryState();
          closeOrganizationDetails();
          setError(ORG_MANAGER_LABELS.failedLoadDirectoryGroups);
        },
      });
    },
    [
      closeOrganizationDetails,
      isAuthenticated,
      organizationId,
      orgManagerActions,
      resetDirectoryState,
      selectGroup,
      selectUser,
      selectedGroupIdRef,
      selectedGroupStateHashRef,
      selectedUserIdRef,
      setDirectory,
      setError,
      setGroups,
      setMemberGroupId,
      setReadModelCursor,
      skippedGroupDetailsEffectRef,
    ],
  );

  const refreshDirectoryAndGroups = useCallback(
    async (
      options: DirectoryRefreshOptions = {},
    ): Promise<DirectoryRefreshResult> => {
      const isCurrentRequest = beginRequest("directory");
      const { shouldClearError, shouldManageLoading } =
        getRefreshBehavior(options);
      const releaseLoading = beginManagedLoading(
        beginRequest,
        setLoading,
        "directory",
        shouldManageLoading,
      );
      clearErrorIfRequested(shouldClearError, setError);

      try {
        return await loadDirectoryAndGroups(
          isCurrentRequest,
          directoryLoadOptions(options),
        );
      } catch (nextError) {
        if (isCurrentRequest()) {
          setUnknownError(setError, nextError);
        }
        return { didLoad: false, groupId: selectedGroupIdRef.current };
      } finally {
        if (isCurrentRequest()) {
          releaseLoading();
          // Settled means "this scope has been looked at", whatever the pass
          // produced: from here on an empty projection is a real answer.
          markDirectorySettled();
        }
      }
    },
    [
      beginRequest,
      loadDirectoryAndGroups,
      markDirectorySettled,
      selectedGroupIdRef,
      setError,
      setLoading,
    ],
  );

  const refreshGrants = useCallback(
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

  const {
    hydrationStatus: organizationPolicyHistoryHydration,
    paintLocalOrganizationPolicyHistory,
    refreshOrganizationPolicyHistory,
  } = useOrgManagerPolicyHistoryRefresher({
    appData,
    beginRequest,
    canLoadAuthenticatedOrgData,
    markOrganizationPolicyHistorySettled,
    orgManagerActions,
    scopeKey,
    setError,
    setLoading,
    setOrganizationPolicyHistory,
  });

  const refreshSelectedUserDetail = useOrgManagerUserDetailRefresher({
    beginRequest,
    canLoadAuthenticatedOrgData,
    orgManagerActions,
    setError,
    setLoadingUserDetail,
    setUserDetail,
  });

  const refreshOrgManager = useOrgManagerVisibleRefresher({
    beginRequest,
    refreshDataUsage,
    refreshDirectoryAndGroups,
    refreshGrants,
    refreshOrganizationPolicyHistory,
    refreshSelectedGroupDetails,
    refreshSelectedUserDetail,
    selectedGroupIdRef,
    selectedUserIdRef,
    setError,
    setLoading,
    view,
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
