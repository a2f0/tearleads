import type {
  OrganizationDirectory,
  OrganizationGroupMembers,
  OrganizationGroupMutationResult,
  UserIdentities,
} from "@tearleads/client-sdk";
import type { Dispatch, SetStateAction } from "react";
import { useCallback, useMemo } from "react";
import type { UserKeyCapabilities } from "../../../providers/engine/useUserKeyCapabilities";
import { useIdentityLinks } from "../../../providers/identity-links/useIdentityLinks";
import type { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import { runScopedOrgMutation } from "../hooks/runScopedOrgMutation";
import { ORG_MANAGER_LABELS } from "../labels";
import type { useOrgManagerRefreshers } from "../refreshers/useOrgManagerRefreshers";
import {
  addRosterUserToGroup,
  refreshAfterGroupMutation,
} from "./orgManagerMutationOperations";
import { resolveGroupIdentity } from "./resolveGroupIdentity";

type Refreshers = ReturnType<typeof useOrgManagerRefreshers>;

interface OrgManagerMembershipMutationsParams {
  readonly addUserId: string;
  readonly appData: ReturnType<typeof useTearleadsRuntime>;
  readonly directory: OrganizationDirectory | null;
  readonly invalidateSelectedGroupDetails: Refreshers["invalidateSelectedGroupDetails"];
  readonly isOperationActive: (organizationId: string) => boolean;
  readonly keyCapabilities: UserKeyCapabilities;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly memberGroupId: string | null;
  readonly members: OrganizationGroupMembers | null;
  readonly orgManagerActions: ReturnType<typeof useOrgManagerActions>;
  readonly refreshDirectoryAndGroups: Refreshers["refreshDirectoryAndGroups"];
  readonly refreshSelectedGroupDetails: Refreshers["refreshSelectedGroupDetails"];
  readonly selectedGroupId: string | null;
  readonly selectedGroupName: string | null;
  readonly selectedGroupIsAdminsGroup: boolean;
  readonly selectedGroupIsMembersGroup: boolean;
  readonly setAddUserId: Dispatch<SetStateAction<string>>;
  readonly setError: Dispatch<SetStateAction<string | null>>;
  readonly setMutating: Dispatch<SetStateAction<boolean>>;
}

/** What either mutation needs of the open group to change it and refresh. */
type GroupMutationScope = Pick<
  OrgManagerMembershipMutationsParams,
  | "directory"
  | "invalidateSelectedGroupDetails"
  | "isOperationActive"
  | "logError"
  | "orgManagerActions"
  | "refreshDirectoryAndGroups"
  | "refreshSelectedGroupDetails"
  | "selectedGroupId"
  | "selectedGroupName"
  | "setError"
  | "setMutating"
>;

type AddMemberInput = GroupMutationScope &
  Pick<
    OrgManagerMembershipMutationsParams,
    "addUserId" | "members" | "selectedGroupIsMembersGroup" | "setAddUserId"
  > & { readonly canSignAndEncrypt: boolean };

type RemoveMemberInput = GroupMutationScope &
  Pick<
    OrgManagerMembershipMutationsParams,
    "memberGroupId" | "selectedGroupIsAdminsGroup"
  > & { readonly canSign: boolean };

function useGroupMutationScope({
  directory,
  invalidateSelectedGroupDetails,
  isOperationActive,
  logError,
  orgManagerActions,
  refreshDirectoryAndGroups,
  refreshSelectedGroupDetails,
  selectedGroupId,
  selectedGroupName,
  setError,
  setMutating,
}: GroupMutationScope): GroupMutationScope {
  return useMemo(
    () => ({
      directory,
      invalidateSelectedGroupDetails,
      isOperationActive,
      logError,
      orgManagerActions,
      refreshDirectoryAndGroups,
      refreshSelectedGroupDetails,
      selectedGroupId,
      selectedGroupName,
      setError,
      setMutating,
    }),
    [
      directory,
      invalidateSelectedGroupDetails,
      isOperationActive,
      logError,
      orgManagerActions,
      refreshDirectoryAndGroups,
      refreshSelectedGroupDetails,
      selectedGroupId,
      selectedGroupName,
      setError,
      setMutating,
    ],
  );
}

/** Runs one membership change, then shows the group as it left it. */
async function mutateGroupMembers(
  scope: GroupMutationScope,
  operationOrganizationId: string,
  mutate: () => Promise<OrganizationGroupMutationResult | null>,
): Promise<void> {
  const { isOperationActive } = scope;
  await runScopedOrgMutation({
    isOperationActive,
    logError: scope.logError,
    operationOrganizationId,
    run: async () => {
      const mutationResult = await mutate();
      // Null when it changed nothing, or the operation went stale under it.
      if (mutationResult === null) return;
      await refreshAfterGroupMutation({
        invalidateSelectedGroupDetails: scope.invalidateSelectedGroupDetails,
        isOperationActive,
        mutationResult,
        operationOrganizationId,
        refreshDirectoryAndGroups: scope.refreshDirectoryAndGroups,
        refreshSelectedGroupDetails: scope.refreshSelectedGroupDetails,
      });
    },
    setError: scope.setError,
    setMutating: scope.setMutating,
  });
}

// Both mutations only check that the actor's keys are present before starting.
function signingReadiness({
  appData,
  keyCapabilities,
}: Pick<OrgManagerMembershipMutationsParams, "appData" | "keyCapabilities">) {
  const canSign = Boolean(appData.auth.userId && keyCapabilities.canSign);
  return { canSign, canSignAndEncrypt: canSign && keyCapabilities.canDecrypt };
}

async function addUserToSelectedGroup(
  params: AddMemberInput,
  identities: Pick<UserIdentities, "verifyLink" | "resolveVerified">,
): Promise<void> {
  const targetUserId = params.addUserId.trim();
  const directoryUser = params.directory?.users.find(
    (user) => user.userId === targetUserId,
  );
  if (
    !params.directory ||
    !params.members ||
    targetUserId.length === 0 ||
    !params.selectedGroupId ||
    !params.canSignAndEncrypt
  ) {
    return;
  }
  if (params.selectedGroupName === null) {
    params.setError(ORG_MANAGER_LABELS.groupNameUnavailable);
    return;
  }
  const selectedGroupId = params.selectedGroupId;
  const groupName = params.selectedGroupName;
  const operationOrganizationId = params.directory.organizationId;
  if (!params.isOperationActive(operationOrganizationId)) {
    return;
  }
  if (
    directoryUser?.status === "disabled" &&
    !params.selectedGroupIsMembersGroup
  ) {
    params.setError(ORG_MANAGER_LABELS.userNotFound);
    return;
  }

  await mutateGroupMembers(params, operationOrganizationId, async () => {
    // Active roster selections reach the SDK's authoritative admission.
    // Only an identity link can directly admit a new roster member.
    const candidate = await resolveGroupIdentity({
      directoryUser,
      value: targetUserId,
      ...identities,
    });
    if (!params.isOperationActive(operationOrganizationId)) return null;
    const candidateDirectoryUser = params.directory?.users.find(
      (user) => user.userId === candidate.userId,
    );
    if (
      candidateDirectoryUser?.status === "disabled" &&
      !params.selectedGroupIsMembersGroup
    ) {
      params.setError(ORG_MANAGER_LABELS.userNotFound);
      return null;
    }
    const mutationResult = await addRosterUserToGroup({
      groupId: selectedGroupId,
      groupName,
      isOperationActive: params.isOperationActive,
      operationOrganizationId,
      orgManagerActions: params.orgManagerActions,
      targetUserId: candidate.userId,
    });
    if (mutationResult) {
      params.setAddUserId("");
    }
    return mutationResult;
  });
}

async function removeUserFromSelectedGroup(
  params: RemoveMemberInput,
  removedUserId: string,
): Promise<void> {
  if (!params.selectedGroupId || !params.canSign || !params.directory) {
    return;
  }
  if (
    (params.selectedGroupIsAdminsGroup ||
      params.selectedGroupId === params.memberGroupId) &&
    params.directory.users.some(
      (user) =>
        user.userId === removedUserId && user.isPersonalOrganizationOwner,
    )
  ) {
    params.setError(ORG_MANAGER_LABELS.personalOrganizationOwnerProtection);
    return;
  }
  if (params.selectedGroupName === null) {
    params.setError(ORG_MANAGER_LABELS.groupNameUnavailable);
    return;
  }
  const selectedGroupId = params.selectedGroupId;
  const groupName = params.selectedGroupName;
  const operationOrganizationId = params.directory.organizationId;
  await mutateGroupMembers(params, operationOrganizationId, async () => {
    const mutationResult = await params.orgManagerActions.removeUserFromGroup(
      selectedGroupId,
      removedUserId,
      groupName,
    );
    return params.isOperationActive(operationOrganizationId)
      ? mutationResult
      : null;
  });
}

function useAddUserToSelectedGroup(
  scope: GroupMutationScope,
  params: OrgManagerMembershipMutationsParams,
) {
  const { verifyLink, resolveVerified } = useIdentityLinks();
  const { canSignAndEncrypt } = signingReadiness(params);
  const { addUserId, members, selectedGroupIsMembersGroup, setAddUserId } =
    params;
  return useCallback(
    () =>
      addUserToSelectedGroup(
        {
          ...scope,
          addUserId,
          canSignAndEncrypt,
          members,
          selectedGroupIsMembersGroup,
          setAddUserId,
        },
        { resolveVerified, verifyLink },
      ),
    [
      addUserId,
      canSignAndEncrypt,
      members,
      resolveVerified,
      scope,
      selectedGroupIsMembersGroup,
      setAddUserId,
      verifyLink,
    ],
  );
}

function useRemoveUserFromSelectedGroup(
  scope: GroupMutationScope,
  params: OrgManagerMembershipMutationsParams,
) {
  const { canSign } = signingReadiness(params);
  const { memberGroupId, selectedGroupIsAdminsGroup } = params;
  return useCallback(
    (removedUserId: string) =>
      removeUserFromSelectedGroup(
        { ...scope, canSign, memberGroupId, selectedGroupIsAdminsGroup },
        removedUserId,
      ),
    [canSign, memberGroupId, scope, selectedGroupIsAdminsGroup],
  );
}

export function useOrgManagerMembershipMutations(
  params: OrgManagerMembershipMutationsParams,
) {
  const scope = useGroupMutationScope(params);
  return {
    addUser: useAddUserToSelectedGroup(scope, params),
    removeMember: useRemoveUserFromSelectedGroup(scope, params),
  };
}
