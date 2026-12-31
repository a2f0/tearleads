import { useCallback, useMemo } from "react";
import { useLog } from "../../../providers/logging/LogProvider";
import { useImportRosterIdentityLink } from "../directory/useImportRosterIdentityLink";
import { useOrgManagerDisableRosterUser } from "../directory/useOrgManagerDisableRosterUser";
import { useOrgManagerRosterTwoFactor } from "../directory/useOrgManagerRosterTwoFactor";
import { useOrgManagerMembershipMutations } from "../groups/useOrgManagerMembershipMutations";
import { groupSignedName } from "../labels";
import type { OrgManagerMutationsParams } from "./orgManagerMutationsTypes";
import { runScopedOrgMutation } from "./runScopedOrgMutation";
import { useOrgManagerRevokeGrant } from "./useOrgManagerRevokeGrant";

interface ScopedOrgMutationsParams extends OrgManagerMutationsParams {
  readonly isOperationActive: (organizationId: string) => boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
}

function useCreateOrgGroupMutation(params: ScopedOrgMutationsParams) {
  const {
    appData,
    groupNameDraft,
    isOperationActive,
    keyCapabilities,
    logError,
    orgManagerActions,
    refreshDirectoryAndGroups,
    selectGroup,
    sendDialogEvent,
    setError,
    setMutating,
  } = params;
  const { canDecrypt, canSign } = keyCapabilities;

  return useCallback(async () => {
    if (
      !appData.auth.organizationId ||
      !appData.auth.userId ||
      !canSign ||
      !canDecrypt ||
      groupNameDraft.trim().length === 0
    ) {
      return;
    }
    const operationOrganizationId = appData.auth.organizationId;
    await runScopedOrgMutation({
      isOperationActive,
      logError,
      operationOrganizationId,
      run: async () => {
        const createdGroup = await orgManagerActions.createGroup(
          groupNameDraft.trim(),
        );
        if (!isOperationActive(operationOrganizationId)) {
          return;
        }
        sendDialogEvent({ dialog: "createGroup", type: "close" });
        await refreshDirectoryAndGroups({
          afterMutation: true,
          mutationResult: createdGroup,
        });
        if (!isOperationActive(operationOrganizationId)) {
          return;
        }
        selectGroup(createdGroup.groupId);
      },
      setError,
      setMutating,
    });
  }, [
    appData.auth.organizationId,
    appData.auth.userId,
    canDecrypt,
    canSign,
    groupNameDraft,
    isOperationActive,
    logError,
    orgManagerActions,
    refreshDirectoryAndGroups,
    selectGroup,
    sendDialogEvent,
    setError,
    setMutating,
  ]);
}

function useDeleteOrgGroupMutation(params: ScopedOrgMutationsParams) {
  const {
    canDeleteGroup,
    groups,
    isOperationActive,
    logError,
    orgManagerActions,
    refreshDirectoryAndGroups,
    selectGroup,
    selectedGroupIdRef,
    setError,
    setGroupPolicyHistory,
    setMembers,
    setMutating,
  } = params;

  return useCallback(
    async (groupId: string) => {
      const targetGroup =
        groups.find((group) => group.groupId === groupId) ?? null;
      if (!targetGroup || !canDeleteGroup(targetGroup)) {
        return;
      }
      const operationOrganizationId = targetGroup.organizationId;
      await runScopedOrgMutation({
        isOperationActive,
        logError,
        operationOrganizationId,
        run: async () => {
          const wasSelectedGroup = selectedGroupIdRef.current === groupId;
          if (wasSelectedGroup) {
            selectGroup(null);
            setMembers(null);
            setGroupPolicyHistory(null);
          }

          await orgManagerActions.deleteGroup(groupId);
          if (!isOperationActive(operationOrganizationId)) {
            return;
          }
          await refreshDirectoryAndGroups({
            afterMutation: true,
            skipNextGroupDetailsEffect: true,
          });
        },
        setError,
        setMutating,
      });
    },
    [
      canDeleteGroup,
      groups,
      isOperationActive,
      logError,
      orgManagerActions,
      refreshDirectoryAndGroups,
      selectGroup,
      selectedGroupIdRef,
      setError,
      setGroupPolicyHistory,
      setMembers,
      setMutating,
    ],
  );
}

export function useOrgManagerMutations(params: OrgManagerMutationsParams) {
  const { appData, groups, orgManagerActions, selectedGroupId } = params;
  const { logError } = useLog();
  const operationScope = useMemo(
    () => orgManagerActions.captureOperationScope(),
    [orgManagerActions.captureOperationScope],
  );
  const isOperationActive = useCallback(
    (organizationId: string) =>
      operationScope?.organizationId === organizationId &&
      orgManagerActions.isOperationScopeActive(operationScope),
    [operationScope, orgManagerActions],
  );
  const scopedParams: ScopedOrgMutationsParams = {
    ...params,
    isOperationActive,
    logError,
  };

  const createGroup = useCreateOrgGroupMutation(scopedParams);
  const deleteGroup = useDeleteOrgGroupMutation(scopedParams);
  const importRosterUser = useImportRosterIdentityLink(scopedParams);
  const { addUser, removeMember } = useOrgManagerMembershipMutations({
    ...scopedParams,
    // A group without a readable signed name cannot be acted on by name.
    selectedGroupName: groupSignedName(
      groups.find((group) => group.groupId === selectedGroupId),
    ),
  });
  const disableRosterUser = useOrgManagerDisableRosterUser(scopedParams);
  const setRosterTwoFactorRequired = useOrgManagerRosterTwoFactor(scopedParams);
  const revokeGrant = useOrgManagerRevokeGrant({
    ...scopedParams,
    currentUserId: appData.auth.userId,
    organizationId: appData.auth.organizationId,
  });

  return {
    addUser,
    createGroup,
    deleteGroup,
    disableRosterUser,
    importRosterUser,
    removeMember,
    revokeGrant,
    setRosterTwoFactorRequired,
  };
}
