import type {
  OrganizationDirectory,
  OrganizationDirectoryAndGroups,
  OrganizationGroupMembers,
  OrganizationGroupPolicyHistory,
  OrganizationGroupSummary,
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
  setUnknownError,
} from "../refresh";
import {
  resolveOrgManagerSelectedGroupId,
  resolveOrgManagerSelectedUserId,
} from "../routes";

type BeginRequest = ReturnType<typeof useOrgManagerRequestGuard>;

export interface OrgManagerDirectoryRefresherInput {
  readonly appData: ReturnType<typeof useTearleadsRuntime>;
  readonly beginRequest: BeginRequest;
  readonly clearRosterProfileEditRequest: () => void;
  readonly closeOrganizationDetails: () => void;
  readonly markDirectorySettled: () => void;
  readonly orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  readonly selectGroup: (groupId: string | null) => void;
  readonly selectUser: (userId: string | null) => void;
  readonly selectedGroupIdRef: { current: string | null };
  readonly selectedGroupStateHashRef: { current: string | null };
  readonly selectedUserIdRef: { current: string | null };
  readonly sendDialogEvent: Dispatch<OrgManagerDialogsEvent>;
  readonly setDirectory: Dispatch<SetStateAction<OrganizationDirectory | null>>;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly setGroupPolicyHistory: Dispatch<
    SetStateAction<OrganizationGroupPolicyHistory | null>
  >;
  readonly setGroups: Dispatch<
    SetStateAction<ReadonlyArray<OrganizationGroupSummary>>
  >;
  readonly setLoading: Dispatch<SetStateAction<boolean>>;
  readonly setMemberGroupId: Dispatch<SetStateAction<string | null>>;
  readonly setMembers: Dispatch<
    SetStateAction<OrganizationGroupMembers | null>
  >;
  readonly setReadModelCursor: Dispatch<SetStateAction<string | null>>;
  readonly setUserDetail: Dispatch<
    SetStateAction<OrganizationUserDetail | null>
  >;
  readonly skippedGroupDetailsEffectRef: {
    current: GroupDetailsEffectKey | null;
  };
}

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

function hasOrganizationSession(
  organizationId: string | null,
  isAuthenticated: boolean,
): boolean {
  return Boolean(organizationId) && isAuthenticated;
}

function applyDirectorySnapshot(
  input: Pick<
    OrgManagerDirectoryRefresherInput,
    | "selectGroup"
    | "selectUser"
    | "selectedGroupIdRef"
    | "selectedGroupStateHashRef"
    | "selectedUserIdRef"
    | "setDirectory"
    | "setGroups"
    | "setMemberGroupId"
    | "setReadModelCursor"
    | "skippedGroupDetailsEffectRef"
  >,
  nextDirectoryState: OrganizationDirectoryAndGroups,
  skipNextGroupDetailsEffect: boolean,
): DirectoryRefreshResult {
  input.setDirectory(nextDirectoryState.directory);
  input.setGroups(nextDirectoryState.groups);
  input.setMemberGroupId(nextDirectoryState.memberGroupId);
  input.setReadModelCursor(nextDirectoryState.readModelCursor);
  const currentSelectedGroupId = input.selectedGroupIdRef.current;
  const nextSelectedGroupId = resolveOrgManagerSelectedGroupId(
    currentSelectedGroupId,
    nextDirectoryState.groups,
  );
  const nextSelectedGroupStateHash =
    nextDirectoryState.groups.find(
      (group) => group.groupId === nextSelectedGroupId,
    )?.currentState?.stateHash ?? null;
  if (
    skipNextGroupDetailsEffect &&
    (nextSelectedGroupId !== currentSelectedGroupId ||
      nextSelectedGroupStateHash !== input.selectedGroupStateHashRef.current)
  ) {
    input.skippedGroupDetailsEffectRef.current = {
      groupId: nextSelectedGroupId,
      stateHash: nextSelectedGroupStateHash,
    };
  }
  input.selectedGroupStateHashRef.current = nextSelectedGroupStateHash;
  if (nextSelectedGroupId !== currentSelectedGroupId) {
    input.selectGroup(nextSelectedGroupId);
  }
  // Closed here, so that a refresh does not go on to read a user that
  // this load found gone.
  if (
    input.selectedUserIdRef.current !== null &&
    resolveOrgManagerSelectedUserId(
      input.selectedUserIdRef.current,
      nextDirectoryState.directory.users,
    ) === null
  ) {
    input.selectUser(null);
  }
  return {
    didLoad: true,
    directory: nextDirectoryState.directory,
    groupId: nextSelectedGroupId,
    groups: nextDirectoryState.groups,
  };
}

