import type {
  OrganizationDirectory,
  OrganizationGroupMembers,
  UserIdentities,
} from "@tearleads/client-sdk";
import type { Dispatch, SetStateAction } from "react";
import { useCallback } from "react";
import { useIdentityLinks } from "../../../providers/identity-links/useIdentityLinks";
import type { useTearleadsRuntime } from "../../../providers/sdk/TearleadsProvider";
import type { useOrgManagerActions } from "../../../stores/org-manager/OrgManagerProvider";
import { deriveOrgManagerCryptoCapabilities } from "../deriveOrgManagerState";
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

type AddMemberInput = Pick<
  OrgManagerMembershipMutationsParams,
  | "addUserId"
  | "directory"
  | "invalidateSelectedGroupDetails"
  | "isOperationActive"
  | "logError"
  | "members"
  | "orgManagerActions"
  | "refreshDirectoryAndGroups"
  | "refreshSelectedGroupDetails"
  | "selectedGroupId"
  | "selectedGroupIsMembersGroup"
  | "selectedGroupName"
  | "setAddUserId"
  | "setError"
  | "setMutating"
> & { readonly canSignAndEncrypt: boolean };

type RemoveMemberInput = Pick<
  OrgManagerMembershipMutationsParams,
  | "directory"
  | "invalidateSelectedGroupDetails"
  | "isOperationActive"
  | "logError"
  | "memberGroupId"
  | "orgManagerActions"
  | "refreshDirectoryAndGroups"
  | "refreshSelectedGroupDetails"
  | "selectedGroupId"
  | "selectedGroupIsAdminsGroup"
  | "selectedGroupName"
  | "setError"
  | "setMutating"
> & { readonly canSign: boolean };