async function executeDirectoryLoad(input: {
  readonly apply: (
    value: OrganizationDirectoryAndGroups,
  ) => DirectoryRefreshResult;
  readonly closeOrganizationDetails: () => void;
  readonly isAuthenticated: boolean;
  readonly isCurrentRequest: () => boolean;
  readonly options: ReturnType<typeof directoryLoadOptions>;
  readonly organizationId: string | null;
  readonly orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  readonly resetDirectoryState: () => void;
  readonly setError: Dispatch<SetStateAction<string | null>>;
}): Promise<DirectoryRefreshResult> {
  if (!hasOrganizationSession(input.organizationId, input.isAuthenticated)) {
    if (input.isCurrentRequest()) {
      input.resetDirectoryState();
    }
    return { didLoad: false, groupId: null };
  }

  if (!input.options.afterMutation) {
    const localStep = await loadLocalDirectoryStep({
      apply: input.apply,
      isCurrentRequest: input.isCurrentRequest,
      load: input.orgManagerActions.loadLocalDirectoryAndGroups,
      localOnly: input.options.localOnly ?? false,
      onMissing: () => {
        // A missing local projection on a local-only pass means the
        // organization has not synced yet, not that loading failed; the
        // background feed reconcile paints it once the snapshot lands.
        input.resetDirectoryState();
      },
    });
    if (localStep.kind === "done") {
      return localStep.result;
    }
  }

  const nextDirectoryState = await loadAfterOptionalMutation(
    input.orgManagerActions,
    input.options,
  );
  if (!input.isCurrentRequest()) {
    return { didLoad: false, groupId: null };
  }
  if (nextDirectoryState) {
    return input.apply(nextDirectoryState);
  }

  return resolveDeclinedReconcile({
    apply: input.apply,
    isCurrentRequest: input.isCurrentRequest,
    load: input.orgManagerActions.loadLocalDirectoryAndGroups,
    onPurged: () => {
      input.resetDirectoryState();
      input.closeOrganizationDetails();
      input.setError(ORG_MANAGER_LABELS.failedLoadDirectoryGroups);
    },
  });
}

function useResetDirectoryState(
  input: Pick<
    OrgManagerDirectoryRefresherInput,
    | "clearRosterProfileEditRequest"
    | "sendDialogEvent"
    | "setDirectory"
    | "setGroupPolicyHistory"
    | "setGroups"
    | "setMemberGroupId"
    | "setMembers"
    | "setReadModelCursor"
    | "setUserDetail"
  >,
) {
  const {
    clearRosterProfileEditRequest,
    sendDialogEvent,
    setDirectory,
    setGroupPolicyHistory,
    setGroups,
    setMemberGroupId,
    setMembers,
    setReadModelCursor,
    setUserDetail,
  } = input;
  return useCallback(() => {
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
}

function useLoadDirectoryAndGroups(
  input: OrgManagerDirectoryRefresherInput,
  resetDirectoryState: () => void,
) {
  const {
    appData,
    closeOrganizationDetails,
    orgManagerActions,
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
  } = input;
  const { isAuthenticated, organizationId } = appData.auth;
  return useCallback(
    (
      isCurrentRequest: () => boolean,
      options: ReturnType<typeof directoryLoadOptions> = {},
    ) =>
      executeDirectoryLoad({
        apply: (nextDirectoryState) =>
          applyDirectorySnapshot(
            {
              selectGroup,
              selectUser,
              selectedGroupIdRef,
              selectedGroupStateHashRef,
              selectedUserIdRef,
              setDirectory,
              setGroups,
              setMemberGroupId,
              setReadModelCursor,
              skippedGroupDetailsEffectRef,
            },
            nextDirectoryState,
            Boolean(options.skipNextGroupDetailsEffect),
          ),
        closeOrganizationDetails,
        isAuthenticated,
        isCurrentRequest,
        options,
        organizationId,
        orgManagerActions,
        resetDirectoryState,
        setError,
      }),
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
}

export function useOrgManagerDirectoryRefresher(
  input: OrgManagerDirectoryRefresherInput,
) {
  const {
    beginRequest,
    markDirectorySettled,
    selectedGroupIdRef,
    setError,
    setLoading,
  } = input;
  const resetDirectoryState = useResetDirectoryState(input);
  const loadDirectoryAndGroups = useLoadDirectoryAndGroups(
    input,
    resetDirectoryState,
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

  return { refreshDirectoryAndGroups, resetDirectoryState };
}