// Both mutations only check that the actor's keys are present before starting.
function signingReadiness(
  appData: OrgManagerMembershipMutationsParams["appData"],
) {
  const capabilities = deriveOrgManagerCryptoCapabilities(appData.crypto);
  const canSign = Boolean(
    appData.auth.userId &&
      capabilities.hasSigningFingerprint &&
      capabilities.hasSigningKeyPair,
  );
  return {
    canSign,
    canSignAndEncrypt: canSign && capabilities.hasEncapsulationKeyPair,
  };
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

  await runScopedOrgMutation({
    isOperationActive: params.isOperationActive,
    logError: params.logError,
    operationOrganizationId,
    run: async () => {
      // Active roster selections reach the SDK's authoritative admission.
      // Only an identity link can directly admit a new roster member.
      const candidate = await resolveGroupIdentity({
        directoryUser,
        value: targetUserId,
        ...identities,
      });
      if (!params.isOperationActive(operationOrganizationId)) return;
      const candidateDirectoryUser = params.directory?.users.find(
        (user) => user.userId === candidate.userId,
      );
      if (
        candidateDirectoryUser?.status === "disabled" &&
        !params.selectedGroupIsMembersGroup
      ) {
        params.setError(ORG_MANAGER_LABELS.userNotFound);
        return;
      }
      const mutationResult = await addRosterUserToGroup({
        groupId: selectedGroupId,
        groupName,
        isOperationActive: params.isOperationActive,
        operationOrganizationId,
        orgManagerActions: params.orgManagerActions,
        targetUserId: candidate.userId,
      });
      if (!mutationResult) {
        return;
      }
      params.setAddUserId("");
      await refreshAfterGroupMutation({
        invalidateSelectedGroupDetails: params.invalidateSelectedGroupDetails,
        isOperationActive: params.isOperationActive,
        mutationResult,
        operationOrganizationId,
        refreshDirectoryAndGroups: params.refreshDirectoryAndGroups,
        refreshSelectedGroupDetails: params.refreshSelectedGroupDetails,
      });
    },
    setError: params.setError,
    setMutating: params.setMutating,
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
  await runScopedOrgMutation({
    isOperationActive: params.isOperationActive,
    logError: params.logError,
    operationOrganizationId,
    run: async () => {
      const mutationResult = await params.orgManagerActions.removeUserFromGroup(
        selectedGroupId,
        removedUserId,
        groupName,
      );
      if (!params.isOperationActive(operationOrganizationId)) {
        return;
      }
      await refreshAfterGroupMutation({
        invalidateSelectedGroupDetails: params.invalidateSelectedGroupDetails,
        isOperationActive: params.isOperationActive,
        mutationResult,
        operationOrganizationId,
        refreshDirectoryAndGroups: params.refreshDirectoryAndGroups,
        refreshSelectedGroupDetails: params.refreshSelectedGroupDetails,
      });
    },
    setError: params.setError,
    setMutating: params.setMutating,
  });
}

function useAddUserToSelectedGroup(
  params: OrgManagerMembershipMutationsParams,
) {
  const { verifyLink, resolveVerified } = useIdentityLinks();
  const { canSignAndEncrypt } = signingReadiness(params.appData);
  const {
    addUserId,
    directory,
    invalidateSelectedGroupDetails,
    isOperationActive,
    logError,
    members,
    orgManagerActions,
    refreshDirectoryAndGroups,
    refreshSelectedGroupDetails,
    selectedGroupId,
    selectedGroupIsMembersGroup,
    selectedGroupName,
    setAddUserId,
    setError,
    setMutating,
  } = params;
  return useCallback(
    () =>
      addUserToSelectedGroup(
        {
          addUserId,
          canSignAndEncrypt,
          directory,
          invalidateSelectedGroupDetails,
          isOperationActive,
          logError,
          members,
          orgManagerActions,
          refreshDirectoryAndGroups,
          refreshSelectedGroupDetails,
          selectedGroupId,
          selectedGroupIsMembersGroup,
          selectedGroupName,
          setAddUserId,
          setError,
          setMutating,
        },
        { resolveVerified, verifyLink },
      ),
    [
      addUserId,
      canSignAndEncrypt,
      directory,
      invalidateSelectedGroupDetails,
      isOperationActive,
      logError,
      members,
      orgManagerActions,
      refreshDirectoryAndGroups,
      refreshSelectedGroupDetails,
      resolveVerified,
      selectedGroupId,
      selectedGroupIsMembersGroup,
      selectedGroupName,
      setAddUserId,
      setError,
      setMutating,
      verifyLink,
    ],
  );
}

function useRemoveUserFromSelectedGroup(
  params: OrgManagerMembershipMutationsParams,
) {
  const { canSign } = signingReadiness(params.appData);
  const {
    directory,
    invalidateSelectedGroupDetails,
    isOperationActive,
    logError,
    memberGroupId,
    orgManagerActions,
    refreshDirectoryAndGroups,
    refreshSelectedGroupDetails,
    selectedGroupId,
    selectedGroupIsAdminsGroup,
    selectedGroupName,
    setError,
    setMutating,
  } = params;
  return useCallback(
    (removedUserId: string) =>
      removeUserFromSelectedGroup(
        {
          canSign,
          directory,
          invalidateSelectedGroupDetails,
          isOperationActive,
          logError,
          memberGroupId,
          orgManagerActions,
          refreshDirectoryAndGroups,
          refreshSelectedGroupDetails,
          selectedGroupId,
          selectedGroupIsAdminsGroup,
          selectedGroupName,
          setError,
          setMutating,
        },
        removedUserId,
      ),
    [
      canSign,
      directory,
      invalidateSelectedGroupDetails,
      isOperationActive,
      logError,
      memberGroupId,
      orgManagerActions,
      refreshDirectoryAndGroups,
      refreshSelectedGroupDetails,
      selectedGroupId,
      selectedGroupIsAdminsGroup,
      selectedGroupName,
      setError,
      setMutating,
    ],
  );
}

export function useOrgManagerMembershipMutations(
  params: OrgManagerMembershipMutationsParams,
) {
  return {
    addUser: useAddUserToSelectedGroup(params),
    removeMember: useRemoveUserFromSelectedGroup(params),
  };
}
